import { describe, expect } from "vitest";
import { runFaultScenario, type ScenarioContext } from "./scenarioRunner.js";
import { createDeferred } from "./faultEnv.js";
import { FAKE_LNURLPAY_ADDRESS } from "./fakeExternalService.js";

// FINDING-6 — docs/engineering-campaign/evidence/C/FAULT-FINDING-6.md
//
// Termination was NOT enforced inside the Durable Object financial/tap handlers
// (balanceHandlers.ts, tapHandlers.ts) AND was omitted entirely on the LNURL
// callback endpoints (handlers/lnurlHandler.ts:66, handlers/lnurlPayHandler.ts:69
// call resolveCardIdentity without requireState:true and never check
// isCardTerminated).
//
// Three direct consequences — all FIXED; every scenario asserts the fixed
// behaviour in default mode:
//   fault-6-a  TOCTOU: an in-flight POS charge paused between /card-state and
//              /debit still committed and debited a terminated card.
//              FIXED by unit C3c: /credit and /debit enforce the canWithdraw()
//              allow-list where the balance is written.
//   fault-6-b  Sequential bypass + replay reset: after terminate commits
//              (which also wiped `taps` and `replay_state`), calling
//              /boltcards/api/v1/lnurl/cb directly — even with a tap already
//              spent BEFORE termination — returned 200 and drained the card.
//              FIXED by the ledger F2/F3 work (1e63ea2): the callback refuses a
//              terminated card and terminate keeps the claims.
//   fault-6-c  Sequential bypass: /lnurlp/cb on a terminated lnurlpay card
//              returned 200 and issued an invoice.
//              FIXED by unit C3c: the callback resolves the card with its
//              state and applies the same canWithdraw() gate.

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

describe("fault-6: terminated cards cannot be debited (DO gate and LNURL callback gate)", () => {
  runFaultScenario({
    id: "fault-6-a",
    title: "TOCTOU: POS charge passes /card-state, card is terminated before /debit runs: /debit refuses inside the DO",
    seed: 4601,
    expectedDurableOutcome:
      "Once /terminate has committed (state='terminated'), an in-flight POS charge whose /debit arrives afterward must be " +
      "refused (403/409) inside DO and leave the terminated card's balance unchanged at 1000.",
    // No `known` pin: default mode runs `run`, which asserts the fixed
    // behaviour (403, balance 1000, one row). FAULT-FINDING-6.md records the
    // commit that fixed it.
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 1000);

      const arrived = createDeferred<void>();
      const release = createDeferred<void>();
      ctx.fault.doCtrl.addRule({ uid, path: "/debit", times: 1, mode: { type: "pause", arrived, release } });

      const chargeP = ctx.posCharge(uid, 400, k1, k2, 3);
      await arrived.promise;

      expect(
        (
          await ctx.fetch("/operator/cards/batch", {
            method: "POST",
            contentType: "application/json",
            body: JSON.stringify({ uids: [uid], action: "terminate" }),
          })
        ).status,
      ).toBe(200);
      expect((await ctx.readDurable(uid)).state).toBe("terminated");

      release.resolve();
      const chargeResp = await chargeP;
      expect(chargeResp.status).toBe(403);
      expect(((await chargeResp.json()) as { error?: string }).error).toBe("Card has been terminated. Re-activate to use.");

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.state).toBe("terminated");
      expect(snap.balance).toBe(1000);
      expect(snap.transactions.map((t) => t.amount)).toEqual([1000]);
    },
  });

  runFaultScenario({
    id: "fault-6-b",
    title: "after terminate, the LNURL callback refuses a terminated card even when an already-spent tap is re-presented",
    seed: 4602,
    expectedDurableOutcome:
      "After a card is terminated, /boltcards/api/v1/lnurl/cb must reject with 403 and leave balance unchanged (700) " +
      "with no new debits or tap rows — especially when re-presenting a tap already spent before termination.",
    // No `known` pin any more: default mode runs `run`, which asserts the
    // fixed behaviour (403 or 409, balance 700, one debit). FAULT-FINDING-6.md
    // records the commit that fixed it.
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 1000);
      const tap3 = ctx.virtualTap(uid, 3, k1, k2);
      expect((await ctx.lnurlCallback(tap3.pHex, tap3.cHex, "lnbc3n1fault6b", 300)).status).toBe(200);

      expect(
        (
          await ctx.fetch("/operator/cards/batch", {
            method: "POST",
            contentType: "application/json",
            body: JSON.stringify({ uids: [uid], action: "terminate" }),
          })
        ).status,
      ).toBe(200);

      const postTermResp = await ctx.lnurlCallback(tap3.pHex, tap3.cHex, "lnbc3n1fault6b-again", 300);
      expect([403, 409]).toContain(postTermResp.status);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.state).toBe("terminated");
      expect(snap.balance).toBe(700);
      expect(snap.transactions.map((t) => t.amount)).toEqual([1000, -300]);
    },
  });

  runFaultScenario({
    id: "fault-6-c",
    title: "sequential bypass: /lnurlp/cb on a terminated lnurlpay card is refused before any upstream call",
    seed: 4603,
    expectedDurableOutcome:
      "After an lnurlpay card is terminated, /lnurlp/cb must reject with 403 without calling the upstream Lightning Address.",
    // No `known` pin: default mode runs `run`, which asserts the fixed
    // behaviour (403, zero upstream calls). FAULT-FINDING-6.md records the
    // commit that fixed it.
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 0);
      await ctx.configureCardDirectly(uid, {
        K2: k2,
        payment_method: "lnurlpay",
        lnurlpay: { lightning_address: FAKE_LNURLPAY_ADDRESS, min_sendable: 1000, max_sendable: 100000 },
      });
      expect(
        (
          await ctx.fetch("/operator/cards/batch", {
            method: "POST",
            contentType: "application/json",
            body: JSON.stringify({ uids: [uid], action: "terminate" }),
          })
        ).status,
      ).toBe(200);

      const tap = ctx.virtualTap(uid, 2, k1, k2);
      const resp = await ctx.lnurlPayCallback(tap.pHex, tap.cHex, 5000);
      expect(resp.status).toBe(403);
      expect(((await resp.json()) as { error?: string }).error).toBe("Card has been terminated. Re-activate to use.");
      expect(ctx.external.getCalls("lnurlpay")).toHaveLength(0);
    },
  });
});
