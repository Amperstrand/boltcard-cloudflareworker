import { describe, expect } from "vitest";
import { runFaultScenario, type ScenarioContext } from "./scenarioRunner.js";
import { FAKE_HOSTS, type ExternalBehaviour } from "./fakeExternalService.js";

// FINDING-3 — docs/engineering-campaign/evidence/C/FAULT-FINDING-3.md
//
// For a CLN REST card the external payment and the local tap record are two
// writes with nothing joining them. handleLnurlpPayment used to mark the tap
// `completed` only on HTTP 200/201 and `failed` on everything else, collapsing
// four different external outcomes into one durable status:
//
//   not transmitted (failed before hand-off)   -> failed   (transmitted NULL)
//   rejected by the node (non-201)             -> failed   (transmitted 1)
//   sent, no answer / answer unreadable        -> unknown  (transmitted 1)   <- was: failed
//   accepted, still pending at the node        -> unknown  (transmitted 1)   <- was: failed
//
// FIXED (unit C3c, PAYMENT-INTENTS.md §2): the Worker records `transmitted=1`
// durably BEFORE the outbound call, and an outcome it cannot determine is
// stored with the NON-terminal status `unknown`. The wallet-facing replies are
// unchanged (the Worker still has no answer to give) and a retry of the same
// callback still gets 409 (first-callback-wins), so nothing is paid twice.
//
// What the Worker cannot know it does not claim: when fetch() rejects, "the
// connection failed before the request left" and "the connection dropped after
// the node paid" are the same event seen from the Worker — both are recorded
// `unknown`. The scenarios assert the fixed behaviour in default mode.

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

describe("fault-3: external settlement with unknown or successful outcome is recorded honestly", () => {
  const tapOf = (uid: string, ctx: ScenarioContext, counter: number) =>
    ctx.readDurable(uid).then((snap) => {
      const tap = snap.taps.find((t) => t.counter === counter) as { status: string; transmitted?: number | null } | undefined;
      expect(tap).toBeDefined();
      return tap!;
    });

  runFaultScenario({
    id: "fault-3-a",
    title: "node paid the invoice but the response was lost: tap recorded unknown (transmitted), wallet reply unchanged",
    seed: 4301,
    expectedDurableOutcome:
      "A payment that settled at the node must not be durably recorded with the terminal status `failed`. It is recorded " +
      "`unknown` with transmitted=1: the request was sent and no answer came back. External settlements: exactly 1.",
    // No `known` pin: default mode runs `run`, which asserts the fixed
    // behaviour. FAULT-FINDING-3.md records the commit that fixed it.
    async run(ctx) {
      const card = await clnCard(ctx, { type: "accepted_then_response_lost" });
      const tap = ctx.virtualTap(card.uid, 2, card.k1, card.k2);
      const resp = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1fault3a", 1000);

      // The wallet-facing reply is unchanged: the Worker still has no answer to give.
      expect(resp.status).toBe(500);
      const body = (await resp.json()) as { status: string; reason: string };
      expect(body).toEqual({ status: "ERROR", reason: "Payment request failed" });
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(1);

      const lostTap = await tapOf(card.uid, ctx, 2);
      expect(lostTap.status).toBe("unknown");
      expect(lostTap.transmitted).toBe(1);

      // A retry of a payment that went through is still refused: nothing is paid twice.
      expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1fault3a", 1000)).status).toBe(409);
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(1);

      // Control — the twin whose request never left the Worker. From inside the
      // Worker this is the same event as the one above (fetch rejects): it
      // cannot be told apart, so the durable record is the same honest
      // `unknown`. The ground truth differs — nothing settled — and the record
      // does not claim more than the Worker knows (PAYMENT-INTENTS.md §2).
      const unsent = await clnCard(ctx, { type: "network_error" });
      const unsentTap = ctx.virtualTap(unsent.uid, 2, unsent.k1, unsent.k2);
      const unsentResp = await ctx.lnurlCallback(unsentTap.pHex, unsentTap.cHex, "lnbc10n1fault3a2", 1000);
      expect(unsentResp.status).toBe(resp.status);
      expect(await unsentResp.json()).toEqual(body);
      const clnCalls = ctx.external.getCalls("clnrest");
      expect(clnCalls).toHaveLength(2);
      expect(clnCalls[0]!.settledExternally).toBe(true);
      expect(clnCalls[1]!.transmitted).toBe(false);
      expect(clnCalls[1]!.settledExternally).toBe(false);
      const neverLeftTap = await tapOf(unsent.uid, ctx, 2);
      expect(neverLeftTap.status).toBe("unknown");
      expect(neverLeftTap.transmitted).toBe(1);
    },
  });

  runFaultScenario({
    id: "fault-3-b",
    title: "node paid the invoice but returned an unreadable body: tap recorded unknown (transmitted)",
    seed: 4302,
    expectedDurableOutcome:
      "A payment that settled at the node (HTTP 201) must not be durably recorded as failed, whatever the body looked like. " +
      "It is recorded `unknown` with transmitted=1. External settlements: exactly 1.",
    // No `known` pin: default mode runs `run`, which asserts the fixed
    // behaviour. FAULT-FINDING-3.md records the commit that fixed it.
    async run(ctx) {
      const card = await clnCard(ctx, { type: "malformed_body", settledExternally: true });
      const tap = ctx.virtualTap(card.uid, 2, card.k1, card.k2);
      const resp = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1fault3b", 1000);
      expect(resp.status).toBe(500);
      expect(await resp.json()).toEqual({ status: "ERROR", reason: "Payment request failed" });
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(1);
      const tapRow = await tapOf(card.uid, ctx, 2);
      expect(tapRow.status).toBe("unknown");
      expect(tapRow.transmitted).toBe(1);
    },
  });

  runFaultScenario({
    id: "fault-3-c",
    title: "node accepted the payment but it is still pending: tap recorded unknown (transmitted), not a terminal failed",
    seed: 4303,
    expectedDurableOutcome:
      "An accepted-but-pending payment has an unknown outcome; it is recorded with the NON-terminal status `unknown`, " +
      "transmitted=1 — not with the terminal `failed` that is also used for payments that were rejected or never sent.",
    // No `known` pin: default mode runs `run`, which asserts the fixed
    // behaviour. FAULT-FINDING-3.md records the commit that fixed it.
    async run(ctx) {
      const card = await clnCard(ctx, { type: "pending_status" });
      const tap = ctx.virtualTap(card.uid, 2, card.k1, card.k2);
      const resp = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1fault3c", 1000);
      expect(resp.status).toBe(202);
      expect(await resp.json()).toEqual({ status: "ERROR", reason: "Payment not completed" });
      const tapRow = await tapOf(card.uid, ctx, 2);
      expect(tapRow.status).toBe("unknown");
      expect(tapRow.transmitted).toBe(1);
      expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1fault3c", 1000)).status).toBe(409);
    },
  });
});
