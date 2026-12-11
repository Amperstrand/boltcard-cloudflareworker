import { describe, expect } from "vitest";
import { runFaultScenario, type ScenarioContext } from "./scenarioRunner.js";
import { createDeferred } from "./faultEnv.js";

// Concurrent operations and lifecycle transitions on the same card.
// Single DO RPCs serialize in SQLite, so same-card concurrent balance ops
// stay consistent. Multi-RPC TOCTOU between /card-state and /debit (terminate
// racing a charge or callback) is isolated in fault-6-terminate-toctou.fault.ts.

async function fundedCard(ctx: ScenarioContext, amount: number): Promise<{ uid: string; k1: string; k2: string }> {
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

describe("Concurrent operations and lifecycle interactions", () => {
  runFaultScenario({
    id: "F-CONC-01",
    title: "concurrent POS charges competing for limited balance: no overdraft, exact sum matches accepted charges",
    seed: 6201,
    expectedDurableOutcome:
      "6 concurrent 300-sat POS charges against a 1000-sat balance yield strictly 3 HTTP 200 and 3 HTTP 402; " +
      "final balance is 100 (never negative) and ledger is whole.",
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 1000);

      const responses = await Promise.all(
        [3, 4, 5, 6, 7, 8].map((ctr) => ctx.posCharge(uid, 300, k1, k2, ctr)),
      );
      const okCount = responses.filter((r) => r.status === 200).length;
      const insuffCount = responses.filter((r) => r.status === 402).length;
      expect(okCount).toBe(3);
      expect(insuffCount).toBe(3);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(100);
      expect(snap.transactions.filter((t) => t.amount === -300)).toHaveLength(3);
    },
  });

  runFaultScenario({
    id: "F-CONC-02",
    title: "concurrent top-up (+500) and POS charge (-300) serialized by DO: both succeed, exact balance 1200",
    seed: 6202,
    expectedDurableOutcome:
      "Interleaving a top-up (+500) and a POS charge (-300) on a 1000-sat card produces balance 1200 with both transactions " +
      "recorded and running balance_after consistent regardless of arrival order.",
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 1000);

      const arrived = createDeferred<void>();
      const release = createDeferred<void>();
      ctx.fault.doCtrl.addRule({ uid, path: "/credit", times: 1, mode: { type: "pause", arrived, release } });

      const topUpP = ctx.topUp(uid, 500, k1, k2, 3);
      await arrived.promise;
      const chargeResp = await ctx.posCharge(uid, 300, k1, k2, 4);
      release.resolve();
      const topUpResp = await topUpP;

      expect(chargeResp.status).toBe(200);
      expect(topUpResp.status).toBe(200);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(1200);
      expect(snap.transactions.map((t) => t.amount).sort((a, b) => a - b)).toEqual([-300, 500, 1000]);
    },
  });

  runFaultScenario({
    id: "F-CONC-03",
    title: "concurrent LNURL-withdraw callbacks on DISTINCT counters competing for limited balance: no overdraft",
    seed: 6203,
    expectedDurableOutcome:
      "4 concurrent LNURL callbacks on counters 3..6 for 400 each against balance 1000 yield 2 HTTP 200 and 2 HTTP 402; " +
      "final balance is 200, failed taps are recorded failed and cannot be replayed (409).",
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 1000);
      const taps = [3, 4, 5, 6].map((ctr) => ({ ctr, ...ctx.virtualTap(uid, ctr, k1, k2) }));

      const responses = await Promise.all(
        taps.map((t) => ctx.lnurlCallback(t.pHex, t.cHex, `lnbc4n1conc03c${t.ctr}`, 400)),
      );
      expect(responses.filter((r) => r.status === 200)).toHaveLength(2);
      expect(responses.filter((r) => r.status === 402)).toHaveLength(2);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(200);
      expect(snap.taps.filter((t) => t.status === "completed")).toHaveLength(2);
      expect(snap.taps.filter((t) => t.status === "failed")).toHaveLength(2);

      // Replaying any of the 4 taps (completed or failed) gets 409 (first-callback-wins).
      for (const t of taps) {
        expect((await ctx.lnurlCallback(t.pHex, t.cHex, `lnbc4n1conc03c${t.ctr}`, 400)).status).toBe(409);
      }
      expect((await ctx.assertLedgerWhole(uid)).balance).toBe(200);
    },
  });

  runFaultScenario({
    id: "F-CONC-04",
    title: "terminated card rejects subsequent operator ops (top-up, charge, refund, void) and step-1 tap",
    seed: 6204,
    expectedDurableOutcome:
      "After terminate commits, every subsequent top-up, POS charge, refund, void, and step-1 tap is rejected with 403 " +
      "and balance remains untouched at 800. (LNURL callback bypass on terminated cards is pinned separately in fault-6.)",
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 1000);
      const chg = await ctx.posCharge(uid, 200, k1, k2, 3);
      expect(chg.status).toBe(200);
      const { txnId } = (await chg.json()) as { txnId: number };

      const termResp = await ctx.fetch("/operator/cards/batch", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ uids: [uid], action: "terminate" }),
      });
      expect(termResp.status).toBe(200);

      expect((await ctx.topUp(uid, 500, k1, k2, 4)).status).toBe(403);
      expect((await ctx.posCharge(uid, 100, k1, k2, 5)).status).toBe(403);
      expect((await ctx.refund(uid, 100, k1, k2, 6)).status).toBe(403);
      expect((await ctx.voidTxn(uid, txnId, k1, k2, 7)).status).toBe(403);
      const tap8 = ctx.virtualTap(uid, 8, k1, k2);
      expect((await ctx.fetch(`/?p=${tap8.pHex}&c=${tap8.cHex}`)).status).toBe(403);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.state).toBe("terminated");
      expect(snap.balance).toBe(800);
      expect(snap.transactions.map((t) => t.amount)).toEqual([1000, -200]);
    },
  });

  runFaultScenario({
    id: "F-CONC-05",
    title: "wipe_requested followed by re-provisioning (UpdateVersion) preserves DO ledger balance and advances version",
    seed: 6205,
    expectedDurableOutcome:
      "Requesting wipe and re-provisioning updates active_version to 2 while preserving balance (1000) and transaction history; " +
      "v1 keys are rejected after v2 activation and v2 keys can transact normally.",
    async run(ctx) {
      const { uid, k1: k1v1, k2: k2v1 } = await fundedCard(ctx, 1000);

      expect(
        (
          await ctx.fetch("/operator/cards/batch", {
            method: "POST",
            contentType: "application/json",
            body: JSON.stringify({ uids: [uid], action: "wipe" }),
          })
        ).status,
      ).toBe(200);
      expect((await ctx.readDurable(uid)).state).toBe("wipe_requested");

      // Re-provision -> v2 keys_delivered -> activate via v2 tap.
      const v2 = await ctx.provisionCard(uid, "onExisting=UpdateVersion");
      expect(v2.status).toBe(200);
      expect(v2.k2).not.toBe(k2v1);
      expect((await ctx.activateCardByTap(uid, v2.k1, v2.k2, 3)).status).toBe(200);

      // Old v1 tap is rejected (wrong K2 for v2).
      expect((await ctx.posCharge(uid, 100, k1v1, k2v1, 4)).status).toBe(403);

      // v2 tap charges cleanly against the preserved 1000 balance.
      expect((await ctx.posCharge(uid, 250, v2.k1, v2.k2, 5)).status).toBe(200);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.state).toBe("active");
      expect(snap.balance).toBe(750);
      expect(snap.transactions.map((t) => t.amount)).toEqual([1000, -250]);
    },
  });
});
