import { env } from "cloudflare:workers";
import { MAX_BALANCE } from "../../utils/constants.js";

/**
 * The Durable Object enforces the void rule itself (unit C3h; C2b review
 * findings 1 and 4). `handleVoid` refuses, with 400 and no write:
 *   - a row that is not a POS charge (a negative amount whose note starts
 *     with `pos:`, the prefix handlers/posChargeHandler.ts writes) — the same
 *     predicate as handlers/voidHandler.ts, so a client reads the same reason
 *     from the route and from the Durable Object;
 *   - a reversal that would lift the balance above MAX_BALANCE.
 * Before this unit both rules lived in the handler only: a direct Durable
 * Object call voided a settled withdrawal, and the operator route alone
 * could push a card past the cap (charge, top up to the cap, void the charge).
 */

let testCounter = 0;

function makeStub(): DurableObjectStub {
  testCounter++;
  const ns = (env as Env & { CARD_REPLAY: DurableObjectNamespace }).CARD_REPLAY;
  return ns.get(ns.idFromName(`test-void-rule-${testCounter}`));
}

interface JournalRow {
  id: number;
  amount: number;
  note: string | null;
  voided_at: number | null;
}

interface VoidApplied {
  ok: true;
  balance: number;
  voidedTransaction: { id: number; amount: number; balance_after: number; note: string | null };
  newTransaction: { id: number; amount: number; balance_after: number };
}

const ONLY_POS = "Only POS charges can be voided";
const ABOVE_CAP = "Balance would exceed maximum";
const POS_NOTE = "pos:shift-demo:terminal-1";

