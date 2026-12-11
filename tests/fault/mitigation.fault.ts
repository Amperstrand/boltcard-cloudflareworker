import { describe, expect } from "vitest";
import { runFaultScenario, type ScenarioContext } from "./scenarioRunner.js";

// Existing opt-in mitigation flags (default OFF in wrangler.toml):
//   REPLAY_ENFORCE=1  — blocks counter reuse across operator & LNURL paths
//   K1_FRESH=1        — issues single-use random k1 challenges stored in DO
//
// Proves how each flag behaves under fault injection without modifying
// production defaults.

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

describe("Opt-in mitigation flags under fault injection (REPLAY_ENFORCE, K1_FRESH)", () => {
  runFaultScenario({
    id: "F-MIT-01",
    title: "REPLAY_ENFORCE=1 blocks FINDING-2 retry double-apply after DO /credit and /debit dropResponse",
    seed: 6301,
    envOverrides: { REPLAY_ENFORCE: "1" },
    expectedDurableOutcome:
      "With REPLAY_ENFORCE=1, retrying the identical top-up or POS charge after DO response drop returns 409; " +
      "card is credited/debited strictly once and ledger stays whole.",
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 0);

      // Top-up dropResponse + retry -> retry refused with 409, balance stays 1000.
      ctx.fault.doCtrl.addRule({ uid, path: "/credit", times: 1, mode: { type: "dropResponse" } });
      expect((await ctx.topUp(uid, 1000, k1, k2, 3)).status).toBe(500);
      expect((await ctx.topUp(uid, 1000, k1, k2, 3)).status).toBe(409);
      expect((await ctx.assertLedgerWhole(uid)).balance).toBe(1000);

      // POS charge dropResponse + retry -> retry refused with 409, balance stays 600.
      ctx.fault.doCtrl.addRule({ uid, path: "/debit", times: 1, mode: { type: "dropResponse" } });
      expect((await ctx.posCharge(uid, 400, k1, k2, 4)).status).toBe(500);
      expect((await ctx.posCharge(uid, 400, k1, k2, 4)).status).toBe(409);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(600);
      expect(snap.transactions.map((t) => t.amount)).toEqual([1000, -400]);
    },
  });

  runFaultScenario({
    id: "F-MIT-02",
    title: "K1_FRESH=1 under DO /k1-issue and /k1-verify failures + concurrent duplicate callbacks",
    seed: 6302,
    envOverrides: { K1_FRESH: "1" },
    expectedDurableOutcome:
      "DO /k1-issue unavailable returns 500 without exposing k1=c; DO /k1-verify unavailable returns 500 without debiting; " +
      "after recovery 4 concurrent callbacks with the same fresh k1 produce strictly 1 HTTP 200 and 3 HTTP 400, debiting once.",
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 1000);

      // /k1-issue unavailable on step 1 -> fails closed 500 (never falls back to k1=c).
      ctx.fault.doCtrl.addRule({ uid, path: "/k1-issue", times: 1, mode: { type: "unavailable" } });
      const tap3 = ctx.virtualTap(uid, 3, k1, k2);
      expect((await ctx.fetch(`/?p=${tap3.pHex}&c=${tap3.cHex}`)).status).toBe(500);

      // Recovery: step 1 issues fresh random k1 != cHex.
      const step1 = await ctx.fetch(`/?p=${tap3.pHex}&c=${tap3.cHex}`);
      expect(step1.status).toBe(200);
      const withdraw = (await step1.json()) as { k1: string };
      expect(withdraw.k1).toMatch(/^[0-9a-f]{32}$/i);
      expect(withdraw.k1.toLowerCase()).not.toBe(tap3.cHex.toLowerCase());

      // /k1-verify unavailable on callback -> fails closed 500, no debit, k1 NOT consumed.
      ctx.fault.doCtrl.addRule({ uid, path: "/k1-verify", times: 1, mode: { type: "unavailable" } });
      expect((await ctx.lnurlCallback(tap3.pHex, withdraw.k1, "lnbc3n1mit02", 300)).status).toBe(500);
      expect((await ctx.assertLedgerWhole(uid)).balance).toBe(1000);

      // 4 concurrent callbacks using that fresh k1 -> strictly 1 wins (200), 3 rejected (400).
      const responses = await Promise.all(
        Array.from({ length: 4 }, () => ctx.lnurlCallback(tap3.pHex, withdraw.k1, "lnbc3n1mit02", 300)),
      );
      expect(responses.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 400, 400, 400]);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(700);
      expect(snap.transactions.map((t) => t.amount)).toEqual([1000, -300]);
    },
  });
});
