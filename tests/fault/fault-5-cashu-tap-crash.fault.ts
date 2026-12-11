import { describe, expect } from "vitest";
import { runFaultScenario } from "./scenarioRunner.js";
import { FAKE_HOSTS } from "./fakeExternalService.js";

// FINDING-5 — docs/engineering-campaign/evidence/C/FAULT-FINDING-5.md
//
// In handlers/lnurlwHandler.ts:326, handleLnurlw passes
//   cmacResult.proxyRelayMode! || cmacResult.cashuRelayMode!
// as the single `proxyRelayMode` boolean parameter of routeByPaymentMethod().
// Inside routeByPaymentMethod() (lines 188-195), `if (proxyRelayMode)` runs
// first and dereferences `config.proxy!.baseurl`, which is undefined for a
// Cashu card ({ payment_method: "cashu", cashu: { backend_url } }).
//
// Result: EVERY Cashu step-1 card tap crashes with HTTP 500 ("Cannot read
// properties of undefined (reading 'baseurl')"), the Cashu branch on line 197
// is unreachable dead code, the Cashu backend is never called, and
// checkReplayAndRecordTap has ALREADY bumped replay_state.last_counter in DO.

const DOC = "docs/engineering-campaign/evidence/C/FAULT-FINDING-5.md";

describe("fault-5: Cashu step-1 tap crashes before reaching Cashu backend", () => {
  runFaultScenario({
    id: "fault-5",
    title: "Cashu card tap hits proxyRelayMode branch, crashes with 500 on undefined config.proxy.baseurl, and never calls Cashu backend",
    seed: 4501,
    expectedDurableOutcome:
      "A healthy Cashu card tap (GET /?p=...&c=...) must proxy to config.cashu.backend_url, return 200 withdrawRequest, " +
      "make 1 call to the Cashu backend, and leave DO balance at 0 with 0 DO transactions.",
    known: {
      kind: "finding",
      id: "FINDING-5",
      docPath: DOC,
      summary:
        "handleLnurlw merges cashuRelayMode into proxyRelayMode (lnurlwHandler.ts:326), crashing every Cashu tap with 500 " +
        "on config.proxy!.baseurl while leaving line 197 unreachable and advancing the DO counter without contacting Cashu.",
      async observedRun(ctx) {
        await ctx.operatorLogin();
        const uid = ctx.makeUid();
        const { k1, k2, status } = await ctx.provisionCard(uid);
        expect(status).toBe(200);
        expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
        await ctx.configureCardDirectly(uid, {
          K2: k2,
          payment_method: "cashu",
          cashu: { backend_url: `${FAKE_HOSTS.cashu}/boltcard` },
        });
        ctx.external.setBehaviour("cashu", { type: "success", balanceMsat: 50000 });

        const tap = ctx.virtualTap(uid, 2, k1, k2);
        const resp = await ctx.fetch(`/?p=${tap.pHex}&c=${tap.cHex}`);
        expect(resp.status).toBe(500);
        expect(ctx.external.getCalls("cashu")).toHaveLength(0);

        // Counter was already advanced in DO before the crash.
        const snap = await ctx.assertLedgerWhole(uid);
        expect(snap.balance).toBe(0);
        expect(snap.transactions).toHaveLength(0);
        expect(snap.lastCounter).toBe(2);
      },
    },
    async run(ctx) {
      await ctx.operatorLogin();
      const uid = ctx.makeUid();
      const { k1, k2, status } = await ctx.provisionCard(uid);
      expect(status).toBe(200);
      expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
      await ctx.configureCardDirectly(uid, {
        K2: k2,
        payment_method: "cashu",
        cashu: { backend_url: `${FAKE_HOSTS.cashu}/boltcard` },
      });
      ctx.external.setBehaviour("cashu", { type: "success", balanceMsat: 50000 });

      const tap = ctx.virtualTap(uid, 2, k1, k2);
      const resp = await ctx.fetch(`/?p=${tap.pHex}&c=${tap.cHex}`);
      expect(resp.status).toBe(200);
      expect(await resp.json()).toMatchObject({
        tag: "withdrawRequest",
        callback: `${FAKE_HOSTS.cashu}/cb`,
        maxWithdrawable: 50000,
      });
      expect(ctx.external.getCalls("cashu")).toHaveLength(1);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(0);
      expect(snap.transactions).toHaveLength(0);
    },
  });
});
