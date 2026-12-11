import { describe, expect } from "vitest";
import { runFaultScenario } from "./scenarioRunner.js";
import { FAKE_HOSTS } from "./fakeExternalService.js";

describe("Fault harness smoke verification", () => {
  runFaultScenario({
    id: "F-SMOKE-01",
    title: "proxied env routes real DO/KV and intercepts outbound fetch deterministically",
    seed: 1001,
    expectedDurableOutcome: "Provisioned card starts at balance 0, top-up +1000 commits cleanly, and CLN REST outbound call hits FakeExternalPaymentService.",
    async run(ctx) {
      await ctx.operatorLogin();
      const uid = ctx.makeUid();
      const { k1, k2, status } = await ctx.provisionCard(uid);
      expect(status).toBe(200);
      expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);

      const topResp = await ctx.topUp(uid, 1000, k1, k2, 2);
      expect(topResp.status).toBe(200);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(1000);
      expect(snap.transactions).toHaveLength(1);
      expect(snap.state).toBe("active");
      expect(ctx.fault.doCtrl.getLog().some((c) => c.path === "/credit" && c.delivered)).toBe(true);

      await ctx.configureCardDirectly(uid, {
        K2: k2,
        payment_method: "clnrest",
        clnrest: { host: FAKE_HOSTS.clnrest, rune: "fault-test-rune" },
      });
      ctx.external.setBehaviour("clnrest", { type: "success" });

      const tap = ctx.virtualTap(uid, 3, k1, k2);
      const cbResp = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1smoke", 1000);
      expect(cbResp.status).toBe(200);
      expect(ctx.external.getCalls("clnrest")).toHaveLength(1);
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(1);
    },
  });
});
