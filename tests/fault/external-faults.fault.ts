import { describe, expect } from "vitest";
import { runFaultScenario, type ScenarioContext } from "./scenarioRunner.js";
import { createDeferred, sleep } from "./faultEnv.js";
import { FAKE_HOSTS, FAKE_LNURLPAY_ADDRESS } from "./fakeExternalService.js";

// External payment boundary faults across all four outbound adapters:
//   clnrest   — POST <host>/v1/pay on LNURL-withdraw callback
//   proxy     — GET  <baseurl>?p=...&c=... on step-1 tap
//   cashu     — GET  <backend_url>?p=...&c=... on step-1 tap
//   lnurlpay  — GET  /.well-known/lnurlp/<user> + GET <callback>?amount=... on /lnurlp/cb
//
// Five external outcomes are tracked and distinguished:
//   1. Not transmitted            (network_error before egress)
//   2. Rejected externally        (auth_failure, insufficient_funds, invalid_invoice, expired_invoice)
//   3. Accepted, outcome unknown  (pending_status, accepted_then_response_lost, settled+malformed_body -> FINDING-3 in fault-3)
//   4. Accepted and settled       (success, delayed_settlement)
//   5. Settled, local write fails (external 200/201 + DO /update-tap-status fails)

interface ProvisionedCard {
  uid: string;
  k1: string;
  k2: string;
}

async function setupAdapterCard(
  ctx: ScenarioContext,
  configBuilder: (k2: string) => Record<string, unknown>,
): Promise<ProvisionedCard> {
  await ctx.operatorLogin();
  const uid = ctx.makeUid();
  const { k1, k2, status } = await ctx.provisionCard(uid);
  expect(status).toBe(200);
  expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
  await ctx.configureCardDirectly(uid, configBuilder(k2));
  return { uid, k1, k2 };
}

