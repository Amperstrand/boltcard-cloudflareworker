import { describe, expect } from "vitest";
import { runFaultScenario, type ScenarioContext } from "./scenarioRunner.js";
import { createDeferred, sleep } from "./faultEnv.js";
import { FAKE_HOSTS } from "./fakeExternalService.js";

// Client disconnects / aborted requests mid-flight and dropped waitUntil work.
// In Cloudflare Workers, once a DO RPC is in-flight its SQLite transaction is
// atomic; the invariant is that durable state is either cleanly committed or
// cleanly untouched (never torn), and follow-up retries respect claim rules.

async function fundedCard(ctx: ScenarioContext, amount: number): Promise<{ uid: string; k1: string; k2: string }> {
  await ctx.operatorLogin();
  const uid = ctx.makeUid();
  const { k1, k2, status } = await ctx.provisionCard(uid);
  expect(status).toBe(200);
  expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
  if (amount > 0) {
    expect((await ctx.topUp(uid, amount, k1, k2, 2)).status).toBe(200);
  }
  return { uid, k1, k2 };
}

describe("Aborted client and dropped background-work faults", () => {
  runFaultScenario({
    id: "F-ABORT-01",
    title: "client aborts signal while DO /credit is paused mid-flight: DO commit stays atomic and ledger whole",
    seed: 6101,
    expectedDurableOutcome:
      "When client aborts its Request signal while DO /credit is in-flight and later released, the durable state is atomic " +
      "(either balance 0 with 0 txns, or balance 1000 with 1 +1000 txn; never torn).",
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 0);
      const arrived = createDeferred<void>();
      const release = createDeferred<void>();
      ctx.fault.doCtrl.addRule({ uid, path: "/credit", times: 1, mode: { type: "pause", arrived, release } });

      const ac = new AbortController();
      const pending = ctx.topUp(uid, 1000, k1, k2, 2, { signal: ac.signal }).catch((e: unknown) => e);
      await arrived.promise;

      // Client disconnects before DO /credit completes.
      ac.abort(new DOMException("Client disconnected", "AbortError"));
      await sleep(20);

      // DO eventually resumes and finishes processing.
      release.resolve();
      await pending;

      const snap = await ctx.assertLedgerWhole(uid);
      expect([0, 1000]).toContain(snap.balance);
      if (snap.balance === 1000) {
        expect(snap.transactions.map((t) => t.amount)).toEqual([1000]);
      } else {
        expect(snap.transactions).toHaveLength(0);
      }
    },
  });

  runFaultScenario({
    id: "F-ABORT-02",
    title: "client aborts mid-LNURL-callback while DO /debit is paused: atomic debit and replay blocked with 409",
    seed: 6102,
    expectedDurableOutcome:
      "When client disconnects while fakewallet callback's DO /debit is paused, releasing /debit leaves the ledger whole " +
      "(balance 600, 1 debit) and a reconnected retry of the same callback gets 409 (no double-debit).",
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 1000);
      const arrived = createDeferred<void>();
      const release = createDeferred<void>();
      ctx.fault.doCtrl.addRule({ uid, path: "/debit", times: 1, mode: { type: "pause", arrived, release } });

      const tap = ctx.virtualTap(uid, 3, k1, k2);
      const ac = new AbortController();
      const pending = ctx
        .lnurlCallback(tap.pHex, tap.cHex, "lnbc4n1abort02", 400, { signal: ac.signal })
        .catch((e: unknown) => e);
      await arrived.promise;

      // Tap is already durably claimed as pending before /debit finishes.
      expect((await ctx.readDurable(uid)).taps.find((t) => t.counter === 3)?.status).toBe("pending");

      ac.abort(new DOMException("Wallet disconnected", "AbortError"));
      release.resolve();
      await pending;

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(600);
      expect(snap.transactions.map((t) => t.amount)).toEqual([1000, -400]);

      // Wallet reconnects and retries the callback: must be refused with 409.
      expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc4n1abort02", 400)).status).toBe(409);
      expect((await ctx.assertLedgerWhole(uid)).balance).toBe(600);
    },
  });

  runFaultScenario({
    id: "F-ABORT-03",
    title: "client aborts mid-CLN-REST callback while upstream /v1/pay is in-flight: at-most-once external settlement",
    seed: 6103,
    expectedDurableOutcome:
      "When the wallet disconnects while CLN REST /v1/pay is held in-flight, releasing the upstream produces at most 1 " +
      "external settlement, DO balance stays 0, and a subsequent retry returns 409 without calling CLN REST again.",
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 0);
      await ctx.configureCardDirectly(uid, {
        K2: k2,
        payment_method: "clnrest",
        clnrest: { host: FAKE_HOSTS.clnrest, rune: "fault-rune" },
      });

      const arrived = createDeferred<void>();
      const release = createDeferred<void>();
      ctx.external.setBehaviour("clnrest", { type: "hold", arrived, release, settles: true });

      const tap = ctx.virtualTap(uid, 2, k1, k2);
      const ac = new AbortController();
      const pending = ctx
        .lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1abort03", 1000, { signal: ac.signal })
        .catch((e: unknown) => e);
      await arrived.promise;

      ac.abort(new DOMException("Wallet disconnected", "AbortError"));
      release.resolve();
      await pending;

      expect(ctx.external.totalExternallySettledCount("clnrest")).toBeLessThanOrEqual(1);
      expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc10n1abort03", 1000)).status).toBe(409);
      expect(ctx.external.getCalls("clnrest")).toHaveLength(1);
      expect((await ctx.assertLedgerWhole(uid)).balance).toBe(0);
    },
  });

  runFaultScenario({
    id: "F-ABORT-04",
    title: "step-1 background recordTapRead delayed/dropped: callback still claims, debits once, and blocks replay",
    seed: 6104,
    expectedDurableOutcome:
      "Even when step-1 fire-and-forget /record-read fails (DO unavailable on /record-read), step 1 still returns 200, " +
      "the subsequent callback cleanly claims via /claim-tap, debits once (1000 -> 700), and rejects replay with 409.",
    async run(ctx) {
      const { uid, k1, k2 } = await fundedCard(ctx, 1000);
      ctx.fault.doCtrl.addRule({ uid, path: "/record-read", mode: { type: "unavailable" } });

      const tap = ctx.virtualTap(uid, 3, k1, k2);
      const step1 = await ctx.fetch(`/?p=${tap.pHex}&c=${tap.cHex}`);
      expect(step1.status).toBe(200);
      // recordTapRead is fire-and-forget (not registered on ctx.waitUntil); yield
      // a tick so the in-flight RPC hits the unavailable rule before we inspect.
      await sleep(10);
      expect(ctx.fault.doCtrl.getLog().some((c) => c.path === "/record-read" && c.faultApplied === "unavailable")).toBe(true);

      // No 'read' tap row was written, yet replay_state advanced to 3.
      const mid = await ctx.readDurable(uid);
      expect(mid.lastCounter).toBe(3);
      expect(mid.taps.find((t) => t.counter === 3)).toBeUndefined();

      // Callback hits /record-tap -> 409 -> /claim-tap inserts row and claims atomically.
      ctx.fault.doCtrl.clearRules();
      expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc3n1abort04", 300)).status).toBe(200);
      expect((await ctx.lnurlCallback(tap.pHex, tap.cHex, "lnbc3n1abort04", 300)).status).toBe(409);

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(700);
      expect(snap.transactions.map((t) => t.amount)).toEqual([1000, -300]);
    },
  });
});