async function post(stub: DurableObjectStub, path: string, body: Record<string, unknown> = {}): Promise<Response> {
  return stub.fetch(new Request(`http://do${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
}

async function balance(stub: DurableObjectStub): Promise<number> {
  const res = await stub.fetch(new Request("http://do/balance"));
  return ((await res.json()) as { balance: number }).balance;
}

/** The journal, oldest first. */
async function journal(stub: DurableObjectStub): Promise<JournalRow[]> {
  const res = await stub.fetch(new Request("http://do/transactions?limit=200"));
  return ((await res.json()) as { transactions: JournalRow[] }).transactions.reverse();
}

async function appliedTxnId(res: Response): Promise<number> {
  expect(res.status).toBe(200);
  return ((await res.json()) as { transaction: { id: number } }).transaction.id;
}

/** `/debit` without an idempotency key; returns the row id. */
async function debit(stub: DurableObjectStub, amount: number, note?: string): Promise<number> {
  return appliedTxnId(await post(stub, "/debit", note === undefined ? { counter: 3, amount } : { counter: 3, amount, note }));
}

/** Asserts a 400 and returns its reason. */
async function refusalReason(res: Response): Promise<string> {
  expect(res.status).toBe(400);
  return ((await res.json()) as { ok: false; reason: string }).reason;
}

/** [amount, voided] of every journal row, oldest first. */
const shape = (rows: JournalRow[]): (number | boolean)[][] => rows.map((r) => [r.amount, r.voided_at !== null]);

describe("handleVoid enforces the void rule inside the Durable Object", () => {
  let stub: DurableObjectStub;

  beforeEach(() => {
    stub = makeStub();
  });

  it("a POS charge is voided: the amount returns and the compensating row is written", async () => {
    await post(stub, "/credit", { amount: 1000 });
    const chargeId = await debit(stub, 400, POS_NOTE);
    expect(await balance(stub)).toBe(600);

    const res = await post(stub, "/void", { transactionId: chargeId });
    expect(res.status).toBe(200);
    const applied = (await res.json()) as VoidApplied;
    expect(applied.balance).toBe(1000);
    expect(applied.voidedTransaction).toEqual({ id: chargeId, amount: -400, balance_after: 600, note: POS_NOTE });
    expect(applied.newTransaction.amount).toBe(400);
    expect(await balance(stub)).toBe(1000);
    expect(shape(await journal(stub))).toEqual([[1000, false], [-400, true], [400, false]]);
  });

  it("a settled LNURL withdrawal is refused 400 and nothing is written", async () => {
    await post(stub, "/credit", { amount: 1000 });
    // What the withdrawal callback records before it debits.
    await post(stub, "/record-tap", { counterValue: 3, bolt11: "lnbc250", amountMsat: 250000 });
    const withdrawalId = await debit(stub, 250, "Payment: 250 units");
    expect(await balance(stub)).toBe(750);

    const res = await post(stub, "/void", { transactionId: withdrawalId });
    expect(await refusalReason(res)).toBe(ONLY_POS);
    expect(await balance(stub)).toBe(750);
    expect(shape(await journal(stub))).toEqual([[1000, false], [-250, false]]);
  });

  it("a debit without the pos: note prefix is refused 400 and nothing is written", async () => {
    for (const note of [undefined, "legacy-debit"]) {
      const card = makeStub();
      await post(card, "/credit", { amount: 1000 });
      const debitId = await debit(card, 100, note);

      const res = await post(card, "/void", { transactionId: debitId });
      expect(await refusalReason(res), `note ${String(note)}`).toBe(ONLY_POS);
      expect(await balance(card), `note ${String(note)}`).toBe(900);
      expect(shape(await journal(card)), `note ${String(note)}`).toEqual([[1000, false], [-100, false]]);
    }
  });

  it("a void that would lift the balance above MAX_BALANCE is refused 400 and nothing is written", async () => {
    // The sequence of the C2b review, reached with operator routes only:
    // charge 500 on a funded card, top up to the cap, void the charge.
    await post(stub, "/credit", { amount: 500 });
    const chargeId = await debit(stub, 500, POS_NOTE);
    await post(stub, "/credit", { amount: MAX_BALANCE });
    expect(await balance(stub)).toBe(MAX_BALANCE);

    const res = await post(stub, "/void", { transactionId: chargeId });
    expect(await refusalReason(res)).toBe(ABOVE_CAP);
    expect(await balance(stub)).toBe(MAX_BALANCE);
    expect(shape(await journal(stub))).toEqual([[500, false], [-500, false], [MAX_BALANCE, false]]);
  });

  it("a void that lands exactly on MAX_BALANCE is applied", async () => {
    await post(stub, "/credit", { amount: 500 });
    const chargeId = await debit(stub, 500, POS_NOTE);
    await post(stub, "/credit", { amount: MAX_BALANCE - 500 });

    const res = await post(stub, "/void", { transactionId: chargeId });
    expect(res.status).toBe(200);
    expect(await balance(stub)).toBe(MAX_BALANCE);
    expect(shape(await journal(stub))).toEqual([[500, false], [-500, true], [MAX_BALANCE - 500, false], [500, false]]);
  });

  it("a second void of the same charge is refused 400 and writes nothing", async () => {
    await post(stub, "/credit", { amount: 1000 });
    const chargeId = await debit(stub, 400, POS_NOTE);
    expect((await post(stub, "/void", { transactionId: chargeId })).status).toBe(200);

    const res = await post(stub, "/void", { transactionId: chargeId });
    expect(await refusalReason(res)).toBe("Transaction already voided");
    expect(await balance(stub)).toBe(1000);
    expect(await journal(stub)).toHaveLength(3);
  });

  it("a credit row is refused with the handler's reason", async () => {
    const topupId = await appliedTxnId(await post(stub, "/credit", { amount: 1000 }));

    const res = await post(stub, "/void", { transactionId: topupId });
    expect(await refusalReason(res)).toBe(ONLY_POS);
    expect(await balance(stub)).toBe(1000);
  });

  it("an unknown id is refused 404", async () => {
    const res = await post(stub, "/void", { transactionId: 999 });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { reason: string }).reason).toBe("Transaction not found");
  });
});
