import { describe, expect } from "vitest";
import { runFaultScenario, type ScenarioContext } from "./scenarioRunner.js";

// FINDING-2 — docs/engineering-campaign/evidence/C/FAULT-FINDING-2.md
//
// When the Durable Object commits a mutation but its response is lost, the
// operator handler answers 500 "Internal error" — the same response it gives
// when nothing was applied. The operator cannot tell the two apart. Because
// operator-handler replay enforcement is intentionally OFF by default
// (AGENTS.md "Replay enforcement is intentionally DISABLED"), the natural
// reaction to a 500 — retry the same request — applies the operation a
// second time.
//
// This file pins today's behaviour. FAULT_STRICT=1 asserts exactly-once and
// is red while FINDING-2 is open. mitigation.fault.ts shows that
// REPLAY_ENFORCE=1 (existing flag, default OFF) refuses the retry.

const DOC = "docs/engineering-campaign/evidence/C/FAULT-FINDING-2.md";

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

describe("fault-2: ambiguous failure plus retry applies an operator financial op twice", () => {
  runFaultScenario({
    id: "fault-2-a",
    title: "top-up committed but response lost, operator retries the same request: card is credited twice",
    seed: 4201,
    expectedDurableOutcome:
      "After an ambiguous failure the operator's retry of the identical top-up must leave the card credited exactly once " +
      "(balance 1000, one +1000 transaction).",
    known: {
      kind: "finding",
      id: "FINDING-2",
      docPath: DOC,
      summary:
        "DO /credit commits, its response is dropped, the handler answers 500; retrying the identical top-up credits again " +
        "(balance 2000, two +1000 rows).",
      async observedRun(ctx) {
        const { uid, k1, k2 } = await fundedCard(ctx, 0);
        ctx.fault.doCtrl.addRule({ uid, path: "/credit", times: 1, mode: { type: "dropResponse" } });

        const first = await ctx.topUp(uid, 1000, k1, k2, 3);
        expect(first.status).toBe(500);
        expect((await ctx.assertLedgerWhole(uid)).balance).toBe(1000);

        const retry = await ctx.topUp(uid, 1000, k1, k2, 3);
        expect(retry.status).toBe(200);
        expect(await retry.json()).toMatchObject({ balance: 2000 });

        const snap = await ctx.assertLedgerWhole(uid);
        expect(snap.balance).toBe(2000);
        expect(snap.transactions.map((t) => t.amount)).toEqual([1000, 1000]);
      },
    },
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 0);
      ctx.fault.doCtrl.addRule({ uid, path: "/credit", times: 1, mode: { type: "dropResponse" } });
      expect((await ctx.topUp(uid, 1000, k1, k2, 3)).status).toBe(500);
      const retry = await ctx.topUp(uid, 1000, k1, k2, 3);
      expect([200, 409]).toContain(retry.status);
      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(1000);
      expect(snap.transactions.map((t) => t.amount)).toEqual([1000]);
    },
  });

  runFaultScenario({
    id: "fault-2-b",
    title: "POS charge committed but response lost, operator retries the same request: cardholder is debited twice",
    seed: 4202,
    expectedDurableOutcome:
      "After an ambiguous failure the operator's retry of the identical POS charge must debit the card exactly once " +
      "(balance 1600 after one -400 from 2000).",
    known: {
      kind: "finding",
      id: "FINDING-2",
      docPath: DOC,
      summary:
        "DO /debit commits, its response is dropped, the handler answers 500; retrying the identical POS charge debits again " +
        "(balance 1200, two -400 rows).",
      async observedRun(ctx) {
        const { uid, k1, k2 } = await fundedCard(ctx, 2000);
        ctx.fault.doCtrl.addRule({ uid, path: "/debit", times: 1, mode: { type: "dropResponse" } });

        const first = await ctx.posCharge(uid, 400, k1, k2, 3);
        expect(first.status).toBe(500);
        expect((await ctx.assertLedgerWhole(uid)).balance).toBe(1600);

        const retry = await ctx.posCharge(uid, 400, k1, k2, 3);
        expect(retry.status).toBe(200);

        const snap = await ctx.assertLedgerWhole(uid);
        expect(snap.balance).toBe(1200);
        expect(snap.transactions.map((t) => t.amount)).toEqual([2000, -400, -400]);
      },
    },
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 2000);
      ctx.fault.doCtrl.addRule({ uid, path: "/debit", times: 1, mode: { type: "dropResponse" } });
      expect((await ctx.posCharge(uid, 400, k1, k2, 3)).status).toBe(500);
      const retry = await ctx.posCharge(uid, 400, k1, k2, 3);
      expect([200, 409]).toContain(retry.status);
      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(1600);
      expect(snap.transactions.map((t) => t.amount)).toEqual([2000, -400]);
    },
  });
});
