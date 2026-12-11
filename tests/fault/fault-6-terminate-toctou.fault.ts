import { describe, expect } from "vitest";
import { runFaultScenario, type ScenarioContext } from "./scenarioRunner.js";
import { createDeferred } from "./faultEnv.js";
import { FAKE_LNURLPAY_ADDRESS } from "./fakeExternalService.js";

// FINDING-6 — docs/engineering-campaign/evidence/C/FAULT-FINDING-6.md
//
// Termination is NOT enforced inside the Durable Object financial/tap handlers
// (balanceHandlers.ts, tapHandlers.ts) AND is omitted entirely on the LNURL
// callback endpoints (handlers/lnurlHandler.ts:66, handlers/lnurlPayHandler.ts:69
// call resolveCardIdentity without requireState:true and never check
// isCardTerminated).
//
// Three direct consequences:
//   fault-6-a  TOCTOU: an in-flight POS charge paused between /card-state and
//              /debit still commits and debits a terminated card.
//   fault-6-b  Sequential bypass + replay reset: after terminate commits
//              (which also wipes `taps` and `replay_state`), calling
//              /boltcards/api/v1/lnurl/cb directly — even with a tap already
//              spent BEFORE termination — returns 200 and drains the card.
//   fault-6-c  Sequential bypass: /lnurlp/cb on a terminated lnurlpay card
//              returns 200 and issues an invoice.

const DOC = "docs/engineering-campaign/evidence/C/FAULT-FINDING-6.md";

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

describe("fault-6: terminated cards can still be debited (DO TOCTOU and LNURL callback bypass)", () => {
  runFaultScenario({
    id: "fault-6-a",
    title: "TOCTOU: POS charge passes /card-state, card is terminated before /debit runs: charge still debits terminated card",
    seed: 4601,
    expectedDurableOutcome:
      "Once /terminate has committed (state='terminated'), an in-flight POS charge whose /debit arrives afterward must be " +
      "refused (403/409) inside DO and leave the terminated card's balance unchanged at 1000.",
    known: {
      kind: "finding",
      id: "FINDING-6",
      docPath: DOC,
      summary:
        "handleDebit() in balanceHandlers.ts does not check card_state.state: a POS charge paused after /card-state succeeds " +
        "with 200 and debits 400 from a card that is already terminated.",
      async observedRun(ctx) {
        const { uid, k1, k2 } = await fundedCard(ctx, 1000);

        const arrived = createDeferred<void>();
        const release = createDeferred<void>();
        ctx.fault.doCtrl.addRule({ uid, path: "/debit", times: 1, mode: { type: "pause", arrived, release } });

        const chargeP = ctx.posCharge(uid, 400, k1, k2, 3);
        await arrived.promise;

        const termResp = await ctx.fetch("/operator/cards/batch", {
          method: "POST",
          contentType: "application/json",
          body: JSON.stringify({ uids: [uid], action: "terminate" }),
        });
        expect(termResp.status).toBe(200);
        expect((await ctx.readDurable(uid)).state).toBe("terminated");

        release.resolve();
        const chargeResp = await chargeP;
        expect(chargeResp.status).toBe(200);

        const snap = await ctx.assertLedgerWhole(uid);
        expect(snap.state).toBe("terminated");
        expect(snap.balance).toBe(600);
        expect(snap.transactions.map((t) => t.amount)).toEqual([1000, -400]);
      },
    },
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

      release.resolve();
      const chargeResp = await chargeP;
      expect([403, 409]).toContain(chargeResp.status);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.state).toBe("terminated");
      expect(snap.balance).toBe(1000);
      expect(snap.transactions.map((t) => t.amount)).toEqual([1000]);
    },
  });

  runFaultScenario({
    id: "fault-6-b",
    title: "sequential bypass: after terminate (which wipes taps/replay_state), LNURL callback drains terminated card even using an already-spent tap",
    seed: 4602,
    expectedDurableOutcome:
      "After a card is terminated, /boltcards/api/v1/lnurl/cb must reject with 403 and leave balance unchanged (700) " +
      "with no new debits or tap rows — especially when re-presenting a tap already spent before termination.",
    known: {
      kind: "finding",
      id: "FINDING-6",
      docPath: DOC,
      summary:
        "handleLnurlpPayment calls resolveCardIdentity without requireState and never checks isCardTerminated; combined with " +
        "handleTerminate wiping taps/replay_state, even a previously spent tap succeeds with 200 and debits the terminated card again.",
      async observedRun(ctx) {
        const { uid, k1, k2 } = await fundedCard(ctx, 1000);
        const tap3 = ctx.virtualTap(uid, 3, k1, k2);

        // Spend tap 3 while active: 1000 -> 700. Replay immediately gets 409.
        expect((await ctx.lnurlCallback(tap3.pHex, tap3.cHex, "lnbc3n1fault6b", 300)).status).toBe(200);
        expect((await ctx.lnurlCallback(tap3.pHex, tap3.cHex, "lnbc3n1fault6b", 300)).status).toBe(409);

        // Terminate the card (also clears taps + replay_state in handleTerminate).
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

        // Re-present the ALREADY-SPENT tap 3 directly to the callback: drains another 300!
        const postTermResp = await ctx.lnurlCallback(tap3.pHex, tap3.cHex, "lnbc3n1fault6b-again", 300);
        expect(postTermResp.status).toBe(200);

        const snap = await ctx.assertLedgerWhole(uid);
        expect(snap.state).toBe("terminated");
        expect(snap.balance).toBe(400);
        expect(snap.transactions.map((t) => t.amount)).toEqual([1000, -300, -300]);
      },
    },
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
    title: "sequential bypass: /lnurlp/cb ignores terminated card state and resolves a fresh invoice",
    seed: 4603,
    expectedDurableOutcome:
      "After an lnurlpay card is terminated, /lnurlp/cb must reject with 403 without calling the upstream Lightning Address.",
    known: {
      kind: "finding",
      id: "FINDING-6",
      docPath: DOC,
      summary:
        "handleLnurlPayCallback calls resolveCardIdentity without requireState and never checks isCardTerminated: " +
        "/lnurlp/cb returns 200 and contacts the Lightning Address even after the card is terminated.",
      async observedRun(ctx) {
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
        expect(resp.status).toBe(200);
        expect(ctx.external.getCalls("lnurlpay")).toHaveLength(2);
      },
    },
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
      expect(ctx.external.getCalls("lnurlpay")).toHaveLength(0);
    },
  });
});
