import { describe, expect } from "vitest";
import { runFaultScenario, type ScenarioContext } from "./scenarioRunner.js";

// FINDING-2 — docs/engineering-campaign/evidence/C/FAULT-FINDING-2.md
//
// When the Durable Object commits a mutation but its response is lost, the
// operator handler answers 500 "Internal error" — the same response it gives
// when nothing was applied. The operator cannot tell the two apart. Because
// operator-handler replay enforcement is intentionally OFF by default
// (AGENTS.md "Replay enforcement is intentionally DISABLED"), the natural
// reaction to a 500 — retry the same request — applied the operation a
// second time.
//
// FIXED (unit C3c, PAYMENT-INTENTS.md §1): the operator page sends a fresh
// idempotency key with every form submission and keeps it across failed
// attempts of that submission. The Durable Object stores the key on the
// transaction it writes and answers a repeat of the same key with the ORIGINAL
// result instead of applying the operation again. A request without a key
// keeps today's behaviour. Both scenarios assert the fixed behaviour in
// default mode; mitigation.fault.ts still shows that REPLAY_ENFORCE=1
// (existing flag, default OFF) refuses the retry as well.

interface ProvisionedCard {
  uid: string;
  k1: string;
  k2: string;
}

async function fundedCard(ctx: ScenarioContext, amount: number): Promise<ProvisionedCard> {
  await ctx.operatorLogin();
  const uid = ctx.makeUid();
  const { k1, k2, status } = await ctx.provisionCard(uid);
  expect(status).toBe(200);
  expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
  if (amount > 0) {
    expect((await ctx.topUp(uid, amount, k1, k2, 2)).status).toBe(200);
  }
  return { uid, k1, k2 };
}

describe("fault-2: ambiguous failure plus retry applies an operator financial op exactly once", () => {
  runFaultScenario({
    id: "fault-2-a",
    title: "top-up committed but response lost, operator retries the same submission: card is credited exactly once",
    seed: 4201,
    expectedDurableOutcome:
      "After an ambiguous failure the operator's retry of the identical top-up must leave the card credited exactly once " +
      "(balance 1000, one +1000 transaction).",
    // No `known` pin: default mode runs `run`, which asserts the fixed
    // behaviour. FAULT-FINDING-2.md records the commit that fixed it.
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 0);
      ctx.fault.doCtrl.addRule({ uid, path: "/credit", times: 1, mode: { type: "dropResponse" } });

      // One form submission: the SAME key on the first attempt and on the retry.
      const key = "fault-2-a-topup-submission";
      expect((await ctx.topUp(uid, 1000, k1, k2, 3, {}, key)).status).toBe(500);
      expect((await ctx.assertLedgerWhole(uid)).balance).toBe(1000);

      const retry = await ctx.topUp(uid, 1000, k1, k2, 3, {}, key);
      expect(retry.status).toBe(200);
      expect((await retry.json()) as Record<string, unknown>).toMatchObject({
        success: true,
        amount: 1000,
        balance: 1000,
        idempotentReplay: true,
      });

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(1000);
      expect(snap.transactions.map((t) => t.amount)).toEqual([1000]);

      // A key that already names another operation is refused; nothing is applied.
      const conflict = await ctx.topUp(uid, 500, k1, k2, 3, {}, key);
      expect(conflict.status).toBe(409);
      expect((await ctx.assertLedgerWhole(uid)).balance).toBe(1000);

      // An intentional second top-up is a new submission: new key, applied.
      const second = await ctx.topUp(uid, 1000, k1, k2, 3, {}, "fault-2-a-second-submission");
      expect(second.status).toBe(200);
      expect((await second.json()) as Record<string, unknown>).not.toHaveProperty("idempotentReplay", true);
      expect((await ctx.assertLedgerWhole(uid)).balance).toBe(2000);
    },
  });

  runFaultScenario({
    id: "fault-2-b",
    title: "POS charge committed but response lost, operator retries the same submission: cardholder is debited exactly once",
    seed: 4202,
    expectedDurableOutcome:
      "After an ambiguous failure the operator's retry of the identical POS charge must debit the card exactly once " +
      "(balance 1600 after one -400 from 2000).",
    // No `known` pin: default mode runs `run`, which asserts the fixed
    // behaviour. FAULT-FINDING-2.md records the commit that fixed it.
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 2000);
      ctx.fault.doCtrl.addRule({ uid, path: "/debit", times: 1, mode: { type: "dropResponse" } });

      const key = "fault-2-b-charge-submission";
      expect((await ctx.posCharge(uid, 400, k1, k2, 3, {}, key)).status).toBe(500);
      expect((await ctx.assertLedgerWhole(uid)).balance).toBe(1600);

      const retry = await ctx.posCharge(uid, 400, k1, k2, 3, {}, key);
      expect(retry.status).toBe(200);
      const body = (await retry.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ success: true, amount: 400, balance: 1600, idempotentReplay: true });

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(1600);
      expect(snap.transactions.map((t) => t.amount)).toEqual([2000, -400]);
      // The retry reports the ORIGINAL transaction, not a new one.
      expect(body.txnId).toBe(snap.transactions[1]!.id);

      // Without a key the request keeps today's behaviour: a second charge is a
      // second charge.
      const unkeyed = await ctx.posCharge(uid, 400, k1, k2, 3);
      expect(unkeyed.status).toBe(200);
      expect((await ctx.assertLedgerWhole(uid)).transactions.map((t) => t.amount)).toEqual([2000, -400, -400]);
    },
  });
});
