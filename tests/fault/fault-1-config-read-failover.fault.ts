import { describe, expect } from "vitest";
import { runFaultScenario, type ScenarioContext } from "./scenarioRunner.js";
import { FAKE_HOSTS } from "./fakeExternalService.js";

// FINDING-1 — docs/engineering-campaign/evidence/C/FAULT-FINDING-1.md
//
// FIXED (unit C3b): getUidConfig() (getUidConfig.ts) now distinguishes a
// non-throwing miss ("no DO row exists" -> deterministic fallback) from a DO
// read failure (thrown RPC or non-404 HTTP error -> throws so callers fail
// closed with 5xx without advancing the counter or burning a tap).

interface ProvisionedCard {
  uid: string;
  k1: string;
  k2: string;
}

async function activeCard(ctx: ScenarioContext): Promise<ProvisionedCard> {
  await ctx.operatorLogin();
  const uid = ctx.makeUid();
  const { k1, k2, status } = await ctx.provisionCard(uid);
  expect(status).toBe(200);
  expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
  return { uid, k1, k2 };
}

describe("fault-1: DO card_config read failure fails closed instead of falling back to fakewallet", () => {
  runFaultScenario({
    id: "fault-1-a",
    title: "operator top-up on a Cashu card fails closed (5xx) without crediting DO or advancing counter while /get-config is unavailable",
    seed: 4101,
    expectedDurableOutcome:
      "A Cashu card has no DO ledger (AGENTS.md: the Cashu mint IS the ledger; top-up is rejected with 400). " +
      "While the DO config read fails, top-up must fail closed (5xx) with balance 0, no transaction, and no counter advance; " +
      "after recovery the same top-up is refused with 400 again and the DO balance stays 0.",
    async run(ctx) {
      const { uid, k1, k2 } = await activeCard(ctx);
      await ctx.configureCardDirectly(uid, {
        K2: k2,
        payment_method: "cashu",
        cashu: { backend_url: `${FAKE_HOSTS.cashu}/boltcard` },
      });
      expect((await ctx.topUp(uid, 1000, k1, k2, 2)).status).toBe(400);
      const beforeFault = await ctx.readDurable(uid);

      ctx.fault.doCtrl.addRule({ uid, path: "/get-config", mode: { type: "unavailable" } });
      const faulted = await ctx.topUp(uid, 1000, k1, k2, 3);
      expect(faulted.status).toBeGreaterThanOrEqual(500);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(0);
      expect(snap.transactions).toHaveLength(0);
      expect(snap.lastCounter).toBe(beforeFault.lastCounter);
      expect(ctx.external.getCalls("cashu")).toHaveLength(0);

      ctx.fault.doCtrl.clearRules();
      expect((await ctx.topUp(uid, 1000, k1, k2, 4)).status).toBe(400);
      expect((await ctx.readDurable(uid)).balance).toBe(0);
    },
  });

  runFaultScenario({
    id: "fault-1-b",
    title: "LNURL callback on a CLN REST card fails closed (5xx) without burning the tap while /get-config is unavailable",
    seed: 4102,
    expectedDurableOutcome:
      "A CLN REST card settles at the CLN node, not from a DO balance. While the DO config read fails the callback must " +
      "return 5xx without contacting CLN REST, without burning the tap, and without settling through another payment method; " +
      "after recovery a retry of the same callback reaches CLN REST exactly once. DO balance stays 0 throughout.",
    async run(ctx) {
      const { uid, k1, k2 } = await activeCard(ctx);
      await ctx.configureCardDirectly(uid, {
        K2: k2,
        payment_method: "clnrest",
        clnrest: { host: FAKE_HOSTS.clnrest, rune: "fault-rune" },
      });
      ctx.external.setBehaviour("clnrest", { type: "success" });

      const tap = ctx.virtualTap(uid, 2, k1, k2);
      ctx.fault.doCtrl.addRule({ uid, path: "/get-config", mode: { type: "unavailable" } });
      const faulted = await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1fault1b", 1000);
      expect(faulted.status).toBeGreaterThanOrEqual(500);
      expect(ctx.external.getCalls("clnrest")).toHaveLength(0);
      const midSnap = await ctx.assertLedgerWhole(uid);
      expect(midSnap.taps.find((t) => t.counter === 2)).toBeUndefined();

      ctx.fault.doCtrl.clearRules();
      expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1fault1b", 1000)).status).toBe(200);
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(1);
      expect((await ctx.assertLedgerWhole(uid)).balance).toBe(0);
    },
  });

  runFaultScenario({
    id: "fault-1-c",
    title: "DO /get-config HTTP 500 also fails closed on step-1 tap and top-up without advancing the counter",
    seed: 4103,
    expectedDurableOutcome:
      "A non-OK HTTP 500 response from DO /get-config must fail closed (5xx) on both GET /?p=...&c=... and operator top-up " +
      "without advancing replay_state.last_counter or falling back to fakewallet.",
    async run(ctx) {
      const { uid, k1, k2 } = await activeCard(ctx);
      await ctx.configureCardDirectly(uid, {
        K2: k2,
        payment_method: "clnrest",
        clnrest: { host: FAKE_HOSTS.clnrest, rune: "fault-rune" },
      });

      const tap = ctx.virtualTap(uid, 2, k1, k2);
      ctx.fault.doCtrl.addRule({ uid, path: "/get-config", mode: { type: "httpError", status: 500 } });
      const step1 = await ctx.fetch(`/?p=${tap.pHex}&c=${tap.cHex}`);
      expect(step1.status).toBeGreaterThanOrEqual(500);

      const topup = await ctx.topUp(uid, 500, k1, k2, 3);
      expect(topup.status).toBeGreaterThanOrEqual(500);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.lastCounter).toBe(1);
      expect(snap.balance).toBe(0);
      expect(snap.transactions).toHaveLength(0);
    },
  });
});
