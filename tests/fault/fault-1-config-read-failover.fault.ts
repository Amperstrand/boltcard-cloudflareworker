import { describe, expect } from "vitest";
import { runFaultScenario, type ScenarioContext } from "./scenarioRunner.js";
import { FAKE_HOSTS } from "./fakeExternalService.js";

// FINDING-1 — docs/engineering-campaign/evidence/C/FAULT-FINDING-1.md
//
// getUidConfig() (getUidConfig.ts:61-109) catches a failing DO /get-config
// and silently returns the DETERMINISTIC fallback config, which is always
// payment_method=fakewallet. A transient DO read failure therefore turns a
// non-fakewallet card into a fakewallet card for that one request, and every
// guard that is keyed on payment_method (withCardTap's CASHU rejection, the
// payment-method dispatch in processWithdrawalPayment) fails OPEN.
//
// Default mode pins today's behaviour. FAULT_STRICT=1 asserts the expected
// outcome and is red while FINDING-1 is open.

const DOC = "docs/engineering-campaign/evidence/C/FAULT-FINDING-1.md";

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

describe("fault-1: DO card_config read failure fails open to fakewallet", () => {
  runFaultScenario({
    id: "fault-1-a",
    title: "operator top-up on a Cashu card succeeds and creates a DO balance while /get-config is unavailable",
    seed: 4101,
    expectedDurableOutcome:
      "A Cashu card has no DO ledger (AGENTS.md: the Cashu mint IS the ledger; top-up is rejected with 400). " +
      "While the DO config read fails, top-up must fail closed (5xx) with balance 0 and no transaction; " +
      "after recovery the same top-up is refused with 400 again and the DO balance stays 0.",
    known: {
      kind: "finding",
      id: "FINDING-1",
      docPath: DOC,
      summary:
        "A transient DO /get-config failure makes getUidConfig fall back to fakewallet: operator top-up on a Cashu card " +
        "returns 200 and credits a DO balance the Cashu wallet can never spend.",
      async observedRun(ctx) {
        const { uid, k1, k2 } = await activeCard(ctx);
        await ctx.configureCardDirectly(uid, {
          K2: k2,
          payment_method: "cashu",
          cashu: { backend_url: `${FAKE_HOSTS.cashu}/boltcard` },
        });

        // Without the fault the guard works.
        expect((await ctx.topUp(uid, 1000, k1, k2, 2)).status).toBe(400);

        ctx.fault.doCtrl.addRule({ uid, path: "/get-config", mode: { type: "unavailable" } });
        const faulted = await ctx.topUp(uid, 1000, k1, k2, 3);
        expect(faulted.status).toBe(200);
        expect(await faulted.json()).toMatchObject({ balance: 1000 });

        const snap = await ctx.assertLedgerWhole(uid);
        expect(snap.balance).toBe(1000);
        expect(snap.transactions.map((t) => t.amount)).toEqual([1000]);

        // The fail-over was per request: the stored config is still cashu and
        // the Cashu backend was never contacted — the credit went nowhere.
        expect(await ctx.readCardConfig(uid)).toMatchObject({ payment_method: "cashu" });
        expect(ctx.external.getCalls("cashu")).toHaveLength(0);

        ctx.fault.doCtrl.clearRules();
        expect((await ctx.topUp(uid, 1000, k1, k2, 4)).status).toBe(400);
      },
    },
    async run(ctx) {
      const { uid, k1, k2 } = await activeCard(ctx);
      await ctx.configureCardDirectly(uid, {
        K2: k2,
        payment_method: "cashu",
        cashu: { backend_url: `${FAKE_HOSTS.cashu}/boltcard` },
      });
      expect((await ctx.topUp(uid, 1000, k1, k2, 2)).status).toBe(400);

      ctx.fault.doCtrl.addRule({ uid, path: "/get-config", mode: { type: "unavailable" } });
      const faulted = await ctx.topUp(uid, 1000, k1, k2, 3);
      expect(faulted.status).toBeGreaterThanOrEqual(500);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(0);
      expect(snap.transactions).toHaveLength(0);
      expect(ctx.external.getCalls("cashu")).toHaveLength(0);

      ctx.fault.doCtrl.clearRules();
      expect((await ctx.topUp(uid, 1000, k1, k2, 4)).status).toBe(400);
      expect((await ctx.readDurable(uid)).balance).toBe(0);
    },
  });

  runFaultScenario({
    id: "fault-1-b",
    title: "LNURL callback on a CLN REST card is answered with a fakewallet 402 and the tap is burned while /get-config is unavailable",
    seed: 4102,
    expectedDurableOutcome:
      "A CLN REST card settles at the CLN node, not from a DO balance. While the DO config read fails the callback must " +
      "return 5xx without contacting CLN REST and without settling through another payment method; after recovery a retry " +
      "of the same callback reaches CLN REST exactly once. DO balance stays 0 throughout.",
    known: {
      kind: "finding",
      id: "FINDING-1",
      docPath: DOC,
      summary:
        "A transient DO /get-config failure makes a CLN REST card's callback take the fakewallet path: the wallet gets " +
        "402 'Insufficient balance', CLN REST is never called, and the tap is durably recorded as failed and consumed.",
      async observedRun(ctx) {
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
        expect(faulted.status).toBe(402);
        const body = (await faulted.json()) as { status: string; reason: string };
        expect(body.status).toBe("ERROR");
        expect(body.reason).toContain("Insufficient balance");

        expect(ctx.external.getCalls("clnrest")).toHaveLength(0);
        const snap = await ctx.assertLedgerWhole(uid);
        expect(snap.balance).toBe(0);
        expect(snap.taps.find((t) => t.counter === 2)?.status).toBe("failed");

        ctx.fault.doCtrl.clearRules();
        expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1fault1b", 1000)).status).toBe(409);
        expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(0);
      },
    },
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

      ctx.fault.doCtrl.clearRules();
      expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1fault1b", 1000)).status).toBe(200);
      expect(ctx.external.totalExternallySettledCount("clnrest")).toBe(1);
      expect((await ctx.assertLedgerWhole(uid)).balance).toBe(0);
    },
  });
});