describe("External payment service faults (clnrest, proxy, cashu, lnurlpay)", () => {
  runFaultScenario({
    id: "F-EXT-01",
    title: "CLN REST delayed settlement (outcome 4: accepted + settled) completes once and blocks replay",
    seed: 5001,
    expectedDurableOutcome:
      "Delayed CLN REST payment returns 200, marks tap completed, settles externally exactly once, keeps DO balance 0; " +
      "replay of the same callback returns 409 without making a second outbound call.",
    async run(ctx) {
      const { uid, k1, k2 } = await setupAdapterCard(ctx, (k2) => ({
        K2: k2,
        payment_method: "clnrest",
        clnrest: { host: FAKE_HOSTS.clnrest, rune: "fault-rune" },
      }));
      ctx.external.setBehaviour("clnrest", { type: "delayed_settlement", ms: 60 });

      const tap = ctx.virtualTap(uid, 2, k1, k2);
      const resp = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1ext01", 1000);
      expect(resp.status).toBe(200);
      expect(await resp.json()).toMatchObject({ status: "OK" });

      const replay = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1ext01", 1000);
      expect(replay.status).toBe(409);

      const calls = ctx.external.getCalls("clnrest");
      expect(calls).toHaveLength(1);
      expect(calls[0]!.transmitted).toBe(true);
      expect(calls[0]!.settledExternally).toBe(true);
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(1);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(0);
      expect(snap.transactions).toHaveLength(0);
      expect(snap.taps.find((t) => t.counter === 2)?.status).toBe("completed");
    },
  });

  runFaultScenario({
    id: "F-EXT-02",
    title: "CLN REST network error before transmission (outcome 1: not transmitted)",
    seed: 5002,
    expectedDurableOutcome:
      "CLN REST fetch rejects (ground truth: nothing was transmitted): wallet gets 500, 0 external settlements, DO balance 0; " +
      "retry of the same tap returns 409 (first-callback-wins) and still produces 0 external settlements. The tap is recorded " +
      "`unknown` with transmitted=1: from inside the Worker a connection that failed before the request left and a connection " +
      "lost AFTER the node paid are the same event, and the record does not claim to know which it was " +
      "(unit C3c, PAYMENT-INTENTS.md §2).",
    async run(ctx) {
      const { uid, k1, k2 } = await setupAdapterCard(ctx, (k2) => ({
        K2: k2,
        payment_method: "clnrest",
        clnrest: { host: FAKE_HOSTS.clnrest, rune: "fault-rune" },
      }));
      ctx.external.setBehaviour("clnrest", { type: "network_error", message: "ECONNREFUSED cln" });

      const tap = ctx.virtualTap(uid, 2, k1, k2);
      const resp = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1ext02", 1000);
      expect(resp.status).toBe(500);

      const calls = ctx.external.getCalls("clnrest");
      expect(calls).toHaveLength(1);
      expect(calls[0]!.transmitted).toBe(false);
      expect(calls[0]!.settledExternally).toBe(false);
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(0);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(0);
      // The Worker cannot prove the request never left (see above), so this is
      // NOT recorded with the terminal `failed`.
      const unsentTap = snap.taps.find((t) => t.counter === 2) as { status: string; transmitted?: number | null };
      expect(unsentTap.status).toBe("unknown");
      expect(unsentTap.transmitted).toBe(1);

      // Even after CLN recovers, replaying the consumed counter gets 409.
      ctx.external.setBehaviour("clnrest", { type: "success" });
      expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1ext02", 1000)).status).toBe(409);
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(0);
    },
  });

  runFaultScenario({
    id: "F-EXT-03",
    title: "CLN REST upstream rejections (outcome 2: auth, insufficient_funds, invalid_invoice, expired_invoice)",
    seed: 5003,
    expectedDurableOutcome:
      "Every rejected CLN REST call propagates upstream status, records tap failed, settles 0 times externally, keeps DO balance 0, " +
      "and refuses retries with 409.",
    async run(ctx) {
      const { uid, k1, k2 } = await setupAdapterCard(ctx, (k2) => ({
        K2: k2,
        payment_method: "clnrest",
        clnrest: { host: FAKE_HOSTS.clnrest, rune: "fault-rune" },
      }));

      const cases = [
        { counter: 2, behaviour: { type: "auth_failure" as const, status: 401 }, expectedStatus: 401 },
        { counter: 3, behaviour: { type: "insufficient_funds" as const }, expectedStatus: 500 },
        { counter: 4, behaviour: { type: "invalid_invoice" as const }, expectedStatus: 500 },
        { counter: 5, behaviour: { type: "expired_invoice" as const }, expectedStatus: 500 },
      ];

      for (const c of cases) {
        ctx.external.setBehaviour("clnrest", c.behaviour);
        const tap = ctx.virtualTap(uid, c.counter, k1, k2);
        const resp = await ctx.lnurlCallback(tap.pHex, tap.cHex, `lnbc10n1ext03c${c.counter}`, 1000);
        expect(resp.status).toBe(c.expectedStatus);
        expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, `lnbc10n1ext03c${c.counter}`, 1000)).status).toBe(409);
      }

      const calls = ctx.external.getCalls("clnrest");
      expect(calls).toHaveLength(4);
      expect(calls.every((c) => c.transmitted && c.rejectedExternally && !c.settledExternally)).toBe(true);
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(0);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(0);
      for (const c of cases) {
        expect(snap.taps.find((t) => t.counter === c.counter)?.status).toBe("failed");
      }
    },
  });

  runFaultScenario({
    id: "F-EXT-04",
    title: "CLN REST settled externally but local tap status persist fails (outcome 5: settled-local-persist-failed)",
    seed: 5004,
    expectedDurableOutcome:
      "When CLN REST settles (201 complete) and DO /update-tap-status subsequently fails, wallet still gets 200 OK, " +
      "external settlement count is 1, tap remains `paying` with transmitted=1 — the pre-call marker outlives the failed " +
      "status write, so the row is never overwritten to failed — and callback replay still gets 409 " +
      "so the invoice is never paid twice.",
    async run(ctx) {
      const { uid, k1, k2 } = await setupAdapterCard(ctx, (k2) => ({
        K2: k2,
        payment_method: "clnrest",
        clnrest: { host: FAKE_HOSTS.clnrest, rune: "fault-rune" },
      }));
      ctx.external.setBehaviour("clnrest", { type: "success" });
      ctx.fault.doCtrl.addRule({ uid, path: "/update-tap-status", mode: { type: "failWriteOnly" } });

      const tap = ctx.virtualTap(uid, 2, k1, k2);
      const resp = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1ext04", 1000);
      expect(resp.status).toBe(200);
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(1);
      expect(
        ctx.fault.doCtrl.getLog().some((c) => c.path === "/update-tap-status" && c.faultApplied === "failWriteOnly"),
      ).toBe(true);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(0);
      const stuckTap = snap.taps.find((t) => t.counter === 2) as { status: string; transmitted?: number | null };
      // "Sent, no outcome recorded": the marker written before the call is the
      // last write that landed.
      expect(stuckTap.status).toBe("paying");
      expect(stuckTap.transmitted).toBe(1);

      ctx.fault.doCtrl.clearRules();
      const replay = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1ext04", 1000);
      expect(replay.status).toBe(409);
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(1);
    },
  });

  runFaultScenario({
    id: "F-EXT-05",
    title: "CLN REST held in-flight: the outbound call carries its timeout signal, and a concurrent duplicate callback is blocked before egress",
    seed: 5005,
    expectedDurableOutcome:
      "While CLN REST fetch is held in-flight, the tap is already durably `paying` with transmitted=1 in DO (the marker is " +
      "written before the outbound call) so a concurrent duplicate callback " +
      "immediately returns 409 without reaching CLN REST. Once released, the original settles exactly once (total 1). " +
      "Documents that the clnrest fetch carries an explicit AbortSignal (FETCH_TIMEOUT_MS), far longer than this hold.",
    async run(ctx) {
      const { uid, k1, k2 } = await setupAdapterCard(ctx, (k2) => ({
        K2: k2,
        payment_method: "clnrest",
        clnrest: { host: FAKE_HOSTS.clnrest, rune: "fault-rune" },
      }));

      const arrived = createDeferred<void>();
      const release = createDeferred<void>();
      ctx.external.setBehaviour("clnrest", { type: "hold", arrived, release, settles: true });

      const tap = ctx.virtualTap(uid, 2, k1, k2);
      const firstPromise = ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1ext05", 1000);
      await arrived.promise;

      // Tap is already `paying` + transmitted in DO while the upstream HTTP request is in-flight.
      const inflightTap = (await ctx.readDurable(uid)).taps.find((t) => t.counter === 2) as { status: string; transmitted?: number | null };
      expect(inflightTap.status).toBe("paying");
      expect(inflightTap.transmitted).toBe(1);

      // A concurrent duplicate callback for the same tap must NOT reach CLN REST.
      const dupResp = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1ext05", 1000);
      expect(dupResp.status).toBe(409);
      expect(ctx.external.getCalls("clnrest")).toHaveLength(1);
      expect(ctx.external.getCalls("clnrest")[0]!.hasExplicitSignal).toBe(true);

      // A 60 ms hold must not trip the 10 s timeout: the tap is still paying when the hold ends.
      let settledEarly = false;
      firstPromise.then(() => {
        settledEarly = true;
      });
      await sleep(60);
      expect(settledEarly).toBe(false);

      release.resolve();
      const firstResp = await firstPromise;
      expect(firstResp.status).toBe(200);
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(1);
      expect((await ctx.assertLedgerWhole(uid)).taps.find((t) => t.counter === 2)?.status).toBe("completed");
    },
  });

  runFaultScenario({
    id: "F-EXT-06",
    title: "CLN REST malformed body when upstream did NOT settle (502 gateway garbage)",
    seed: 5006,
    expectedDurableOutcome:
      "Unparseable 502 body from a reverse proxy returns 500, marks tap unknown with transmitted=1 (payment may be in flight — C3FR-4), leaves 0 external settlements and DO balance 0.",
    async run(ctx) {
      const { uid, k1, k2 } = await setupAdapterCard(ctx, (k2) => ({
        K2: k2,
        payment_method: "clnrest",
        clnrest: { host: FAKE_HOSTS.clnrest, rune: "fault-rune" },
      }));
      ctx.external.setBehaviour("clnrest", { type: "malformed_body", settledExternally: false, status: 502 });

      const tap = ctx.virtualTap(uid, 2, k1, k2);
      const resp = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1ext06", 1000);
      expect(resp.status).toBe(500);
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(0);
      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(0);
      expect(snap.taps.find((t) => t.counter === 2)?.status).toBe("unknown");
    },
  });

  runFaultScenario({
    id: "F-EXT-07",
    title: "Proxy adapter faults (network_error, auth_failure, invalid, expired, malformed, delayed) + idempotent retry",
    seed: 5007,
    expectedDurableOutcome:
      "Proxy failures return 500 (network error) or pass upstream status/body through; step-1 retry succeeds after recovery; " +
      "DO balance and transactions stay 0 throughout. Proxy fetch carries an explicit AbortSignal (FETCH_TIMEOUT_MS, C3FR-7).",
    async run(ctx) {
      const { uid, k1, k2 } = await setupAdapterCard(ctx, (k2) => ({
        K2: k2,
        payment_method: "proxy",
        proxy: { baseurl: `${FAKE_HOSTS.proxy}/boltcard` },
      }));

      const tap2 = ctx.virtualTap(uid, 2, k1, k2);
      ctx.external.setBehaviour("proxy", { type: "network_error" });
      expect((await ctx.fetch(`/?p=${tap2.pHex}&c=${tap2.cHex}`)).status).toBe(500);
      expect(ctx.external.getCalls("proxy").at(-1)?.transmitted).toBe(false);

      // Step 1 is idempotent: retrying the same tap after upstream recovers succeeds.
      ctx.external.setBehaviour("proxy", { type: "delayed_settlement", ms: 40 });
      const recovered = await ctx.fetch(`/?p=${tap2.pHex}&c=${tap2.cHex}`);
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toMatchObject({ tag: "withdrawRequest", callback: `${FAKE_HOSTS.proxy}/cb` });
      expect(ctx.external.getCalls("proxy").at(-1)?.hasExplicitSignal).toBe(true);

      // Upstream rejections and malformed bodies pass through as raw HTTP relay.
      const rejectCases = [
        { counter: 3, behaviour: { type: "auth_failure" as const, status: 401 }, status: 401 },
        { counter: 4, behaviour: { type: "invalid_invoice" as const }, status: 400 },
        { counter: 5, behaviour: { type: "expired_invoice" as const }, status: 410 },
        { counter: 6, behaviour: { type: "malformed_body" as const, settledExternally: false, status: 502 }, status: 502 },
      ];
      for (const rc of rejectCases) {
        ctx.external.setBehaviour("proxy", rc.behaviour);
        const tap = ctx.virtualTap(uid, rc.counter, k1, k2);
        const resp = await ctx.fetch(`/?p=${tap.pHex}&c=${tap.cHex}`);
        expect(resp.status).toBe(rc.status);
      }

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(0);
      expect(snap.transactions).toHaveLength(0);
    },
  });

  runFaultScenario({
    id: "F-EXT-08",
    title: "Cashu balance-check adapter faults (network_error, malformed_body, insufficient_funds, delayed) keep zero DO ledger",
    seed: 5008,
    expectedDurableOutcome:
      "Cashu /api/balance-check relays to backend_url (502 on network error or malformed JSON, LNURL ERROR reported as success:false, " +
      "delayed success returns upstream maxWithdrawable with source:'cashu'); DO balance and transactions stay 0, and operator " +
      "top-up/charge/refund remain rejected with 400. (Step-1 Cashu tap routing crash is pinned separately in fault-5.)",
    async run(ctx) {
      const { uid, k1, k2 } = await setupAdapterCard(ctx, (k2) => ({
        K2: k2,
        payment_method: "cashu",
        cashu: { backend_url: `${FAKE_HOSTS.cashu}/boltcard` },
      }));

      const tap2 = ctx.virtualTap(uid, 2, k1, k2);
      const checkBalance = (p: string, c: string) =>
        ctx.fetch("/api/balance-check", {
          method: "POST",
          contentType: "application/json",
          body: JSON.stringify({ p, c }),
        });

      ctx.external.setBehaviour("cashu", { type: "network_error" });
      expect((await checkBalance(tap2.pHex, tap2.cHex)).status).toBe(502);
      expect(ctx.external.getCalls("cashu").at(-1)?.transmitted).toBe(false);

      ctx.external.setBehaviour("cashu", { type: "malformed_body", settledExternally: false, status: 502 });
      expect((await checkBalance(tap2.pHex, tap2.cHex)).status).toBe(502);

      ctx.external.setBehaviour("cashu", { type: "insufficient_funds" });
      const insuff = await checkBalance(tap2.pHex, tap2.cHex);
      expect(insuff.status).toBe(200);
      expect(await insuff.json()).toMatchObject({ success: false, balance: 0 });

      // Recovery: delayed upstream returns real Cashu balance without touching DO ledger.
      ctx.external.setBehaviour("cashu", { type: "delayed_settlement", ms: 40 });
      const ok = await checkBalance(tap2.pHex, tap2.cHex);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ success: true, balance: 50000, source: "cashu" });
      expect(ctx.external.getCalls("cashu").at(-1)?.hasExplicitSignal).toBe(true);

      // Operator DO-ledger actions remain rejected on Cashu cards.
      expect((await ctx.topUp(uid, 1000, k1, k2, 3)).status).toBe(400);
      expect((await ctx.posCharge(uid, 500, k1, k2, 4)).status).toBe(400);
      expect((await ctx.refund(uid, 100, k1, k2, 5)).status).toBe(400);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(0);
      expect(snap.transactions).toHaveLength(0);
    },
  });

  runFaultScenario({
    id: "F-EXT-09",
    title: "LNURL-pay adapter faults across metadata and callback steps + explicit AbortSignal + status-persist failure",
    seed: 5009,
    expectedDurableOutcome:
      "LNURL-pay passes explicit AbortSignal on outbound fetches; metadata or callback failures return 500 without corrupting " +
      "DO balance (stays 0); retry after recovery completes and marks tap completed; if DO /update-tap-status fails after invoice " +
      "fetch, wallet still receives 200 with invoice and tap stays pending.",
    async run(ctx) {
      const { uid, k1, k2 } = await setupAdapterCard(ctx, (k2) => ({
        K2: k2,
        payment_method: "lnurlpay",
        lnurlpay: {
          lightning_address: FAKE_LNURLPAY_ADDRESS,
          min_sendable: 1000,
          max_sendable: 100000,
        },
      }));

      // 1. Metadata network error -> 500, callback never invoked, tap remains pending.
      const tap2 = ctx.virtualTap(uid, 2, k1, k2);
      ctx.external.enqueueBehaviour("lnurlpay", { type: "network_error" }, "metadata");
      expect((await ctx.lnurlPayCallback(tap2.pHex, tap2.cHex, 5000)).status).toBe(500);
      expect(ctx.external.getCalls("lnurlpay")).toHaveLength(1);
      expect(ctx.external.getCalls("lnurlpay")[0]!.hasExplicitSignal).toBe(true);
      expect((await ctx.readDurable(uid)).taps.find((t) => t.counter === 2)?.status).toBe("pending");

      // Retry after recovery succeeds (replay enforcement off by default) and completes tap 2.
      ctx.external.setBehaviour("lnurlpay", { type: "delayed_settlement", ms: 30, pr: "lnbc50n1ext09ok" });
      const retry = await ctx.lnurlPayCallback(tap2.pHex, tap2.cHex, 5000);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toMatchObject({ pr: "lnbc50n1ext09ok" });
      expect((await ctx.readDurable(uid)).taps.find((t) => t.counter === 2)?.status).toBe("completed");

      // 2. Callback-step rejections and malformed body -> 500.
      const callbackFaults = [
        { counter: 3, behaviour: { type: "auth_failure" as const, status: 401 } },
        { counter: 4, behaviour: { type: "insufficient_funds" as const } },
        { counter: 5, behaviour: { type: "invalid_invoice" as const } },
        { counter: 6, behaviour: { type: "malformed_body" as const, settledExternally: false, status: 200 } },
      ];
      ctx.external.setBehaviour("lnurlpay", { type: "success" });
      for (const cf of callbackFaults) {
        ctx.external.enqueueBehaviour("lnurlpay", cf.behaviour, "callback");
        const tap = ctx.virtualTap(uid, cf.counter, k1, k2);
        const resp = await ctx.lnurlPayCallback(tap.pHex, tap.cHex, 2000);
        expect(resp.status).toBe(500);
      }

      // 3. Outcome 5: upstream returns invoice, local /update-tap-status fails -> still 200, tap stays pending.
      ctx.external.setBehaviour("lnurlpay", { type: "success", pr: "lnbc20n1ext09persist" });
      ctx.fault.doCtrl.addRule({ uid, path: "/update-tap-status", mode: { type: "failWriteOnly" } });
      const tap7 = ctx.virtualTap(uid, 7, k1, k2);
      const persistFailResp = await ctx.lnurlPayCallback(tap7.pHex, tap7.cHex, 2000);
      expect(persistFailResp.status).toBe(200);
      expect(await persistFailResp.json()).toMatchObject({ pr: "lnbc20n1ext09persist" });
      expect((await ctx.readDurable(uid)).taps.find((t) => t.counter === 7)?.status).toBe("pending");

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(0);
      expect(snap.transactions).toHaveLength(0);
    },
  });

  runFaultScenario({
    id: "F-EXT-10",
    title: "Fail-closed egress guard blocks unexpected external hosts with zero network escape",
    seed: 5010,
    expectedDurableOutcome:
      "A card configured with an unregistered host: the outbound call is refused before anything leaves (fail-closed), " +
      "the callback answers 500, the tap is recorded unknown with the transmitted marker (the Worker cannot tell a " +
      "refusal before sending from a lost answer: unit C3f, review of C3c L5), and 0 external payments settle.",
    async run(ctx) {
      const { uid, k1, k2 } = await setupAdapterCard(ctx, (k2) => ({
        K2: k2,
        payment_method: "clnrest",
        clnrest: { host: "https://unregistered-egress.invalid", rune: "fault-rune" },
      }));

      const tap = ctx.virtualTap(uid, 2, k1, k2);
      const resp = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1ext10", 1000);
      expect(resp.status).toBe(500);
      expect(ctx.external.getCalls()).toHaveLength(0);
      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(0);
      const tapRow = snap.taps.find((t) => t.counter === 2);
      expect(tapRow?.status).toBe("unknown");
      // The marker is written before the outbound call, so it is set even here.
      expect((tapRow as { transmitted?: number | null } | undefined)?.transmitted).toBe(1);
    },
  });
});
