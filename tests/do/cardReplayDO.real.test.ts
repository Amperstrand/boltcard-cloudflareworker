import { env } from "cloudflare:workers";

let testCounter = 0;

function makeStub(): DurableObjectStub {
  testCounter++;
  const ns = (env as Env & { CARD_REPLAY: DurableObjectNamespace }).CARD_REPLAY;
  const id = ns.idFromName(`test-do-real-${testCounter}`);
  return ns.get(id);
}

async function doPost(stub: DurableObjectStub, path: string, body?: Record<string, unknown>): Promise<Response> {
  return stub.fetch(new Request(`http://do${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
}

async function doGet(stub: DurableObjectStub, path: string, qs = ""): Promise<Response> {
  return stub.fetch(new Request(`http://do${path}${qs}`));
}

async function json(res: Response): Promise<Record<string, any>> {
  return res.json() as Promise<Record<string, any>>;
}

describe("CardReplayDO real SQLite", () => {
  let stub: DurableObjectStub;

  beforeEach(() => {
    stub = makeStub();
  });

  describe("counter check", () => {
    it("accepts first counter", async () => {
      const res = await doPost(stub, "/check", { counterValue: 5 });
      const data = await json(res);
      expect(res.status).toBe(200);
      expect(data.accepted).toBe(true);
      expect(data.lastCounter).toBe(5);
    });

    it("rejects replayed counter", async () => {
      await doPost(stub, "/check", { counterValue: 5 });
      const res = await doPost(stub, "/check", { counterValue: 5 });
      expect(res.status).toBe(409);
      const data = await json(res);
      expect(data.accepted).toBe(false);
      expect(data.lastCounter).toBe(5);
    });

    it("accepts higher counter after previous", async () => {
      await doPost(stub, "/check", { counterValue: 5 });
      const res = await doPost(stub, "/check", { counterValue: 6 });
      const data = await json(res);
      expect(data.accepted).toBe(true);
      expect(data.lastCounter).toBe(6);
    });

    it("rejects non-integer counter", async () => {
      const res = await doPost(stub, "/check", { counterValue: 3.5 });
      expect(res.status).toBe(400);
    });

    it("check-readonly does not advance counter", async () => {
      await doPost(stub, "/check", { counterValue: 5 });
      const ro = await doPost(stub, "/check-readonly", { counterValue: 10 });
      const roData = await json(ro);
      expect(roData.accepted).toBe(true);
      const res = await doPost(stub, "/check", { counterValue: 6 });
      const data = await json(res);
      expect(data.accepted).toBe(true);
      expect(data.lastCounter).toBe(6);
    });

    it("check-readonly detects replay without advancing", async () => {
      await doPost(stub, "/check", { counterValue: 5 });
      const res = await doPost(stub, "/check-readonly", { counterValue: 3 });
      expect(res.status).toBe(409);
      const data = await json(res);
      expect(data.accepted).toBe(false);
    });
  });

  describe("card state lifecycle", () => {
    it("starts as new with no DO row", async () => {
      const res = await doGet(stub, "/card-state");
      const data = await json(res);
      expect(data.state).toBe("new");
      expect(data.balance).toBe(0);
      expect(data.active_version).toBeNull();
    });

    it("mark-pending creates pending state", async () => {
      const res = await doPost(stub, "/mark-pending", {
        key_provenance: "public_issuer",
        key_fingerprint: "abc123",
        key_label: "test-key",
      });
      const data = await json(res);
      expect(data.state).toBe("pending");
      expect(data.key_provenance).toBe("public_issuer");
      expect(data.key_fingerprint).toBe("abc123");
      expect(data.key_label).toBe("test-key");
      expect(data.first_seen_at).toBeGreaterThan(0);
    });

    it("mark-pending returns already_exists on second call", async () => {
      await doPost(stub, "/mark-pending", { key_provenance: "public_issuer" });
      const res = await doPost(stub, "/mark-pending", { key_provenance: "env_issuer" });
      const data = await json(res);
      expect(data.already_exists).toBe(true);
      expect(data.state).toBe("pending");
    });

    it("discover upgrades pending to discovered", async () => {
      await doPost(stub, "/mark-pending", { key_provenance: "public_issuer" });
      const res = await doPost(stub, "/discover", {
        key_provenance: "public_issuer",
        key_fingerprint: "abc123",
        key_label: "dev-01",
        active_version: 1,
      });
      const data = await json(res);
      expect(data.state).toBe("discovered");
      expect(data.active_version).toBe(1);
      expect(data.already_exists).toBe(true);
    });

    it("discover creates discovered row from scratch (no prior state)", async () => {
      const res = await doPost(stub, "/discover", {
        key_provenance: "env_issuer",
        key_fingerprint: "def456",
        active_version: 2,
      });
      const data = await json(res);
      expect(data.state).toBe("discovered");
      expect(data.latest_issued_version).toBe(2);
      expect(data.active_version).toBe(2);
    });

    it("discover does NOT upgrade active state", async () => {
      await doPost(stub, "/deliver-keys");
      await doPost(stub, "/activate", { active_version: 1 });
      const res = await doPost(stub, "/discover", {
        key_provenance: "env_issuer",
        active_version: 1,
      });
      const data = await json(res);
      expect(data.state).toBe("active");
    });

    it("deliver-keys transitions to keys_delivered with version increment", async () => {
      const res = await doPost(stub, "/deliver-keys");
      const data = await json(res);
      expect(data.state).toBe("keys_delivered");
      expect(data.version).toBe(1);
      expect(data.latest_issued_version).toBe(1);
    });

    it("deliver-keys increments version on re-delivery", async () => {
      await doPost(stub, "/deliver-keys");
      const res = await doPost(stub, "/deliver-keys");
      const data = await json(res);
      expect(data.version).toBe(2);
    });

    it("activate transitions from keys_delivered to active", async () => {
      await doPost(stub, "/deliver-keys");
      const res = await doPost(stub, "/activate", { active_version: 1 });
      const data = await json(res);
      expect(data.state).toBe("active");
      expect(data.active_version).toBe(1);
      expect(data.activated_at).toBeGreaterThan(0);
    });

    it("activate rejects invalid active_version", async () => {
      const res = await doPost(stub, "/activate", { active_version: 0 });
      expect(res.status).toBe(400);
    });

    it("terminate preserves tap claims and the counter high-water mark", async () => {
      await doPost(stub, "/deliver-keys");
      await doPost(stub, "/activate", { active_version: 1 });
      await doPost(stub, "/check", { counterValue: 5 });
      // Counter 6 has not been seen, so the claim is recorded (a repeat of 5 would
      // be refused as a replay and would record nothing).
      const claimed = await json(await doPost(stub, "/record-tap", { counterValue: 6, bolt11: "lnbc100" }));
      expect(claimed.tapRecorded).toBe(true);

      const res = await doPost(stub, "/terminate");
      const data = await json(res);
      expect(data.state).toBe("terminated");
      expect(data.terminated_at).toBeGreaterThan(0);

      // Ledger FINDING-3: a settled tap stays claimed after terminate, so a
      // recorded callback cannot be settled twice. The claims are cleared by
      // the wipe paths (reprovisioning), not by terminate.
      const counterTaps = json(await doGet(stub, "/list-taps")).then(d =>
        d.taps.filter((t: Record<string, any>) => t.counter !== null)
      );
      expect(await counterTaps).toHaveLength(1);

      const checkRes = await doPost(stub, "/check", { counterValue: 6 });
      expect((await json(checkRes)).accepted).toBe(false);
      const nextRes = await doPost(stub, "/check", { counterValue: 7 });
      expect((await json(nextRes)).accepted).toBe(true);
    });

    it("request-wipe transitions to wipe_requested", async () => {
      await doPost(stub, "/deliver-keys");
      await doPost(stub, "/activate", { active_version: 1 });
      const res = await doPost(stub, "/request-wipe");
      const data = await json(res);
      expect(data.state).toBe("wipe_requested");
      expect(data.wipe_keys_fetched_at).toBeGreaterThan(0);
    });

    it("request-wipe returns 404 on new card (no state row)", async () => {
      const res = await doPost(stub, "/request-wipe");
      expect(res.status).toBe(404);
    });
  });

  describe("balance and transactions", () => {
    it("starts with zero balance", async () => {
      const res = await doGet(stub, "/balance");
      const data = await json(res);
      expect(data.balance).toBe(0);
    });

    it("credit increases balance", async () => {
      const res = await doPost(stub, "/credit", { amount: 1000, note: "top-up" });
      const data = await json(res);
      expect(data.ok).toBe(true);
      expect(data.balance).toBe(1000);
      expect(data.transaction.amount).toBe(1000);
      expect(data.transaction.balance_after).toBe(1000);
    });

    it("debit decreases balance", async () => {
      await doPost(stub, "/credit", { amount: 1000 });
      const res = await doPost(stub, "/debit", { counter: 1, amount: 300, note: "payment" });
      const data = await json(res);
      expect(data.ok).toBe(true);
      expect(data.balance).toBe(700);
      expect(data.transaction.amount).toBe(-300);
    });

    it("debit rejects insufficient balance", async () => {
      await doPost(stub, "/credit", { amount: 100 });
      const res = await doPost(stub, "/debit", { counter: 1, amount: 200 });
      expect(res.status).toBe(400);
      const data = await json(res);
      expect(data.ok).toBe(false);
      expect(data.reason).toBe("Insufficient balance");
      expect(data.balance).toBe(100);
    });

    it("debit rejects zero amount", async () => {
      const res = await doPost(stub, "/debit", { counter: 1, amount: 0 });
      expect(res.status).toBe(400);
    });

    it("debit rejects negative amount", async () => {
      const res = await doPost(stub, "/debit", { counter: 1, amount: -50 });
      expect(res.status).toBe(400);
    });

    it("credit rejects zero amount", async () => {
      const res = await doPost(stub, "/credit", { amount: 0 });
      expect(res.status).toBe(400);
    });

    it("exact drain leaves zero balance", async () => {
      await doPost(stub, "/credit", { amount: 500 });
      const res = await doPost(stub, "/debit", { counter: 1, amount: 500 });
      const data = await json(res);
      expect(data.balance).toBe(0);
    });

    it("lists transactions in reverse order", async () => {
      await doPost(stub, "/credit", { amount: 1000, note: "first" });
      await doPost(stub, "/credit", { amount: 500, note: "second" });
      const res = await doGet(stub, "/transactions");
      const data = await json(res);
      expect(data.transactions.length).toBe(2);
      expect(data.transactions[0].amount).toBe(500);
      expect(data.transactions[1].amount).toBe(1000);
    });

    it("transactions respect limit parameter", async () => {
      for (let i = 0; i < 5; i++) {
        await doPost(stub, "/credit", { amount: 100 });
      }
      const res = await doGet(stub, "/transactions", "?limit=2");
      const data = await json(res);
      expect(data.transactions.length).toBe(2);
    });
  });

  describe("lifecycle gate on /credit and /debit (FAULT-FINDING-6a)", () => {
    it("refuses a debit on a terminated card and leaves the ledger untouched", async () => {
      await doPost(stub, "/credit", { amount: 1000 });
      await doPost(stub, "/terminate");
      const res = await doPost(stub, "/debit", { counter: 1, amount: 400, note: "pos-1" });
      expect(res.status).toBe(403);
      expect(await json(res)).toEqual({ ok: false, reason: "Card has been terminated. Re-activate to use." });
      expect((await json(await doGet(stub, "/balance"))).balance).toBe(1000);
      expect((await json(await doGet(stub, "/transactions"))).transactions).toHaveLength(1);
    });

    it("refuses a credit on a terminated card and leaves the ledger untouched", async () => {
      await doPost(stub, "/credit", { amount: 1000 });
      await doPost(stub, "/terminate");
      const res = await doPost(stub, "/credit", { amount: 500 });
      expect(res.status).toBe(403);
      expect(await json(res)).toEqual({ ok: false, reason: "Card has been terminated. Re-activate to use." });
      expect((await json(await doGet(stub, "/balance"))).balance).toBe(1000);
      expect((await json(await doGet(stub, "/transactions"))).transactions).toHaveLength(1);
    });

    it("refuses a wipe-requested card with the pending-wipe reason", async () => {
      await doPost(stub, "/activate", { active_version: 1 });
      await doPost(stub, "/credit", { amount: 1000 });
      await doPost(stub, "/request-wipe");
      const res = await doPost(stub, "/debit", { counter: 1, amount: 400 });
      expect(res.status).toBe(403);
      expect(await json(res)).toEqual({ ok: false, reason: "Card is pending wipe. Complete wipe and re-activate to use." });
      expect((await json(await doGet(stub, "/balance"))).balance).toBe(1000);
    });

    it("refuses a lifecycle state it does not know (allow-list)", async () => {
      await doPost(stub, "/import-state", {
        version: 1,
        card_state: { state: "archived", latest_issued_version: 1, active_version: 1, balance: 1000 },
      });
      const res = await doPost(stub, "/debit", { counter: 1, amount: 400 });
      expect(res.status).toBe(403);
      expect(await json(res)).toEqual({ ok: false, reason: "Card is not available for this operation." });
      expect((await json(await doGet(stub, "/balance"))).balance).toBe(1000);
    });

    it("serves the card again after re-activation", async () => {
      await doPost(stub, "/credit", { amount: 1000 });
      await doPost(stub, "/terminate");
      await doPost(stub, "/activate", { active_version: 1 });
      const res = await doPost(stub, "/credit", { amount: 100 });
      expect(res.status).toBe(200);
      expect((await json(res)).balance).toBe(1100);
    });

    it("serves a card that has no card_state row yet (treated as new)", async () => {
      const res = await doPost(stub, "/credit", { amount: 100 });
      expect(res.status).toBe(200);
      expect((await json(res)).balance).toBe(100);
    });
  });

  describe("idempotency key on /credit and /debit (FAULT-FINDING-2)", () => {
    const KEY = "3f1e2d4c-0000-4000-8000-000000000001";
    const balance = async () => (await json(await doGet(stub, "/balance"))).balance as number;
    const journal = async () => (await json(await doGet(stub, "/transactions"))).transactions as Record<string, unknown>[];

    it("credit: the same key twice applies once and answers with the original transaction", async () => {
      const first = await json(await doPost(stub, "/credit", { amount: 1000, note: "topup:s1", idempotencyKey: KEY }));
      expect(first).toEqual({ ok: true, balance: 1000, transaction: { id: 1, amount: 1000, balance_after: 1000, created_at: expect.any(Number) } });
      expect(first.idempotentReplay).toBeUndefined();

      const retryRes = await doPost(stub, "/credit", { amount: 1000, note: "topup:s1", idempotencyKey: KEY });
      expect(retryRes.status).toBe(200);
      expect(await json(retryRes)).toEqual({ ok: true, balance: 1000, transaction: first.transaction, idempotentReplay: true });

      expect(await balance()).toBe(1000);
      const rows = await journal();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.idempotency_key).toBe(KEY);
    });

    it("credit: different keys are different operations", async () => {
      await doPost(stub, "/credit", { amount: 1000, idempotencyKey: "key-a" });
      await doPost(stub, "/credit", { amount: 1000, idempotencyKey: "key-b" });
      expect(await balance()).toBe(2000);
      expect(await journal()).toHaveLength(2);
    });

    it("credit: a key reused for another amount is refused 409 and applies nothing", async () => {
      await doPost(stub, "/credit", { amount: 1000, idempotencyKey: KEY });
      const res = await doPost(stub, "/credit", { amount: 500, idempotencyKey: KEY });
      expect(res.status).toBe(409);
      expect(await json(res)).toEqual({ ok: false, reason: "Idempotency key already used for a different operation" });
      expect(await balance()).toBe(1000);
    });

    it("debit: the same key twice debits once; the retry is answered even after the balance dropped", async () => {
      await doPost(stub, "/credit", { amount: 500 });
      const first = await json(await doPost(stub, "/debit", { counter: 3, amount: 400, note: "pos:1", idempotencyKey: "key-debit" }));
      expect(first).toMatchObject({ ok: true, balance: 100, transaction: { id: 2, amount: -400, balance_after: 100 } });
      expect(await balance()).toBe(100);

      const retry = await json(await doPost(stub, "/debit", { counter: 3, amount: 400, note: "pos:1", idempotencyKey: "key-debit" }));
      expect(retry).toEqual({ ok: true, balance: 100, transaction: first.transaction, idempotentReplay: true });
      expect(await balance()).toBe(100);
      expect(await journal()).toHaveLength(2);

      // The unkeyed repeat of the same debit is refused: the balance really is 100.
      const unkeyed = await doPost(stub, "/debit", { counter: 3, amount: 400, note: "pos:1" });
      expect(unkeyed.status).toBe(400);
      expect((await json(unkeyed)).reason).toBe("Insufficient balance");
    });

    it("a key shared between a credit and a debit names another operation (409)", async () => {
      await doPost(stub, "/credit", { amount: 1000, idempotencyKey: KEY });
      const res = await doPost(stub, "/debit", { counter: 3, amount: 1000, idempotencyKey: KEY });
      expect(res.status).toBe(409);
      expect(await balance()).toBe(1000);
    });

    it("a refused operation records no key — the retried request is re-evaluated", async () => {
      await doPost(stub, "/credit", { amount: 100 });
      const refused = await doPost(stub, "/debit", { counter: 3, amount: 150, note: "pos:1", idempotencyKey: "key-retry" });
      expect(refused.status).toBe(400);
      expect((await json(refused)).reason).toBe("Insufficient balance");

      await doPost(stub, "/credit", { amount: 1000 });
      const applied = await json(await doPost(stub, "/debit", { counter: 3, amount: 150, note: "pos:1", idempotencyKey: "key-retry" }));
      expect(applied).toMatchObject({ ok: true, balance: 950 });
      expect(applied.idempotentReplay).toBeUndefined();
    });

    it("a malformed key is refused 400 and applies nothing", async () => {
      expect((await doPost(stub, "/credit", { amount: 100, idempotencyKey: "" })).status).toBe(400);
      expect((await doPost(stub, "/credit", { amount: 100, idempotencyKey: 42 })).status).toBe(400);
      expect((await doPost(stub, "/credit", { amount: 100, idempotencyKey: "x".repeat(129) })).status).toBe(400);
      expect((await doPost(stub, "/debit", { counter: 3, amount: 100, idempotencyKey: true })).status).toBe(400);
      expect(await balance()).toBe(0);
      expect(await journal()).toHaveLength(0);
    });

    it("a null key means no key: today's behaviour", async () => {
      const first = await json(await doPost(stub, "/credit", { amount: 100, idempotencyKey: null }));
      const second = await json(await doPost(stub, "/credit", { amount: 100, idempotencyKey: null }));
      expect(first.idempotentReplay).toBeUndefined();
      expect(second.idempotentReplay).toBeUndefined();
      expect(await balance()).toBe(200);
    });

    it("the replay is answered before the lifecycle gate; an unrecorded key meets the gate", async () => {
      await doPost(stub, "/credit", { amount: 1000, idempotencyKey: KEY });
      await doPost(stub, "/terminate");
      const replayRes = await doPost(stub, "/credit", { amount: 1000, idempotencyKey: KEY });
      expect(replayRes.status).toBe(200);
      expect((await json(replayRes)).idempotentReplay).toBe(true);
      const blocked = await doPost(stub, "/credit", { amount: 1000, idempotencyKey: "key-never-recorded" });
      expect(blocked.status).toBe(403);
      expect(await balance()).toBe(1000);
    });

    it("a void writes no key (its compensating row is unkeyed)", async () => {
      await doPost(stub, "/credit", { amount: 1000 });
      // Only a POS charge can be voided since unit C3h: the row carries the pos: note.
      const debit = await json(
        await doPost(stub, "/debit", { counter: 3, amount: 400, note: "pos:test-shift:test-terminal", idempotencyKey: "key-voided" })
      );
      const res = await doPost(stub, "/void", { transactionId: debit.transaction.id });
      expect(res.status).toBe(200);
      const keys = (await journal()).map((t) => t.idempotency_key);
      expect(keys).toEqual([null, "key-voided", null]);
    });
  });

  describe("tap recording and claim-tap", () => {
    it("record-tap advances counter and creates tap", async () => {
      const res = await doPost(stub, "/record-tap", {
        counterValue: 3,
        bolt11: "lnbc100",
        amountMsat: 100000,
      });
      const data = await json(res);
      expect(data.accepted).toBe(true);
      expect(data.tapRecorded).toBe(true);
    });

    it("record-tap rejects replayed counter", async () => {
      await doPost(stub, "/record-tap", { counterValue: 3 });
      const res = await doPost(stub, "/record-tap", { counterValue: 3 });
      expect(res.status).toBe(409);
    });

    it("record-read creates read tap without advancing counter", async () => {
      const res = await doPost(stub, "/record-read", {
        counterValue: 5,
        userAgent: "test",
        requestUrl: "http://test",
      });
      const data = await json(res);
      expect(data.recorded).toBe(true);
    });

    it("record-read uses timestamp when counter invalid", async () => {
      const res = await doPost(stub, "/record-read", {
        counterValue: -1,
      });
      const data = await json(res);
      expect(data.recorded).toBe(true);
    });

    it("claim-tap creates tap if not found", async () => {
      const res = await doPost(stub, "/claim-tap", {
        counter: 5,
        bolt11: "lnbc50",
        amountMsat: 50000,
      });
      const data = await json(res);
      expect(data.claimed).toBe(true);
    });

    it("claim-tap claims existing unclaimed tap", async () => {
      await doPost(stub, "/record-read", { counterValue: 5 });
      const res = await doPost(stub, "/claim-tap", {
        counter: 5,
        bolt11: "lnbc100",
        amountMsat: 100000,
      });
      const data = await json(res);
      expect(data.claimed).toBe(true);
    });

    it("claim-tap rejects already-claimed tap (double-spend)", async () => {
      await doPost(stub, "/claim-tap", { counter: 5, bolt11: "lnbc1" });
      const res = await doPost(stub, "/claim-tap", { counter: 5, bolt11: "lnbc2" });
      expect(res.status).toBe(409);
      const data = await json(res);
      expect(data.claimed).toBe(false);
      expect(data.reason).toBe("Tap already claimed");
      expect(data.bolt11).toBe("lnbc1");
    });

    it("claim-tap rejects invalid counter", async () => {
      const res = await doPost(stub, "/claim-tap", { counter: -1 });
      expect(res.status).toBe(400);
    });

    it("update-tap-status updates status", async () => {
      await doPost(stub, "/record-tap", { counterValue: 5, bolt11: "lnbc1" });
      const res = await doPost(stub, "/update-tap-status", {
        counter: 5,
        status: "completed",
      });
      const data = await json(res);
      expect(data.updated).toBe(true);
      const tapsData = await json(await doGet(stub, "/list-taps"));
      const t5 = tapsData.taps.find((t: Record<string, any>) => t.counter === 5);
      expect(t5.status).toBe("completed");
    });

    it("update-tap-status rejects invalid status", async () => {
      const res = await doPost(stub, "/update-tap-status", {
        counter: 5,
        status: "bogus",
      });
      expect(res.status).toBe(400);
    });

    it("update-tap-status returns updated:false for missing tap", async () => {
      const res = await doPost(stub, "/update-tap-status", {
        counter: 999,
        status: "completed",
      });
      const data = await json(res);
      expect(data.updated).toBe(false);
    });
  });

  describe("list-taps with lifecycle events", () => {
    it("merges tap data with lifecycle events", async () => {
      await doPost(stub, "/deliver-keys");
      await doPost(stub, "/activate", { active_version: 1 });
      await doPost(stub, "/record-tap", { counterValue: 5, bolt11: "lnbc100" });

      const res = await doGet(stub, "/list-taps");
      const data = await json(res);
      const statuses = data.taps.map((t: Record<string, any>) => t.status);
      expect(statuses).toContain("pending");
      expect(statuses).toContain("activated");
      expect(statuses).toContain("provisioned");
    });

    it("respects limit parameter", async () => {
      for (let i = 1; i <= 10; i++) {
        await doPost(stub, "/record-tap", { counterValue: i, bolt11: `lnbc${i}` });
      }
      const res = await doGet(stub, "/list-taps", "?limit=3");
      const data = await json(res);
      expect(data.taps.length).toBe(3);
    });

    // Fixed timestamps: the order is an oracle, not a timing outcome.
    const seedTapAndTerminated = (terminatedAt: number) => ({
      version: 1,
      card_state: { state: "terminated", latest_issued_version: 1, active_version: 1, activated_at: 200, terminated_at: terminatedAt, balance: 0 },
      taps: [{ counter: 5, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 250, updated_at: 250 }],
    });

    it("lists a lifecycle row of a later second before an earlier tap", async () => {
      await doPost(stub, "/import-state", seedTapAndTerminated(251));
      const data = await json(await doGet(stub, "/list-taps"));
      expect(data.taps.map((t: Record<string, any>) => t.status)).toEqual(["terminated", "read", "activated"]);
    });

    it("lists a tap before a lifecycle row of the same second", async () => {
      await doPost(stub, "/import-state", seedTapAndTerminated(250));
      const data = await json(await doGet(stub, "/list-taps"));
      expect(data.taps.map((t: Record<string, any>) => t.status)).toEqual(["read", "terminated", "activated"]);
    });
  });

  describe("analytics", () => {
    it("returns zero stats for empty DO", async () => {
      const res = await doGet(stub, "/analytics");
      const data = await json(res);
      expect(data.totalTaps).toBe(0);
      expect(data.totalMsat).toBe(0);
    });

    it("aggregates tap stats correctly", async () => {
      await doPost(stub, "/record-tap", { counterValue: 1, amountMsat: 1000 });
      await doPost(stub, "/update-tap-status", { counter: 1, status: "completed" });
      await doPost(stub, "/record-tap", { counterValue: 2, amountMsat: 2000 });
      await doPost(stub, "/update-tap-status", { counter: 2, status: "failed" });
      await doPost(stub, "/record-tap", { counterValue: 3, amountMsat: 3000 });

      const res = await doGet(stub, "/analytics");
      const data = await json(res);
      expect(data.totalTaps).toBe(3);
      expect(data.completedMsat).toBe(1000);
      expect(data.failedMsat).toBe(2000);
      expect(data.pendingMsat).toBe(3000);
    });
  });

  describe("config", () => {
    it("returns null when no config set", async () => {
      const res = await doGet(stub, "/get-config");
      const data = await json(res);
      expect(data).toBeNull();
    });

    it("set-config stores and get-config retrieves", async () => {
      await doPost(stub, "/set-config", {
        K2: "deadbeef",
        payment_method: "clnrest",
        ln_address: "test@example.com",
      });
      const res = await doGet(stub, "/get-config");
      const data = await json(res);
      expect(data.payment_method).toBe("clnrest");
      expect(data.K2).toBe("deadbeef");
      expect(data.ln_address).toBe("test@example.com");
    });

    it("set-k2 updates K2 without changing payment_method", async () => {
      await doPost(stub, "/set-config", { K2: "old", payment_method: "clnrest" });
      await doPost(stub, "/set-k2", { K2: "new" });
      const res = await doGet(stub, "/get-config");
      const data = await json(res);
      expect(data.K2).toBe("new");
      expect(data.payment_method).toBe("clnrest");
    });

    it("set-k2 creates config row if missing", async () => {
      await doPost(stub, "/set-k2", { K2: "abc" });
      const res = await doGet(stub, "/get-config");
      const data = await json(res);
      expect(data.K2).toBe("abc");
      expect(data.payment_method).toBe("fakewallet");
    });
  });

  describe("import-state reserved-key guard (ops#43)", () => {
    it("rejects config_json planting all three reserved keys with 400 + reserved_keys list", async () => {
      const res = await doPost(stub, "/import-state", {
        version: 1,
        card_config: {
          K2: "col-k2",
          payment_method: "clnrest",
          pull_payment_id: "col-pp",
          config_json: JSON.stringify({ K2: "json-k2", payment_method: "proxy", pull_payment_id: "json-pp" }),
        },
      });
      expect(res.status).toBe(400);
      const data = await json(res);
      expect(data.error).toContain("Reserved keys");
      expect(data.reserved_keys).toEqual(["K2", "payment_method", "pull_payment_id"]);
    });

    it("rejects falsy reserved extras: K2 null and payment_method empty string", async () => {
      const k2res = await doPost(stub, "/import-state", {
        version: 1,
        card_config: { K2: "col-k2", payment_method: "clnrest", config_json: JSON.stringify({ K2: null }) },
      });
      expect(k2res.status).toBe(400);
      expect((await json(k2res)).reserved_keys).toEqual(["K2"]);

      const pmres = await doPost(stub, "/import-state", {
        version: 1,
        card_config: { K2: "col-k2", payment_method: "clnrest", config_json: JSON.stringify({ payment_method: "" }) },
      });
      expect(pmres.status).toBe(400);
      expect((await json(pmres)).reserved_keys).toEqual(["payment_method"]);
    });

    it("validates BEFORE the DELETEs: refused import leaves existing config untouched", async () => {
      await doPost(stub, "/set-config", { K2: "live-k2", payment_method: "clnrest", custom: "x" });
      const res = await doPost(stub, "/import-state", {
        version: 1,
        card_config: { K2: "col-k2", payment_method: "proxy", config_json: JSON.stringify({ K2: "json-k2" }) },
      });
      expect(res.status).toBe(400);
      const data = await json(await doGet(stub, "/get-config"));
      expect(data.K2).toBe("live-k2");
      expect(data.payment_method).toBe("clnrest");
      expect(data.custom).toBe("x");
    });

    it("still imports non-reserved extras and unparseable config_json verbatim", async () => {
      const ok = await doPost(stub, "/import-state", {
        version: 1,
        card_config: { K2: "col-k2", payment_method: "clnrest", config_json: JSON.stringify({ custom: 1 }) },
      });
      expect(ok.status).toBe(200);
      const data = await json(await doGet(stub, "/get-config"));
      expect(data.K2).toBe("col-k2");
      expect(data.payment_method).toBe("clnrest");
      expect(data.custom).toBe(1);

      const raw = await doPost(stub, "/import-state", {
        version: 1,
        card_config: { K2: "col-k2", payment_method: "clnrest", config_json: "{not json" },
      });
      expect(raw.status).toBe(200);
      const exported = await json(await doGet(stub, "/export-state"));
      expect(exported.card_config.config_json).toBe("{not json");
    });
  });

  describe("/reset is retired (C3e)", () => {
    it("the route is gone: the counter mark, the claim and the k1 challenge stand", async () => {
      await doPost(stub, "/record-tap", { counterValue: 10, bolt11: "lnbc1" });
      const issued = await json(await doPost(stub, "/k1-issue", { counterValue: 3, maxAgeSec: 60 }));
      expect(issued.k1).toMatch(/^[0-9a-f]{32}$/);

      const resetRes = await doPost(stub, "/reset", {});

      expect(resetRes.status).toBe(404);
      expect((await json(await doPost(stub, "/check", { counterValue: 1 }))).accepted).toBe(false);
      expect((await json(await doPost(stub, "/claim-tap", { counter: 10, bolt11: "lnbc1-again" }))).claimed).toBe(false);
      expect((await json(await doPost(stub, "/k1-verify", { k1: issued.k1, counterValue: 3, ttlSeconds: 60 }))).valid).toBe(true);
    });
  });

  describe("k1 challenges (K1_FRESH, audit #13)", () => {
    it("issues 32-hex challenges bound to the counter, distinct per issue", async () => {
      const first = await json(await doPost(stub, "/k1-issue", { counterValue: 7, maxAgeSec: 60 }));
      const second = await json(await doPost(stub, "/k1-issue", { counterValue: 7, maxAgeSec: 60 }));
      expect(first.k1).toMatch(/^[0-9a-f]{32}$/);
      expect(second.k1).toMatch(/^[0-9a-f]{32}$/);
      expect(first.k1).not.toBe(second.k1);
    });

    it("verifies once, then the same k1 is unknown (single-use)", async () => {
      const { k1 } = await json(await doPost(stub, "/k1-issue", { counterValue: 8, maxAgeSec: 60 }));
      const first = await json(await doPost(stub, "/k1-verify", { k1, counterValue: 8, ttlSeconds: 60 }));
      expect(first.valid).toBe(true);
      const second = await json(await doPost(stub, "/k1-verify", { k1, counterValue: 8, ttlSeconds: 60 }));
      expect(second.valid).toBe(false);
      expect(second.reason).toContain("Unknown or already used");
    });

    it("rejects a challenge presented against a different counter without consuming it", async () => {
      const { k1 } = await json(await doPost(stub, "/k1-issue", { counterValue: 9, maxAgeSec: 60 }));
      const mismatch = await json(await doPost(stub, "/k1-verify", { k1, counterValue: 10, ttlSeconds: 60 }));
      expect(mismatch.valid).toBe(false);
      expect(mismatch.reason).toContain("does not match");
      // still outstanding for the right counter
      const ok = await json(await doPost(stub, "/k1-verify", { k1, counterValue: 9, ttlSeconds: 60 }));
      expect(ok.valid).toBe(true);
    });

    it("expires a challenge past its TTL window", async () => {
      const { k1 } = await json(await doPost(stub, "/k1-issue", { counterValue: 11, maxAgeSec: 0 }));
      const verdict = await json(await doPost(stub, "/k1-verify", { k1, counterValue: 11, ttlSeconds: 0 }));
      expect(verdict.valid).toBe(false);
      expect(verdict.reason).toContain("expired");
    });

    it("rejects malformed verify payloads with 400", async () => {
      const res = await doPost(stub, "/k1-verify", { k1: "", counterValue: -1, ttlSeconds: 60 });
      expect(res.status).toBe(400);
      const issueRes = await doPost(stub, "/k1-issue", { counterValue: -3 });
      expect(issueRes.status).toBe(400);
    });
  });

  describe("provenance tracking", () => {
    it("mark-pending stores provenance fields", async () => {
      await doPost(stub, "/mark-pending", {
        key_provenance: "env_issuer",
        key_fingerprint: "abcd1234efgh5678",
        key_label: "production",
      });
      const res = await doGet(stub, "/card-state");
      const data = await json(res);
      expect(data.key_provenance).toBe("env_issuer");
      expect(data.key_fingerprint).toBe("abcd1234efgh5678");
      expect(data.key_label).toBe("production");
    });

    it("discover preserves provenance via COALESCE", async () => {
      await doPost(stub, "/mark-pending", {
        key_provenance: "public_issuer",
        key_fingerprint: "aaa",
      });
      await doPost(stub, "/discover", {
        key_provenance: null,
        key_fingerprint: null,
        key_label: "override-label",
        active_version: 1,
      });
      const res = await doGet(stub, "/card-state");
      const data = await json(res);
      expect(data.key_provenance).toBe("public_issuer");
      expect(data.key_fingerprint).toBe("aaa");
      expect(data.key_label).toBe("override-label");
    });
  });

  describe("404", () => {
    it("returns 404 for unknown path", async () => {
      const res = await doGet(stub, "/nonexistent");
      expect(res.status).toBe(404);
    });
  });

  // ops#42 pre-validate decision: rowid-alias binds on /import-state are
  // validated before the DELETE phase, so the SQLITE_MISMATCH jsg error
  // (which escapes the dispatcher catch and rejects the stub RPC — the
  // ops#37 wave 3 parked family) never fires; the dispatcher answers with
  // a 400 it controls and existing rows survive.
  describe("import-state rowid-alias validation", () => {
    const badTapBody = (counter: unknown) => ({
      version: 1,
      taps: [
        { counter, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 100, updated_at: 100 },
      ],
    });

    it('rejects a non-numeric tap counter with a 400 before any DELETE', async () => {
      const res = await doPost(stub, "/import-state", badTapBody("abc"));
      expect(res.status).toBe(400);
      const data = await json(res);
      expect(data.error).toBe("Invalid import body: taps[0].counter must be an integer or null");
    });

    it("rejects a float tap counter with a 400 before any DELETE", async () => {
      const res = await doPost(stub, "/import-state", badTapBody(5.5));
      expect(res.status).toBe(400);
      const data = await json(res);
      expect(data.error).toBe("Invalid import body: taps[0].counter must be an integer or null");
    });

    it("rejects a hex-literal tap counter with a 400 (Number()/affinity divergence closed)", async () => {
      const res = await doPost(stub, "/import-state", badTapBody("0x10"));
      expect(res.status).toBe(400);
      const data = await json(res);
      expect(data.error).toBe("Invalid import body: taps[0].counter must be an integer or null");
    });

    it("keeps existing rows intact when the import is rejected", async () => {
      await doPost(stub, "/record-read", { counterValue: 5 });
      const res = await doPost(stub, "/import-state", badTapBody("abc"));
      expect(res.status).toBe(400);
      const list = await json(await doGet(stub, "/list-taps"));
      expect(list.taps).toHaveLength(1);
      expect(list.taps[0].counter).toBe(5);
    });

    it("rejects a non-integer transaction id with a 400", async () => {
      const res = await doPost(stub, "/import-state", {
        version: 1,
        transactions: [
          { id: "abc", counter: 1, amount: 10, balance_after: 90, created_at: 100, note: null, voided_at: null },
        ],
      });
      expect(res.status).toBe(400);
      const data = await json(res);
      expect(data.error).toBe("Invalid import body: transactions[0].id must be an integer or null");
    });

    it("rejects a non-integer transaction counter with a 400", async () => {
      const res = await doPost(stub, "/import-state", {
        version: 1,
        transactions: [
          { id: 1, counter: 4.5, amount: 10, balance_after: 90, created_at: 100, note: null, voided_at: null },
        ],
      });
      expect(res.status).toBe(400);
      const data = await json(res);
      expect(data.error).toBe("Invalid import body: transactions[0].counter must be an integer or null");
    });

    it("still accepts null (auto-assign) and numeric-string counters", async () => {
      const res = await doPost(stub, "/import-state", {
        version: 1,
        taps: [
          { counter: "123", bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 100, updated_at: 100 },
          { counter: null, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 110, updated_at: 110 },
        ],
      });
      expect(res.status).toBe(200);
      const list = await json(await doGet(stub, "/list-taps"));
      expect(list.taps.map((t: { counter: number }) => t.counter).sort((a: number, b: number) => b - a)).toEqual([124, 123]);
    });
  });

  // ops#65 pre-validate decision: NOT NULL required fields on
  // /import-state are validated before the DELETE phase. Verified this
  // session: the NOT NULL violation is another ESCAPED jsg class
  // (`NOT NULL constraint failed ... SQLITE_CONSTRAINT_NOTNULL` rejects
  // the stub RPC outside the dispatcher's catch), same observable as the
  // SQLITE_MISMATCH family — the 400 is the only dispatcher-controlled
  // surface, and refused imports leave existing rows intact.
  describe("import-state NOT NULL validation", () => {
    it("rejects a tap missing created_at with a 400 before any DELETE", async () => {
      const res = await doPost(stub, "/import-state", {
        version: 1,
        taps: [
          { counter: 9, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, updated_at: 100 },
        ],
      });
      expect(res.status).toBe(400);
      const data = await json(res);
      expect(data.error).toBe("Invalid import body: taps[0].created_at must not be null");
    });

    it("keeps the seeded tap when the import is refused", async () => {
      await doPost(stub, "/record-read", { counterValue: 5 });
      const res = await doPost(stub, "/import-state", {
        version: 1,
        taps: [
          { counter: 9, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, updated_at: 100 },
        ],
      });
      expect(res.status).toBe(400);
      const list = await json(await doGet(stub, "/list-taps"));
      expect(list.taps).toHaveLength(1);
      expect(list.taps[0].counter).toBe(5);
    });

    it("rejects a transaction missing amount with a 400", async () => {
      const res = await doPost(stub, "/import-state", {
        version: 1,
        transactions: [
          { id: 7, counter: null, balance_after: 5, created_at: 100, note: null, voided_at: null },
        ],
      });
      expect(res.status).toBe(400);
      const data = await json(res);
      expect(data.error).toBe("Invalid import body: transactions[0].amount must not be null");
    });

    it("rejects a null replay_state.last_counter with a 400", async () => {
      const res = await doPost(stub, "/import-state", { version: 1, replay_state: { singleton: 1, last_counter: null } });
      expect(res.status).toBe(400);
      const data = await json(res);
      expect(data.error).toBe("Invalid import body: replay_state.last_counter must not be null");
    });

    it("rejects a null card_state.state with a 400", async () => {
      const res = await doPost(stub, "/import-state", { version: 1, card_state: { singleton: 1, state: null, latest_issued_version: 0, balance: 0 } });
      expect(res.status).toBe(400);
      const data = await json(res);
      expect(data.error).toBe("Invalid import body: card_state.state must not be null");
    });

    it("accepts a null card_state.balance — the handler defaults it to 0 (mock divergence fixed)", async () => {
      const res = await doPost(stub, "/import-state", { version: 1, card_state: { singleton: 1, state: "active", latest_issued_version: 1, balance: null } });
      expect(res.status).toBe(200);
      const data = await json(res);
      expect(data.restored).toBe(true);
      const cs = await json(await doGet(stub, "/card-state"));
      expect(cs.balance).toBe(0);
    });

    it("auto-assigns a null transaction id from the AUTOINCREMENT high-water mark", async () => {
      await doPost(stub, "/credit", { amount: 10, note: "seed" });
      const res = await doPost(stub, "/import-state", {
        version: 1,
        transactions: [
          { id: null, counter: null, amount: 5, balance_after: 5, created_at: 100, note: null, voided_at: null },
        ],
      });
      expect(res.status).toBe(200);
      const txns = await json(await doGet(stub, "/transactions"));
      expect(txns.transactions).toHaveLength(1);
      expect(txns.transactions[0].id).toBe(2);
    });
  });

  // ops#71 pre-validate decision: duplicate effective rowid keys on
  // /import-state are rejected before the DELETE phase. Verified on the
  // real stub (ops#65 session probe): the second INSERT fails with an
  // ESCAPED `UNIQUE constraint failed ... SQLITE_CONSTRAINT_PRIMARYKEY`
  // and the import lands PARTIALLY applied; the mock used to return a
  // bogus 200 with silent last-write-wins.
  describe("import-state duplicate-rowid validation", () => {
    it("rejects duplicate tap counters with a 400 before any DELETE", async () => {
      const res = await doPost(stub, "/import-state", {
        version: 1,
        taps: [
          { counter: 5, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 100, updated_at: 100 },
          { counter: 5, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 110, updated_at: 110 },
        ],
      });
      expect(res.status).toBe(400);
      const data = await json(res);
      expect(data.error).toBe("Invalid import body: taps[1].counter duplicates taps[0].counter");
    });

    it('rejects coercion-equal counters ("123" and 123) with a 400', async () => {
      const res = await doPost(stub, "/import-state", {
        version: 1,
        taps: [
          { counter: "123", bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 100, updated_at: 100 },
          { counter: 123, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 110, updated_at: 110 },
        ],
      });
      expect(res.status).toBe(400);
      const data = await json(res);
      expect(data.error).toBe("Invalid import body: taps[1].counter duplicates taps[0].counter");
    });

    it("rejects a null counter colliding with a later explicit 1 (auto-assign simulation)", async () => {
      const res = await doPost(stub, "/import-state", {
        version: 1,
        taps: [
          { counter: null, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 100, updated_at: 100 },
          { counter: 1, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 110, updated_at: 110 },
        ],
      });
      expect(res.status).toBe(400);
      const data = await json(res);
      expect(data.error).toBe("Invalid import body: taps[1].counter duplicates auto-assigned taps[0].counter (null)");
    });

    it("rejects duplicate transaction ids with a 400", async () => {
      const res = await doPost(stub, "/import-state", {
        version: 1,
        transactions: [
          { id: 7, counter: null, amount: 5, balance_after: 5, created_at: 100, note: null, voided_at: null },
          { id: 7, counter: null, amount: 6, balance_after: 6, created_at: 110, note: null, voided_at: null },
        ],
      });
      expect(res.status).toBe(400);
      const data = await json(res);
      expect(data.error).toBe("Invalid import body: transactions[1].id duplicates transactions[0].id");
    });

    it("keeps existing rows intact when the import is refused", async () => {
      await doPost(stub, "/record-read", { counterValue: 5 });
      const res = await doPost(stub, "/import-state", {
        version: 1,
        taps: [
          { counter: 5, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 100, updated_at: 100 },
          { counter: 5, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 110, updated_at: 110 },
        ],
      });
      expect(res.status).toBe(400);
      const list = await json(await doGet(stub, "/list-taps"));
      expect(list.taps).toHaveLength(1);
      expect(list.taps[0].counter).toBe(5);
    });

    it("imports non-colliding mixed batches (negative, null, explicit) without false positives", async () => {
      const res = await doPost(stub, "/import-state", {
        version: 1,
        taps: [
          { counter: -5, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 100, updated_at: 100 },
          { counter: null, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 110, updated_at: 110 },
          { counter: 9, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 120, updated_at: 120 },
        ],
      });
      expect(res.status).toBe(200);
      const list = await json(await doGet(stub, "/list-taps"));
      // SQLite auto-assigns largest-so-far + 1: -5 pulls the null to -4.
      expect(list.taps.map((t: { counter: number }) => t.counter).sort((a: number, b: number) => b - a)).toEqual([9, -4, -5]);
    });
  });

  describe("/mark-transmitted fail-closed (C3c L1)", () => {
    it("answers 404 {updated:false} when no tap row matches and creates nothing", async () => {
      const res = await doPost(stub, "/mark-transmitted", { counter: 42 });
      expect(res.status).toBe(404);
      const data = await json(res);
      expect(data).toMatchObject({ updated: false });
      const exported = await json(await doGet(stub, "/export-state"));
      expect(exported.taps).toEqual([]);
    });
  });

  describe("import-state restores taps.transmitted (C3c L2)", () => {
    it("preserves transmitted=1 when present and defaults absent transmitted to null", async () => {
      const res = await doPost(stub, "/import-state", {
        version: 1,
        taps: [
          {
            counter: 10,
            bolt11: "lnbc10n1inflight",
            status: "paying",
            payment_hash: null,
            amount_msat: 1000,
            user_agent: null,
            request_url: null,
            created_at: 100,
            updated_at: 101,
            transmitted: 1,
          },
          {
            counter: 11,
            bolt11: "lnbc10n1legacy",
            status: "pending",
            payment_hash: null,
            amount_msat: 1000,
            user_agent: null,
            request_url: null,
            created_at: 102,
            updated_at: 102,
          },
        ],
      });
      expect(res.status).toBe(200);
      const exported = await json(await doGet(stub, "/export-state"));
      const tap10 = exported.taps.find((t: { counter: number }) => t.counter === 10);
      const tap11 = exported.taps.find((t: { counter: number }) => t.counter === 11);
      expect(tap10).toMatchObject({ counter: 10, status: "paying", transmitted: 1 });
      expect(tap11).toMatchObject({ counter: 11, status: "pending", transmitted: null });
    });
  });

  describe("/find-settled-invoice (B3 duplicate debit)", () => {
    it("answers with the earliest completed tap carrying exactly this invoice; failed, unknown and unsent taps do not count", async () => {
      await doPost(stub, "/record-tap", { counterValue: 2, bolt11: "lnbc10n1unsettled", amountMsat: 1000 });
      await doPost(stub, "/update-tap-status", { counter: 2, status: "failed" });
      await doPost(stub, "/record-tap", { counterValue: 3, bolt11: "lnbc10n1unsettled", amountMsat: 1000 });
      await doPost(stub, "/update-tap-status", { counter: 3, status: "unknown" });
      await doPost(stub, "/record-tap", { counterValue: 4, bolt11: "lnbc10n1settled", amountMsat: 1000 });

      // A failed, an unknown and a merely recorded tap: none of them settled the invoice.
      expect(await json(await doPost(stub, "/find-settled-invoice", { bolt11: "lnbc10n1unsettled" }))).toEqual({ settled: false, counter: null });
      expect(await json(await doPost(stub, "/find-settled-invoice", { bolt11: "lnbc10n1settled" }))).toEqual({ settled: false, counter: null });

      await doPost(stub, "/update-tap-status", { counter: 4, status: "completed" });
      await doPost(stub, "/record-tap", { counterValue: 5, bolt11: "LNBC10N1SETTLED", amountMsat: 1000 });
      await doPost(stub, "/update-tap-status", { counter: 5, status: "completed" });

      // bech32 is case-insensitive; the earliest completed tap is the one reported.
      expect(await json(await doPost(stub, "/find-settled-invoice", { bolt11: "lnbc10n1settled" }))).toEqual({ settled: true, counter: 4 });
      expect(await json(await doPost(stub, "/find-settled-invoice", { bolt11: "LNBC10N1Settled" }))).toEqual({ settled: true, counter: 4 });
      expect(await json(await doPost(stub, "/find-settled-invoice", { bolt11: "lnbc10n1settledx" }))).toEqual({ settled: false, counter: null });

      for (const body of [{ bolt11: "" }, {}, { bolt11: 123 }]) {
        expect((await doPost(stub, "/find-settled-invoice", body)).status).toBe(400);
      }
    });

    it("leaves every tap row untouched — the lookup only reads", async () => {
      await doPost(stub, "/record-tap", { counterValue: 6, bolt11: "lnbc10n1readonly", amountMsat: 1000 });
      await doPost(stub, "/update-tap-status", { counter: 6, status: "completed" });
      const { exported_at: _exportedBefore, ...before } = await json(await doGet(stub, "/export-state"));

      await doPost(stub, "/find-settled-invoice", { bolt11: "lnbc10n1readonly" });
      await doPost(stub, "/find-settled-invoice", { bolt11: "lnbc10n1absent" });
      await doPost(stub, "/find-settled-invoice", {});

      const { exported_at: _exportedAfter, ...after } = await json(await doGet(stub, "/export-state"));
      expect(after).toEqual(before);
    });
  });
});
