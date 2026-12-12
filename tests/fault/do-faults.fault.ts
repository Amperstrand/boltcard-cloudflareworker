import { describe, expect } from "vitest";
import { runFaultScenario } from "./scenarioRunner.js";

describe("Durable Object boundary faults", () => {
  runFaultScenario({
    id: "F-DO-01",
    title: "DO unavailable during top-up then recovery",
    seed: 2001,
    expectedDurableOutcome: "Top-up fails with 5xx while DO is unavailable (balance 0, 0 txns); retry after recovery credits exactly +1000 with 1 txn and whole ledger.",
    async run(ctx) {
      await ctx.operatorLogin();
      const uid = ctx.makeUid();
      const { k1, k2 } = await ctx.provisionCard(uid);
      expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);

      ctx.fault.doCtrl.addRule({ uid, mode: { type: "unavailable" } });
      const failedResp = await ctx.topUp(uid, 1000, k1, k2, 2);
      expect(failedResp.status).toBeGreaterThanOrEqual(500);

      const midSnap = await ctx.assertLedgerWhole(uid);
      expect(midSnap.balance).toBe(0);
      expect(midSnap.transactions).toHaveLength(0);

      ctx.fault.doCtrl.clearRules();
      const okResp = await ctx.topUp(uid, 1000, k1, k2, 2);
      expect(okResp.status).toBe(200);

      const finalSnap = await ctx.assertLedgerWhole(uid);
      expect(finalSnap.balance).toBe(1000);
      expect(finalSnap.transactions).toHaveLength(1);
      expect(finalSnap.transactions[0]!.amount).toBe(1000);
    },
  });

  runFaultScenario({
    id: "F-DO-02",
    title: "DO unavailable during POS charge then recovery",
    seed: 2002,
    expectedDurableOutcome: "POS charge fails with 5xx while DO is unavailable (balance stays 2000, 1 txn); retry after recovery debits -500 (balance 1500, 2 txns, ledger whole).",
    async run(ctx) {
      await ctx.operatorLogin();
      const uid = ctx.makeUid();
      const { k1, k2 } = await ctx.provisionCard(uid);
      expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
      expect((await ctx.topUp(uid, 2000, k1, k2, 2)).status).toBe(200);

      ctx.fault.doCtrl.addRule({ uid, path: "/debit", mode: { type: "unavailable" } });
      const failedResp = await ctx.posCharge(uid, 500, k1, k2, 3);
      expect(failedResp.status).toBeGreaterThanOrEqual(500);

      const midSnap = await ctx.assertLedgerWhole(uid);
      expect(midSnap.balance).toBe(2000);
      expect(midSnap.transactions).toHaveLength(1);

      ctx.fault.doCtrl.clearRules();
      const okResp = await ctx.posCharge(uid, 500, k1, k2, 4);
      expect(okResp.status).toBe(200);

      const finalSnap = await ctx.assertLedgerWhole(uid);
      expect(finalSnap.balance).toBe(1500);
      expect(finalSnap.transactions).toHaveLength(2);
    },
  });

  runFaultScenario({
    id: "F-DO-03",
    title: "DO unavailable during refund then recovery",
    seed: 2003,
    expectedDurableOutcome: "Refund fails with 5xx while DO is unavailable (balance unchanged, no extra txn); retry after recovery commits cleanly with whole ledger.",
    async run(ctx) {
      await ctx.operatorLogin();
      const uid = ctx.makeUid();
      const { k1, k2 } = await ctx.provisionCard(uid);
      expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
      expect((await ctx.topUp(uid, 1000, k1, k2, 2)).status).toBe(200);

      ctx.fault.doCtrl.addRule({ uid, path: "/credit", mode: { type: "unavailable" } });
      const failedResp = await ctx.refund(uid, 250, k1, k2, 3);
      expect(failedResp.status).toBeGreaterThanOrEqual(500);

      const midSnap = await ctx.assertLedgerWhole(uid);
      expect(midSnap.balance).toBe(1000);
      expect(midSnap.transactions).toHaveLength(1);

      ctx.fault.doCtrl.clearRules();
      const okResp = await ctx.refund(uid, 250, k1, k2, 4);
      expect(okResp.status).toBe(200);

      const finalSnap = await ctx.assertLedgerWhole(uid);
      expect(finalSnap.balance).toBe(1250);
      expect(finalSnap.transactions).toHaveLength(2);
    },
  });

  runFaultScenario({
    id: "F-DO-04",
    title: "DO unavailable during void then recovery",
    seed: 2004,
    expectedDurableOutcome: "Void fails with 5xx while DO is unavailable (original charge NOT marked voided_at, balance unchanged); retry after recovery voids cleanly and restores balance.",
    async run(ctx) {
      await ctx.operatorLogin();
      const uid = ctx.makeUid();
      const { k1, k2 } = await ctx.provisionCard(uid);
      expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
      expect((await ctx.topUp(uid, 1000, k1, k2, 2)).status).toBe(200);
      const chargeResp = await ctx.posCharge(uid, 400, k1, k2, 3);
      expect(chargeResp.status).toBe(200);
      const chargeBody = (await chargeResp.json()) as { txnId: number };

      ctx.fault.doCtrl.addRule({ uid, path: "/void", mode: { type: "unavailable" } });
      const failedVoid = await ctx.voidTxn(uid, chargeBody.txnId, k1, k2, 4);
      expect(failedVoid.status).toBeGreaterThanOrEqual(500);

      const midSnap = await ctx.assertLedgerWhole(uid);
      expect(midSnap.balance).toBe(600);
      const origMid = midSnap.transactions.find((t) => t.id === chargeBody.txnId);
      expect(origMid?.voided_at ?? null).toBeNull();

      ctx.fault.doCtrl.clearRules();
      const okVoid = await ctx.voidTxn(uid, chargeBody.txnId, k1, k2, 5);
      expect(okVoid.status).toBe(200);

      const finalSnap = await ctx.assertLedgerWhole(uid);
      expect(finalSnap.balance).toBe(1000);
      const origFinal = finalSnap.transactions.find((t) => t.id === chargeBody.txnId);
      expect(origFinal?.voided_at).toBeTruthy();
    },
  });

  runFaultScenario({
    id: "F-DO-05a",
    title: "DO unavailable at tap claim during LNURL callback then recovery",
    seed: 2005,
    expectedDurableOutcome: "Callback fails with 500 when /record-tap is unavailable (tap not claimed, balance untouched); retry after recovery succeeds and debits exactly once.",
    async run(ctx) {
      await ctx.operatorLogin();
      const uid = ctx.makeUid();
      const { k1, k2 } = await ctx.provisionCard(uid);
      expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
      expect((await ctx.topUp(uid, 1000, k1, k2, 2)).status).toBe(200);

      const tap = ctx.virtualTap(uid, 3, k1, k2);
      ctx.fault.doCtrl.addRule({ uid, path: "/record-tap", mode: { type: "unavailable" } });
      const failedCb = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1do05a", 300);
      expect(failedCb.status).toBe(500);

      const midSnap = await ctx.assertLedgerWhole(uid);
      expect(midSnap.balance).toBe(1000);
      expect(midSnap.taps.find((t) => t.counter === 3)).toBeUndefined();

      ctx.fault.doCtrl.clearRules();
      const okCb = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1do05a", 300);
      expect(okCb.status).toBe(200);

      const finalSnap = await ctx.assertLedgerWhole(uid);
      expect(finalSnap.balance).toBe(700);
      expect(finalSnap.taps.find((t) => t.counter === 3)?.status).toBe("completed");
    },
  });

  runFaultScenario({
    id: "F-DO-05b",
    title: "DO unavailable at /debit during LNURL callback after tap claim committed",
    seed: 2006,
    expectedDurableOutcome: "Callback fails with 500; balance untouched (1000, 1 txn); tap marked failed and stays claimed per first-callback-wins (replay returns 409); fresh tap settles cleanly.",
    async run(ctx) {
      await ctx.operatorLogin();
      const uid = ctx.makeUid();
      const { k1, k2 } = await ctx.provisionCard(uid);
      expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
      expect((await ctx.topUp(uid, 1000, k1, k2, 2)).status).toBe(200);

      const tap = ctx.virtualTap(uid, 3, k1, k2);
      ctx.fault.doCtrl.addRule({ uid, path: "/debit", mode: { type: "unavailable" } });
      const failedCb = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1do05b", 300);
      expect(failedCb.status).toBe(500);

      const midSnap = await ctx.assertLedgerWhole(uid);
      expect(midSnap.balance).toBe(1000);
      expect(midSnap.transactions).toHaveLength(1);
      expect(midSnap.taps.find((t) => t.counter === 3)?.status).toBe("failed");

      ctx.fault.doCtrl.clearRules();
      const replayCb = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1do05b", 300);
      expect(replayCb.status).toBe(409);

      const freshTap = ctx.virtualTap(uid, 4, k1, k2);
      const okCb = await ctx.lnurlCallback(freshTap.pHex, freshTap.cHex, "lnbc10n1do05b2", 300);
      expect(okCb.status).toBe(200);

      const finalSnap = await ctx.assertLedgerWhole(uid);
      expect(finalSnap.balance).toBe(700);
      expect(finalSnap.transactions).toHaveLength(2);
    },
  });

  runFaultScenario({
    id: "F-DO-06",
    title: "DO unavailable during lifecycle terminate then recovery",
    seed: 2007,
    expectedDurableOutcome: "Terminate fails while DO is unavailable (card remains active, balance intact); retry after recovery terminates card cleanly while preserving balance.",
    async run(ctx) {
      await ctx.operatorLogin();
      const uid = ctx.makeUid();
      const { k1, k2 } = await ctx.provisionCard(uid);
      expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
      expect((await ctx.topUp(uid, 750, k1, k2, 2)).status).toBe(200);

      ctx.fault.doCtrl.addRule({ uid, path: "/terminate", mode: { type: "unavailable" } });
      const batchResp = await ctx.fetch("/operator/cards/batch", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ uids: [uid], action: "terminate" }),
      });
      expect(batchResp.status).toBe(200);
      const batchJson = (await batchResp.json()) as { errors?: Array<{ uid: string; error: string }> };
      expect(batchJson.errors).toHaveLength(1);

      const midSnap = await ctx.assertLedgerWhole(uid);
      expect(midSnap.state).toBe("active");
      expect(midSnap.balance).toBe(750);

      ctx.fault.doCtrl.clearRules();
      const okResp = await ctx.fetch("/operator/cards/batch", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ uids: [uid], action: "terminate" }),
      });
      expect(okResp.status).toBe(200);

      const finalSnap = await ctx.assertLedgerWhole(uid);
      expect(finalSnap.state).toBe("terminated");
      expect(finalSnap.balance).toBe(750);
    },
  });

  runFaultScenario({
    id: "F-DO-07",
    title: "DO slow across financial sequence preserves exact ledger integrity",
    seed: 2008,
    expectedDurableOutcome: "Slow DO (80ms delay on writes) still commits top-up (+1000), POS charge (-300), void (+300), and LNURL callback (-200) cleanly to final balance 800 with whole ledger.",
    async run(ctx) {
      await ctx.operatorLogin();
      const uid = ctx.makeUid();
      const { k1, k2 } = await ctx.provisionCard(uid);
      expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);

      ctx.fault.doCtrl.addRule({ uid, mode: { type: "delayedWrite", ms: 40 } });
      expect((await ctx.topUp(uid, 1000, k1, k2, 2)).status).toBe(200);
      const chargeResp = await ctx.posCharge(uid, 300, k1, k2, 3);
      expect(chargeResp.status).toBe(200);
      const { txnId } = (await chargeResp.json()) as { txnId: number };
      expect((await ctx.voidTxn(uid, txnId, k1, k2, 4)).status).toBe(200);

      const tap = ctx.virtualTap(uid, 5, k1, k2);
      expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1slow", 200)).status).toBe(200);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(800);
      expect(snap.transactions).toHaveLength(4);
    },
  });

  runFaultScenario({
    id: "F-DO-08",
    title: "DO commits and its response is lost on credit, debit, and void: each mutation is atomic and the ledger whole",
    seed: 2009,
    expectedDurableOutcome: "Caller sees 500 when the DO response is lost after commit, and every committed mutation is atomic (balance always equals the sum of transaction rows, no half-applied write). The 500 is indistinguishable from 'not applied' — the retry consequence is FINDING-2 (fault-2-ambiguous-retry.fault.ts), not asserted here.",
    async run(ctx) {
      await ctx.operatorLogin();
      const uid = ctx.makeUid();
      const { k1, k2 } = await ctx.provisionCard(uid);
      expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);

      ctx.fault.doCtrl.addRule({ uid, path: "/credit", times: 1, mode: { type: "dropResponse" } });
      const topResp = await ctx.topUp(uid, 1000, k1, k2, 2);
      expect(topResp.status).toBe(500);
      const snap1 = await ctx.assertLedgerWhole(uid);
      expect(snap1.balance).toBe(1000);
      expect(snap1.transactions).toHaveLength(1);

      ctx.fault.doCtrl.addRule({ uid, path: "/debit", times: 1, mode: { type: "dropResponse" } });
      const chgResp = await ctx.posCharge(uid, 400, k1, k2, 3);
      expect(chgResp.status).toBe(500);
      const snap2 = await ctx.assertLedgerWhole(uid);
      expect(snap2.balance).toBe(600);
      expect(snap2.transactions).toHaveLength(2);

      const debitTxnId = snap2.transactions[1]!.id;
      ctx.fault.doCtrl.addRule({ uid, path: "/void", times: 1, mode: { type: "dropResponse" } });
      const voidResp = await ctx.voidTxn(uid, debitTxnId, k1, k2, 4);
      expect(voidResp.status).toBe(500);
      const snap3 = await ctx.assertLedgerWhole(uid);
      expect(snap3.balance).toBe(1000);
      expect(snap3.transactions).toHaveLength(3);
      expect(snap3.transactions.find((t) => t.id === debitTxnId)?.voided_at).toBeTruthy();
    },
  });

  runFaultScenario({
    id: "F-DO-09",
    title: "DO failWriteOnly rejects mutations while reads still serve cleanly",
    seed: 2010,
    expectedDurableOutcome: "Under failWriteOnly, /card/info reads succeed while top-up and POS charge fail cleanly with 5xx and zero durable balance/transaction changes.",
    async run(ctx) {
      await ctx.operatorLogin();
      const uid = ctx.makeUid();
      const { k1, k2 } = await ctx.provisionCard(uid);
      expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
      expect((await ctx.topUp(uid, 500, k1, k2, 2)).status).toBe(200);

      ctx.fault.doCtrl.addRule({ uid, mode: { type: "failWriteOnly" } });

      const tapInfo = ctx.virtualTap(uid, 3, k1, k2);
      const infoResp = await ctx.fetch(`/card/info?p=${tapInfo.pHex}&c=${tapInfo.cHex}`);
      expect(infoResp.status).toBe(200);
      const infoBody = (await infoResp.json()) as { balance: number };
      expect(infoBody.balance).toBe(500);

      const failTop = await ctx.topUp(uid, 200, k1, k2, 4);
      expect(failTop.status).toBeGreaterThanOrEqual(500);

      const failChg = await ctx.posCharge(uid, 100, k1, k2, 5);
      expect(failChg.status).toBeGreaterThanOrEqual(500);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(500);
      expect(snap.transactions).toHaveLength(1);
    },
  });

  runFaultScenario({
    id: "F-DO-10",
    title: "DO write failure on /update-tap-status after fakewallet debit committed",
    seed: 2011,
    expectedDurableOutcome: "Debit commits (-300, balance 700, ledger whole), HTTP 200 returned, and replay of same tap is still blocked (409) because bolt11 claim committed before debit.",
    async run(ctx) {
      await ctx.operatorLogin();
      const uid = ctx.makeUid();
      const { k1, k2 } = await ctx.provisionCard(uid);
      expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
      expect((await ctx.topUp(uid, 1000, k1, k2, 2)).status).toBe(200);

      ctx.fault.doCtrl.addRule({ uid, path: "/update-tap-status", mode: { type: "failWriteOnly" } });
      const tap = ctx.virtualTap(uid, 3, k1, k2);
      const cbResp = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1updstat", 300);
      expect(cbResp.status).toBe(200);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(700);
      expect(snap.transactions).toHaveLength(2);
      const tapRow = snap.taps.find((t) => t.counter === 3);
      expect(tapRow?.bolt11).toBe("lnbc10n1updstat");
      expect(tapRow?.status).toBe("pending");

      ctx.fault.doCtrl.clearRules();
      const replayResp = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1updstat", 300);
      expect(replayResp.status).toBe(409);

      const afterReplay = await ctx.assertLedgerWhole(uid);
      expect(afterReplay.balance).toBe(700);
    },
  });

  runFaultScenario({
    id: "F-DO-13",
    title: "DO staleRead on /balance during fullRefund does not corrupt ledger wholeness",
    seed: 2014,
    expectedDurableOutcome: "Even if /balance returns a stale pre-charge snapshot, DO /credit still commits atomically so balance equals sum(transactions) and ledger remains whole.",
    async run(ctx) {
      await ctx.operatorLogin();
      const uid = ctx.makeUid();
      const { k1, k2 } = await ctx.provisionCard(uid);
      expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
      expect((await ctx.topUp(uid, 1000, k1, k2, 2)).status).toBe(200);

      await ctx.fault.doCtrl.captureSnapshot(ctx.fault.realEnv.CARD_REPLAY, uid, "/balance");
      expect((await ctx.posCharge(uid, 600, k1, k2, 3)).status).toBe(200);

      ctx.fault.doCtrl.addRule({ uid, path: "/balance", mode: { type: "staleRead" } });
      const refResp = await ctx.refund(uid, null, k1, k2, 4, true);
      expect(refResp.status).toBe(200);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(1400);
      expect(snap.transactions).toHaveLength(3);
    },
  });
});
