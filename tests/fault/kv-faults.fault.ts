import { describe, expect } from "vitest";
import { runFaultScenario, type ScenarioContext } from "./scenarioRunner.js";
import { FaultKvController } from "./faultEnv.js";

// KV is an eventually-consistent COPY of Durable Object truth (card index,
// audit log, shift summaries). The invariant under every KV fault is: the DO
// ledger is unaffected and stays whole. KV-side effects are recorded for what
// they are.
//
//   DIV-1  requestWipe does not refresh the card index (AGENTS.md says it does)
//   DIV-2  a card first seen during a KV outage is never indexed and
//          /operator/cards/repair cannot discover it
//   FINDING-4 (stale shift summary) lives in fault-4-shift-summary-lost-update.fault.ts

const DIV_DOC = "docs/engineering-campaign/evidence/C/FAULT-MATRIX.md#div-1";
const DIV2_DOC = "docs/engineering-campaign/evidence/C/FAULT-MATRIX.md#div-2";

async function activeCard(ctx: ScenarioContext): Promise<{ uid: string; k1: string; k2: string }> {
  await ctx.operatorLogin();
  const uid = ctx.makeUid();
  const { k1, k2, status } = await ctx.provisionCard(uid);
  expect(status).toBe(200);
  expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
  return { uid, k1, k2 };
}

