import { describe, expect } from "vitest";
import { runFaultScenario } from "./scenarioRunner.js";
import { FAKE_HOSTS } from "./fakeExternalService.js";

// FINDING-5 — docs/engineering-campaign/evidence/C/FAULT-FINDING-5.md
//
// FIXED (unit C3b): handleLnurlw now passes proxyRelayMode and cashuRelayMode
// separately to routeByPaymentMethod() so Cashu cards take the Cashu branch
// (config.cashu.backend_url) instead of crashing on undefined
// config.proxy!.baseurl.

describe("fault-5: Cashu step-1 tap routes cleanly to Cashu backend", () => {
  runFaultScenario({
    id: "fault-5",
    title: "Cashu card tap proxies to config.cashu.backend_url and returns 200 withdrawRequest with zero DO ledger",
    seed: 4501,
    expectedDurableOutcome:
      "A healthy Cashu card tap (GET /?p=...&c=...) must proxy to config.cashu.backend_url, return 200 withdrawRequest, " +
      "make 1 call to the Cashu backend, and leave DO balance at 0 with 0 DO transactions.",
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
      expect(snap.lastCounter).toBe(2);
    },
  });
});
