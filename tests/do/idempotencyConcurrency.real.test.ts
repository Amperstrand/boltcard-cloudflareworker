import { env } from "cloudflare:workers";

let stubCounter = 0;

function makeStub(): DurableObjectStub {
  stubCounter++;
  const ns = (env as Env & { CARD_REPLAY: DurableObjectNamespace }).CARD_REPLAY;
  return ns.get(ns.idFromName(`idempotency-concurrency-${stubCounter}`));
}

async function doPost(stub: DurableObjectStub, path: string, body: Record<string, unknown>): Promise<Response> {
  return stub.fetch(new Request(`http://do${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
}

async function doGet(stub: DurableObjectStub, path: string): Promise<Response> {
  return stub.fetch(new Request(`http://do${path}`));
}

interface OpPayload {
  ok: boolean;
  balance?: number;
  reason?: string;
  idempotentReplay?: boolean;
  transaction?: { id: number; amount: number; balance_after: number; created_at: number };
}

interface TransactionRow {
  id: number;
  amount: number;
  balance_after: number;
  idempotency_key: string | null;
}

describe("CardReplayDO real SQLite — concurrent idempotency (C3g M2)", () => {
  it("six concurrent credits with the same key change balance once and leave one row", async () => {
    const stub = makeStub();
    const key = "00000000-0000-4000-8000-00000000c001";

    const responses = await Promise.all(
      Array.from({ length: 6 }, () => doPost(stub, "/credit", { amount: 100, note: "topup:conc", idempotencyKey: key }))
    );

    const payloads = await Promise.all(
      responses.map(async (res) => ({ status: res.status, body: (await res.json()) as OpPayload }))
    );

    for (const item of payloads) {
      expect(item.status).toBe(200);
      expect(item.body.ok).toBe(true);
      expect(item.body.balance).toBe(100);
    }

    const originals = payloads.filter((p) => p.body.idempotentReplay !== true);
    const replays = payloads.filter((p) => p.body.idempotentReplay === true);
    expect(originals).toHaveLength(1);
    expect(replays).toHaveLength(5);

    const txnIds = new Set(payloads.map((p) => p.body.transaction?.id));
    expect(txnIds.size).toBe(1);

    const bal = (await (await doGet(stub, "/balance")).json()) as { balance: number };
    expect(bal.balance).toBe(100);

    const txns = (await (await doGet(stub, "/transactions")).json()) as { transactions: TransactionRow[] };
    expect(txns.transactions).toHaveLength(1);
    expect(txns.transactions[0]).toMatchObject({
      amount: 100,
      balance_after: 100,
      idempotency_key: key,
    });
  });

  it("six concurrent debits with the same key change balance once and leave one debit row", async () => {
    const stub = makeStub();
    const seedRes = await doPost(stub, "/credit", { amount: 1000, note: "seed" });
    expect(seedRes.status).toBe(200);

    const key = "00000000-0000-4000-8000-00000000d001";
    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        doPost(stub, "/debit", { counter: 1, amount: 100, note: "pos:conc", idempotencyKey: key })
      )
    );

    const payloads = await Promise.all(
      responses.map(async (res) => ({ status: res.status, body: (await res.json()) as OpPayload }))
    );

    for (const item of payloads) {
      expect(item.status).toBe(200);
      expect(item.body.ok).toBe(true);
      expect(item.body.balance).toBe(900);
    }

    const originals = payloads.filter((p) => p.body.idempotentReplay !== true);
    const replays = payloads.filter((p) => p.body.idempotentReplay === true);
    expect(originals).toHaveLength(1);
    expect(replays).toHaveLength(5);

    const txnIds = new Set(payloads.map((p) => p.body.transaction?.id));
    expect(txnIds.size).toBe(1);

    const bal = (await (await doGet(stub, "/balance")).json()) as { balance: number };
    expect(bal.balance).toBe(900);

    const txns = (await (await doGet(stub, "/transactions")).json()) as { transactions: TransactionRow[] };
    const debitRows = txns.transactions.filter((t) => t.amount < 0);
    expect(debitRows).toHaveLength(1);
    expect(debitRows[0]).toMatchObject({
      amount: -100,
      balance_after: 900,
      idempotency_key: key,
    });
    expect(txns.transactions).toHaveLength(2);
  });

  it("concurrent requests sharing a key for two different amounts apply only one and reject the other with 409", async () => {
    const stub = makeStub();
    const key = "00000000-0000-4000-8000-00000000c002";

    const responses = await Promise.all([
      doPost(stub, "/credit", { amount: 100, note: "topup:a", idempotencyKey: key }),
      doPost(stub, "/credit", { amount: 250, note: "topup:b", idempotencyKey: key }),
      doPost(stub, "/credit", { amount: 100, note: "topup:a", idempotencyKey: key }),
      doPost(stub, "/credit", { amount: 250, note: "topup:b", idempotencyKey: key }),
      doPost(stub, "/credit", { amount: 100, note: "topup:a", idempotencyKey: key }),
      doPost(stub, "/credit", { amount: 250, note: "topup:b", idempotencyKey: key }),
    ]);

    const payloads = await Promise.all(
      responses.map(async (res) => ({ status: res.status, body: (await res.json()) as OpPayload }))
    );

    const okPayloads = payloads.filter((p) => p.status === 200);
    const conflictPayloads = payloads.filter((p) => p.status === 409);
    expect(okPayloads).toHaveLength(3);
    expect(conflictPayloads).toHaveLength(3);
    expect(okPayloads.filter((p) => p.body.idempotentReplay !== true)).toHaveLength(1);
    expect(okPayloads.filter((p) => p.body.idempotentReplay === true)).toHaveLength(2);

    const winningBalance = okPayloads[0]!.body.balance!;
    expect([100, 250]).toContain(winningBalance);
    const bal = (await (await doGet(stub, "/balance")).json()) as { balance: number };
    expect(bal.balance).toBe(winningBalance);

    const txns = (await (await doGet(stub, "/transactions")).json()) as { transactions: TransactionRow[] };
    expect(txns.transactions).toHaveLength(1);
    expect(txns.transactions[0]).toMatchObject({
      amount: winningBalance,
      balance_after: winningBalance,
      idempotency_key: key,
    });
  });
});