describe("KV boundary faults (index, audit log, shift summary, rate limits)", () => {
  runFaultScenario({
    id: "F-KV-01",
    title: "KV completely unavailable does not block DO financial ops or lifecycle transitions",
    seed: 3001,
    expectedDurableOutcome: "With UID_CONFIG KV throwing on every op, top-up (+1000), POS charge (-400), void (+400), LNURL callback (-250), and terminate all succeed with exact DO balance (750) and whole ledger; the fault is really applied.",
    async run(ctx) {
      const { uid, k1, k2 } = await activeCard(ctx);

      ctx.fault.kvCtrl.addRule({ mode: { type: "unavailable" } });

      expect((await ctx.topUp(uid, 1000, k1, k2, 2)).status).toBe(200);
      const chg = await ctx.posCharge(uid, 400, k1, k2, 3);
      expect(chg.status).toBe(200);
      const { txnId } = (await chg.json()) as { txnId: number };
      expect((await ctx.voidTxn(uid, txnId, k1, k2, 4)).status).toBe(200);

      const tap = ctx.virtualTap(uid, 5, k1, k2);
      expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1kv01", 250)).status).toBe(200);
      expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1kv01", 250)).status).toBe(409);

      const termResp = await ctx.fetch("/operator/cards/batch", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ uids: [uid], action: "terminate" }),
      });
      expect(termResp.status).toBe(200);
      expect(((await termResp.json()) as { errors: unknown[] }).errors ?? []).toHaveLength(0);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(750);
      expect(snap.state).toBe("terminated");
      expect(snap.transactions.map((t) => t.amount)).toEqual([1000, -400, 400, -250]);
      const kvLog = ctx.fault.kvCtrl.getLog();
      expect(kvLog.length).toBeGreaterThan(0);
      expect(kvLog.every((c) => c.faultApplied === "unavailable")).toBe(true);
    },
  });

  runFaultScenario({
    id: "F-KV-02",
    title: "KV write failure leaves a stale card index; /operator/cards/repair restores parity with DO",
    seed: 3002,
    expectedDurableOutcome: "Terminate succeeds in DO while the index write fails (index stays active); after KV recovers, POST /operator/cards/repair updates card_idx:<uid> to terminated. The fault is really applied.",
    async run(ctx) {
      const { uid, k1, k2 } = await activeCard(ctx);
      expect((await ctx.readDurable(uid)).indexedCard?.state).toBe("active");

      ctx.fault.kvCtrl.addRule({ key: `card_idx:${uid}`, mode: { type: "failWriteOnly" } });
      const termResp = await ctx.fetch("/operator/cards/batch", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ uids: [uid], action: "terminate" }),
      });
      expect(termResp.status).toBe(200);
      expect(ctx.fault.kvCtrl.getLog().some((c) => c.op === "put" && c.faultApplied === "failWriteOnly")).toBe(true);

      const staleSnap = await ctx.assertLedgerWhole(uid);
      expect(staleSnap.state).toBe("terminated");
      expect(staleSnap.indexedCard?.state).toBe("active");

      ctx.fault.kvCtrl.clearRules();
      ctx.fault.kvCtrl.clearLog();
      const repairResp = await ctx.fetch("/operator/cards/repair", { method: "POST" });
      expect(repairResp.status).toBe(200);
      expect(ctx.fault.kvCtrl.getLog().some((c) => c.op === "put" && c.key === `card_idx:${uid}` && c.delivered)).toBe(true);

      const repairedSnap = await ctx.readDurable(uid);
      expect(repairedSnap.state).toBe("terminated");
      expect(repairedSnap.indexedCard?.state).toBe("terminated");
    },
  });

  runFaultScenario({
    id: "F-KV-03",
    title: "requestWipe leaves the KV card index at its previous state",
    seed: 3003,
    expectedDurableOutcome:
      "AGENTS.md: replayProtection calls indexCard() on all 6 state transitions, requestWipe among them. " +
      "After a wipe request card_idx:<uid> should read wipe_requested.",
    known: {
      kind: "divergence",
      id: "DIV-1",
      docPath: DIV_DOC,
      summary:
        "requestWipe (card/lifecycle.ts:75) passes no indexMetadata, so card_idx:<uid> keeps the previous state until a " +
        "later transition or a manual repair. Non-financial: the index is not the source of truth.",
      async observedRun(ctx) {
        const { uid } = await activeCard(ctx);
        const wipeResp = await ctx.fetch("/operator/cards/batch", {
          method: "POST",
          contentType: "application/json",
          body: JSON.stringify({ uids: [uid], action: "wipe" }),
        });
        expect(wipeResp.status).toBe(200);

        const snap = await ctx.readDurable(uid);
        expect(snap.state).toBe("wipe_requested");
        expect(snap.indexedCard?.state).toBe("active");
      },
    },
    async run(ctx) {
      const { uid } = await activeCard(ctx);
      const wipeResp = await ctx.fetch("/operator/cards/batch", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ uids: [uid], action: "wipe" }),
      });
      expect(wipeResp.status).toBe(200);
      const snap = await ctx.readDurable(uid);
      expect(snap.state).toBe("wipe_requested");
      expect(snap.indexedCard?.state).toBe("wipe_requested");
    },
  });

  runFaultScenario({
    id: "F-KV-04",
    title: "a stale KV index entry never overrides DO balance or replay truth",
    seed: 3004,
    expectedDurableOutcome: "Even when KV serves a stale card_idx:<uid> (balance 99999, active), the POS charge over the real balance is refused with 402, an LNURL callback debits once and its replay gets 409, and DO balance ends at 0.",
    async run(ctx) {
      const { uid, k1, k2 } = await activeCard(ctx);
      expect((await ctx.topUp(uid, 500, k1, k2, 2)).status).toBe(200);

      ctx.fault.kvCtrl.setStaleKey(
        `card_idx:${uid}`,
        JSON.stringify({ uid, state: "active", balance: 99999, updatedAt: Date.now() }),
      );
      ctx.fault.kvCtrl.addRule({ key: `card_idx:${uid}`, mode: { type: "staleRead" } });

      // Prove the KV index reader actually observes the stale copy.
      const auditResp = await ctx.fetch("/operator/cards/data");
      expect(auditResp.status).toBe(200);
      expect(ctx.fault.kvCtrl.getLog().some((c) => c.key === `card_idx:${uid}` && c.faultApplied === "staleRead")).toBe(true);

      // Financial operations ignore the stale KV copy and enforce DO truth (balance = 500).
      const overCharge = await ctx.posCharge(uid, 600, k1, k2, 3);
      expect(overCharge.status).toBe(402);

      const tap = ctx.virtualTap(uid, 4, k1, k2);
      expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1kv04", 500)).status).toBe(200);
      expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1kv04", 500)).status).toBe(409);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(0);
    },
  });

  runFaultScenario({
    id: "F-KV-06",
    title: "KV delayed writes and dropped put responses leave the DO ledger whole and the KV write landed",
    seed: 3006,
    expectedDurableOutcome: "Delayed KV writes and dropped KV put responses never break DO financial commits: DO balance 1500, ledger whole, both faults really applied, card index still written.",
    async run(ctx) {
      const { uid, k1, k2 } = await activeCard(ctx);

      ctx.fault.kvCtrl.addRule({ mode: { type: "delayedWrite", ms: 40 }, times: 3 });
      expect((await ctx.topUp(uid, 1000, k1, k2, 2)).status).toBe(200);
      expect(ctx.fault.kvCtrl.getLog().some((c) => c.faultApplied === "delayedWrite")).toBe(true);

      ctx.fault.kvCtrl.clearRules();
      ctx.fault.kvCtrl.addRule({ op: "put", times: 1, mode: { type: "dropResponse" } });
      expect((await ctx.topUp(uid, 500, k1, k2, 3)).status).toBe(200);
      const dropped = ctx.fault.kvCtrl.getLog().filter((c) => c.faultApplied === "dropResponse");
      expect(dropped).toHaveLength(1);
      expect(dropped[0]!.delivered).toBe(true);
      // Even though the put response was dropped, the write actually landed in KV.
      expect(await ctx.fault.realEnv.UID_CONFIG.get(dropped[0]!.key!)).not.toBeNull();

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(1500);
      expect(snap.transactions).toHaveLength(2);
      expect(snap.indexedCard?.state).toBe("active");
    },
  });

  runFaultScenario({
    id: "F-KV-07",
    title: "RATE_LIMITS KV unavailable: request refused before any DO access (fail closed)",
    seed: 3007,
    expectedDurableOutcome: "When the optional RATE_LIMITS KV binding is present and throws, the request is refused with 500 in index.ts before the router runs: no DO call for the card, balance 0, no transaction. Only RATE_LIMITS is faulted.",
    async run(ctx) {
      const { uid, k1, k2 } = await activeCard(ctx);

      const rateCtrl = new FaultKvController();
      ctx.fault.env.RATE_LIMITS = rateCtrl.wrapKv(ctx.fault.realEnv.UID_CONFIG);
      rateCtrl.addRule({ mode: { type: "unavailable" } });

      ctx.fault.doCtrl.clearLog();
      ctx.fault.kvCtrl.clearLog();
      const resp = await ctx.topUp(uid, 1000, k1, k2, 2);
      expect(resp.status).toBe(500);

      expect(rateCtrl.getLog().some((c) => c.faultApplied === "unavailable")).toBe(true);
      expect(ctx.fault.doCtrl.getLog()).toHaveLength(0);
      expect(ctx.fault.kvCtrl.getLog()).toHaveLength(0);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(0);
      expect(snap.transactions).toHaveLength(0);
    },
  });

  runFaultScenario({
    id: "F-KV-08",
    title: "a card first provisioned while KV is unavailable is durable in DO but never enters the card index",
    seed: 3008,
    expectedDurableOutcome:
      "The card registry should be reconstructible from the source of truth after KV recovers: a card provisioned and " +
      "activated during a KV outage should be listed by /operator/cards after POST /operator/cards/repair.",
    known: {
      kind: "divergence",
      id: "DIV-2",
      docPath: DIV2_DOC,
      summary:
        "Every indexCard() during the outage is swallowed, and repairCardIndex only walks existing card_idx keys, so the " +
        "card never appears in /operator/cards until a later state transition. Non-financial: card and balance are intact in DO.",
      async observedRun(ctx) {
        const { uid, k1, k2 } = await provisionDuringOutage(ctx);

        const before = await ctx.assertLedgerWhole(uid);
        expect(before.state).toBe("active");
        expect(before.balance).toBe(1000);
        expect(before.indexedCard).toBeNull();

        const repairResp = await ctx.fetch("/operator/cards/repair", { method: "POST" });
        expect(repairResp.status).toBe(200);

        const after = await ctx.assertLedgerWhole(uid);
        expect(after.state).toBe("active");
        expect(after.balance).toBe(1000);
        expect(after.indexedCard).toBeNull();

        // The card itself keeps working.
        expect((await ctx.posCharge(uid, 300, k1, k2, 3)).status).toBe(200);
      },
    },
    async run(ctx) {
      const { uid } = await provisionDuringOutage(ctx);
      const repairResp = await ctx.fetch("/operator/cards/repair", { method: "POST" });
      expect(repairResp.status).toBe(200);
      const after = await ctx.assertLedgerWhole(uid);
      expect(after.state).toBe("active");
      expect(after.balance).toBe(1000);
      expect(after.indexedCard?.state).toBe("active");
    },
  });
});

async function provisionDuringOutage(ctx: ScenarioContext): Promise<{ uid: string; k1: string; k2: string }> {
  await ctx.operatorLogin();
  const uid = ctx.makeUid();

  ctx.fault.kvCtrl.addRule({ mode: { type: "unavailable" } });
  const provResp = await ctx.fetch(
    "/api/v1/pull-payments/fUDXsnySxvb5LYZ1bSLiWzLjVuT/boltcards?onExisting=UpdateVersion",
    { method: "POST", contentType: "application/json", body: JSON.stringify({ UID: uid }) },
  );
  expect(provResp.status).toBe(200);
  const { k1, k2 } = (await provResp.json()) as { k1: string; k2: string };

  const tap1 = ctx.virtualTap(uid, 1, k1, k2);
  expect((await ctx.fetch(`/?p=${tap1.pHex}&c=${tap1.cHex}`)).status).toBe(200);
  expect((await ctx.topUp(uid, 1000, k1, k2, 2)).status).toBe(200);
  expect(ctx.fault.kvCtrl.getLog().some((c) => c.op === "put" && c.faultApplied === "unavailable")).toBe(true);

  ctx.fault.kvCtrl.clearRules();
  return { uid, k1, k2 };
}
