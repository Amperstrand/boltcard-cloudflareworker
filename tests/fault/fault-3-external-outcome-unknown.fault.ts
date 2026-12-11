import { describe, expect } from "vitest";
import { runFaultScenario, type ScenarioContext } from "./scenarioRunner.js";
import { FAKE_HOSTS, type ExternalBehaviour } from "./fakeExternalService.js";

// FINDING-3 — docs/engineering-campaign/evidence/C/FAULT-FINDING-3.md
//
// For a CLN REST card the external payment and the local tap record are two
// writes with nothing joining them. handleLnurlpPayment marks the tap
// `completed` only on HTTP 200/201 and `failed` on everything else
// (handlers/lnurlHandler.ts:128-132). That collapses four different external
// outcomes into one durable status:
//
//   not transmitted (network error)          -> failed
//   rejected by the node                     -> failed
//   settled, response lost / body unreadable -> failed   <- externally PAID
//   accepted, still pending at the node      -> failed   <- outcome UNKNOWN
//
// The wallet receives 500 for the lost response and 500 for "never sent", so
// it cannot tell them apart either; a retry of the same callback gets 409
// (first-callback-wins), so the user is told "failed" about a payment that
// went through. No funds are lost or paid twice; the record is wrong.

const DOC = "docs/engineering-campaign/evidence/C/FAULT-FINDING-3.md";

interface ClnCard {
  uid: string;
  k1: string;
  k2: string;
}

async function clnCard(ctx: ScenarioContext, behaviour: ExternalBehaviour): Promise<ClnCard> {
  await ctx.operatorLogin();
  const uid = ctx.makeUid();
  const { k1, k2, status } = await ctx.provisionCard(uid);
  expect(status).toBe(200);
  expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
  await ctx.configureCardDirectly(uid, {
    K2: k2,
    payment_method: "clnrest",
    clnrest: { host: FAKE_HOSTS.clnrest, rune: "fault-rune" },
  });
  ctx.external.setBehaviour("clnrest", behaviour);
  return { uid, k1, k2 };
}

