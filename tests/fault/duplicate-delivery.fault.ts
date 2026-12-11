import { describe, expect } from "vitest";
import { runFaultScenario, type ScenarioContext } from "./scenarioRunner.js";
import { FAKE_HOSTS } from "./fakeExternalService.js";

// Duplicate delivery at both the HTTP boundary (concurrent identical client
// requests) and the Worker -> DO RPC boundary (doCtrl duplicateDelivery).
//
// CONCURRENCY NOTE (learned from the determinism check, run 2 of 2): with
// `concurrent: true` the proxy fires two copies of one RPC, so the DO runs
// TWO executions of the same handler that race for the same row. Exactly one
// wins inside SQLite (single-threaded between awaits). WHICH copy's response
// reaches the Worker handler is NOT deterministic, so for those scenarios the
// HTTP status is pinned as a pair with the durable outcome:
//   200 = the handler saw the winning execution -> mutation applied;
//   4xx = the handler saw the losing execution  -> mutation not applied by
//         this call (the tap/void is nevertheless consumed by the winner).
// A double application is never an accepted outcome in any branch.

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

describe("Duplicate delivery faults (HTTP concurrency and DO RPC duplication)", () => {
  runFaultScenario({
    id: "F-DUP-01",
    title: "5 concurrent identical LNURL-withdraw callbacks (fakewallet): strictly 1 debit, 4 rejected with 409",
    seed: 6001,
    expectedDurableOutcome:
      "5 concurrent identical fakewallet callbacks for the same tap produce exactly 1 HTTP 200 and 4 HTTP 409; " +
      "balance drops once (1000 -> 600), 1 debit transaction, ledger whole.",
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 1000);
      const tap = ctx.virtualTap(uid, 3, k1, k2);

      const responses = await Promise.all(
        Array.from({ length: 5 }, () => ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc4n1dup01", 400)),
      );
      const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409, 409, 409, 409]);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(600);
      expect(snap.transactions.map((t) => t.amount)).toEqual([1000, -400]);
      expect(snap.taps.find((t) => t.counter === 3)?.status).toBe("completed");
    },
  });

  runFaultScenario({
    id: "F-DUP-02",
    title: "4 concurrent identical LNURL-withdraw callbacks (CLN REST): strictly 1 outbound payment, 3 blocked with 409",
    seed: 6002,
    expectedDurableOutcome:
      "4 concurrent identical CLN REST callbacks produce exactly 1 HTTP 200 and 3 HTTP 409; " +
      "CLN REST receives exactly 1 call and settles 1 time; DO balance stays 0.",
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 0);
      await ctx.configureCardDirectly(uid, {
        K2: k2,
        payment_method: "clnrest",
        clnrest: { host: FAKE_HOSTS.clnrest, rune: "fault-rune" },
      });
      ctx.external.setBehaviour("clnrest", { type: "delayed_settlement", ms: 40 });

      const tap = ctx.virtualTap(uid, 2, k1, k2);
      const responses = await Promise.all(
        Array.from({ length: 4 }, () => ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1dup02", 1000)),
      );
      expect(responses.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 409, 409, 409]);

      expect(ctx.external.getCalls("clnrest")).toHaveLength(1);
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(1);
      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(0);
      expect(snap.taps.find((t) => t.counter === 2)?.status).toBe("completed");
    },
  });

  runFaultScenario({
    id: "F-DUP-03",
    title: "DO RPC duplicateDelivery on /record-tap and /claim-tap: at most one debit in every branch (status racy by construction)",
    seed: 6003,
    expectedDurableOutcome:
      "When the DO receives /record-tap twice concurrently: exactly one execution claims the tap. If the handler receives the " +
      "winner's response the callback is 200 and debits once (1000 -> 800); if it receives the loser's the callback is 409 and debits " +
      "nothing (balance stays 1000, tap consumed). Same for a duplicated /claim-tap. Never a double debit; ledger whole.",
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 1000);

      // Branch A: /record-tap duplicated concurrently, caller gets copy #0.
      ctx.fault.doCtrl.addRule({
        uid,
        path: "/record-tap",
        times: 1,
        mode: { type: "duplicateDelivery", concurrent: true, returnIndex: 0 },
      });
      const tap3 = ctx.virtualTap(uid, 3, k1, k2);
      const a = await ctx.lnurlCallback(tap3.pHex, tap3.cHex, "lnbc2n1dup03a", 200);
      expect([200, 409]).toContain(a.status);
      const afterA = await ctx.assertLedgerWhole(uid);
      expect(afterA.balance).toBe(a.status === 200 ? 800 : 1000);

      // Branch B: /record-tap duplicated concurrently, caller gets copy #1.
      ctx.fault.doCtrl.addRule({
        uid,
        path: "/record-tap",
        times: 1,
        mode: { type: "duplicateDelivery", concurrent: true, returnIndex: 1 },
      });
      const tap4 = ctx.virtualTap(uid, 4, k1, k2);
      const b = await ctx.lnurlCallback(tap4.pHex, tap4.cHex, "lnbc2n1dup03b", 200);
      expect([200, 409]).toContain(b.status);
      const afterB = await ctx.assertLedgerWhole(uid);
      expect(afterB.balance).toBe(afterA.balance - (b.status === 200 ? 200 : 0));

      // Branch C: step-1 tap, then /claim-tap duplicated concurrently (copy #0).
      const tap5 = ctx.virtualTap(uid, 5, k1, k2);
      expect((await ctx.fetch(`/?p=${tap5.pHex}&c=${tap5.cHex}`)).status).toBe(200);
      ctx.fault.doCtrl.addRule({
        uid,
        path: "/claim-tap",
        times: 1,
        mode: { type: "duplicateDelivery", concurrent: true, returnIndex: 0 },
      });
      const c = await ctx.lnurlCallback(tap5.pHex, tap5.cHex, "lnbc3n1dup03c", 300);
      expect([200, 409]).toContain(c.status);
      // Whatever the handler saw, the winning execution consumed the tap.
      expect((await ctx.lnurlCallback(tap5.pHex, tap5.cHex, "lnbc3n1dup03c", 300)).status).toBe(409);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(afterB.balance - (c.status === 200 ? 300 : 0));
      const debits = snap.transactions.filter((t) => t.amount < 0).map((t) => t.amount);
      expect(debits).toEqual(
        [a.status === 200 ? -200 : null, b.status === 200 ? -200 : null, c.status === 200 ? -300 : null].filter(
          (v): v is number => v !== null,
        ),
      );
    },
  });

  runFaultScenario({
    id: "F-DUP-04",
    title: "4 concurrent void requests for the same POS charge: strictly 1 succeeds, no double-void credit",
    seed: 6004,
    expectedDurableOutcome:
      "4 concurrent POST /operator/void/apply calls on the same charge txnId yield strictly 1 HTTP 200 and 3 rejections; " +
      "balance returns to 1000 (not 1400/1800), ledger has exactly 1 void credit row.",
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 1000);
      const chg = await ctx.posCharge(uid, 400, k1, k2, 3);
      expect(chg.status).toBe(200);
      const { txnId } = (await chg.json()) as { txnId: number };

      const responses = await Promise.all([
        ctx.voidTxn(uid, txnId, k1, k2, 4),
        ctx.voidTxn(uid, txnId, k1, k2, 5),
        ctx.voidTxn(uid, txnId, k1, k2, 6),
        ctx.voidTxn(uid, txnId, k1, k2, 7),
      ]);
      const okCount = responses.filter((r) => r.status === 200).length;
      expect(okCount).toBe(1);
      expect(responses.filter((r) => r.status !== 200).every((r) => r.status === 400 || r.status === 409)).toBe(true);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(1000);
      expect(snap.transactions.map((t) => t.amount)).toEqual([1000, -400, 400]);
    },
  });

  runFaultScenario({
    id: "F-DUP-05",
    title: "DO RPC duplicateDelivery on /void: DO idempotently rejects the second execution inside SQLite (status racy by construction)",
    seed: 6005,
    expectedDurableOutcome:
      "Duplicating the DO /void RPC concurrently credits back the voided charge exactly once: whichever copy's response reaches " +
      "the handler, balance returns to 1000 with one void credit row. The handler sees 200 (winning copy) or 400 " +
      "'Transaction already voided' (losing copy).",
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 1000);
      const chg = await ctx.posCharge(uid, 350, k1, k2, 3);
      expect(chg.status).toBe(200);
      const { txnId } = (await chg.json()) as { txnId: number };

      ctx.fault.doCtrl.addRule({
        uid,
        path: "/void",
        times: 1,
        mode: { type: "duplicateDelivery", concurrent: true, returnIndex: 0 },
      });
      const resp = await ctx.voidTxn(uid, txnId, k1, k2, 4);
      expect([200, 400]).toContain(resp.status);
      if (resp.status === 400) {
        expect(((await resp.json()) as { reason?: string }).reason).toContain("already voided");
      }
      expect(ctx.fault.doCtrl.getLog().some((c) => c.path === "/void" && c.faultApplied === "duplicateDelivery")).toBe(true);

      // Exactly one void credit, whichever response the handler received.
      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(1000);
      expect(snap.transactions.map((t) => t.amount)).toEqual([1000, -350, 350]);
    },
  });

  runFaultScenario({
    id: "F-DUP-06",
    title: "5 concurrent identical step-1 taps (GET /?p=...&c=...) stay idempotent and subsequent callback debits once",
    seed: 6006,
    expectedDurableOutcome:
      "5 concurrent step-1 taps all return 200 withdrawRequest with balance untouched (1000); subsequent callback debits once " +
      "(1000 -> 700) and its replay returns 409.",
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 1000);
      const tap = ctx.virtualTap(uid, 3, k1, k2);

      const step1 = await Promise.all(
        Array.from({ length: 5 }, () => ctx.fetch(`/?p=${tap.pHex}&c=${tap.cHex}`)),
      );
      expect(step1.every((r) => r.status === 200)).toBe(true);
      expect((await ctx.assertLedgerWhole(uid)).balance).toBe(1000);

      expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc3n1dup06", 300)).status).toBe(200);
      expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc3n1dup06", 300)).status).toBe(409);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(700);
      expect(snap.transactions.map((t) => t.amount)).toEqual([1000, -300]);
    },
  });
});