describe("fault-3: external settlement with unknown or successful outcome is recorded as failed", () => {
  runFaultScenario({
    id: "fault-3-a",
    title: "node paid the invoice but the response was lost: tap recorded failed, reply identical to 'never sent'",
    seed: 4301,
    expectedDurableOutcome:
      "A payment that settled at the node must not be durably recorded with the same terminal status as a payment that " +
      "was never transmitted. External settlements: exactly 1.",
    known: {
      kind: "finding",
      id: "FINDING-3",
      docPath: DOC,
      summary:
        "CLN REST settles, the response is lost: tap is recorded failed and the wallet gets the same 500 'Payment request " +
        "failed' it gets when the request was never transmitted; retry gets 409.",
      async observedRun(ctx) {
        const lost = await clnCard(ctx, { type: "accepted_then_response_lost" });
        const lostTap = ctx.virtualTap(lost.uid, 2, lost.k1, lost.k2);
        const lostResp = await ctx.lnurlCallback(lostTap.pHex, lostTap.cHex, "lnbc10n1fault3a", 1000);
        expect(lostResp.status).toBe(500);
        const lostBody = (await lostResp.json()) as { status: string; reason: string };
        expect(lostBody).toEqual({ status: "ERROR", reason: "Payment request failed" });
        expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(1);
        expect((await ctx.assertLedgerWhole(lost.uid)).taps.find((t) => t.counter === 2)?.status).toBe("failed");

        // Twin: the request never left the Worker.
        const unsent = await clnCard(ctx, { type: "network_error" });
        const unsentTap = ctx.virtualTap(unsent.uid, 2, unsent.k1, unsent.k2);
        const unsentResp = await ctx.lnurlCallback(unsentTap.pHex, unsentTap.cHex, "lnbc10n1fault3a2", 1000);
        expect(unsentResp.status).toBe(lostResp.status);
        expect(await unsentResp.json()).toEqual(lostBody);
        const clnCalls = ctx.external.getCalls("clnrest");
        expect(clnCalls).toHaveLength(2);
        expect(clnCalls[0]!.settledExternally).toBe(true);
        expect(clnCalls[1]!.transmitted).toBe(false);
        expect(clnCalls[1]!.settledExternally).toBe(false);
        expect((await ctx.assertLedgerWhole(unsent.uid)).taps.find((t) => t.counter === 2)?.status).toBe("failed");

        // The user is told "already claimed" when the wallet retries a payment that went through.
        expect((await ctx.lnurlCallback(lostTap.pHex, lostTap.cHex, "lnbc10n1fault3a", 1000)).status).toBe(409);
        expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(1);
      },
    },
    async run(ctx) {
      const card = await clnCard(ctx, { type: "accepted_then_response_lost" });
      const tap = ctx.virtualTap(card.uid, 2, card.k1, card.k2);
      await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1fault3a", 1000);
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(1);
      const snap = await ctx.assertLedgerWhole(card.uid);
      expect(snap.taps.find((t) => t.counter === 2)?.status).not.toBe("failed");
    },
  });

  runFaultScenario({
    id: "fault-3-b",
    title: "node paid the invoice but returned an unreadable body: tap recorded failed",
    seed: 4302,
    expectedDurableOutcome:
      "A payment that settled at the node (HTTP 201) must not be durably recorded as failed, whatever the body looked like. " +
      "External settlements: exactly 1.",
    known: {
      kind: "finding",
      id: "FINDING-3",
      docPath: DOC,
      summary:
        "CLN REST answers 201 after settling but with a body that is not JSON: response.json() throws, tap is recorded failed.",
      async observedRun(ctx) {
        const card = await clnCard(ctx, { type: "malformed_body", settledExternally: true });
        const tap = ctx.virtualTap(card.uid, 2, card.k1, card.k2);
        const resp = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1fault3b", 1000);
        expect(resp.status).toBe(500);
        expect(await resp.json()).toEqual({ status: "ERROR", reason: "Payment request failed" });
        expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(1);
        expect((await ctx.assertLedgerWhole(card.uid)).taps.find((t) => t.counter === 2)?.status).toBe("failed");
      },
    },
    async run(ctx) {
      const card = await clnCard(ctx, { type: "malformed_body", settledExternally: true });
      const tap = ctx.virtualTap(card.uid, 2, card.k1, card.k2);
      await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1fault3b", 1000);
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(1);
      const snap = await ctx.assertLedgerWhole(card.uid);
      expect(snap.taps.find((t) => t.counter === 2)?.status).not.toBe("failed");
    },
  });

  runFaultScenario({
    id: "fault-3-c",
    title: "node accepted the payment but it is still pending: outcome unknown is recorded as a terminal failed",
    seed: 4303,
    expectedDurableOutcome:
      "An accepted-but-pending payment has an unknown outcome; it must not be durably recorded with the terminal status " +
      "`failed` that is also used for payments that were rejected or never sent.",
    known: {
      kind: "finding",
      id: "FINDING-3",
      docPath: DOC,
      summary:
        "CLN REST answers 201 status=pending: the wallet gets 202 'Payment not completed' and the tap is recorded failed.",
      async observedRun(ctx) {
        const card = await clnCard(ctx, { type: "pending_status" });
        const tap = ctx.virtualTap(card.uid, 2, card.k1, card.k2);
        const resp = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1fault3c", 1000);
        expect(resp.status).toBe(202);
        expect(await resp.json()).toEqual({ status: "ERROR", reason: "Payment not completed" });
        expect((await ctx.assertLedgerWhole(card.uid)).taps.find((t) => t.counter === 2)?.status).toBe("failed");
        expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1fault3c", 1000)).status).toBe(409);
      },
    },
    async run(ctx) {
      const card = await clnCard(ctx, { type: "pending_status" });
      const tap = ctx.virtualTap(card.uid, 2, card.k1, card.k2);
      await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1fault3c", 1000);
      const snap = await ctx.assertLedgerWhole(card.uid);
      expect(snap.taps.find((t) => t.counter === 2)?.status).not.toBe("failed");
    },
  });
});
