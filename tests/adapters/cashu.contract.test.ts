import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { handleLnurlw } from "../../handlers/lnurlwHandler.js";
import { handleBalanceCheck } from "../../handlers/balanceCheckHandler.js";
import { getDeterministicKeys } from "../../keygenerator.js";
import { buildCardTestEnv, virtualTap } from "../testHelpers.js";
import type { ReplayNamespace } from "../replayNamespace.js";
import type { CardConfig, Env } from "../../types/core.js";
import { makeFakeCashu } from "./fakes/index.js";

const UID = "04b10000000003";
const ISSUER_KEY = "00000000000000000000000000000001";
const CASHU_BACKEND = "https://cashu.example.com/boltcard";

function setupCashuCard(overrides: Partial<CardConfig> = {}) {
  const env = buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, balance: 0 });
  const keys = getDeterministicKeys(UID, { ISSUER_KEY } as Env, 1);
  const replay = env.CARD_REPLAY as ReplayNamespace;
  replay.__cardConfigs.set(UID, {
    K2: keys.k2,
    payment_method: "cashu",
    cashu: { backend_url: CASHU_BACKEND },
    ...overrides,
  });
  return { env, keys, replay };
}

function tapReq(pHex: string, cHex: string): Request {
  return new Request(`https://worker.example.com/?p=${pHex}&c=${cHex}`, {
    method: "GET",
    headers: { "User-Agent": "BoltcardWallet/1.0", "Accept": "application/json" },
  });
}

function balanceReq(pHex: string, cHex: string): Request {
  return new Request("https://worker.example.com/api/balance-check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ p: pHex, c: cHex }),
  });
}

describe("Cashu adapter contract — Step 1 tap relay (AGENTS.md Cashu Payment Method + lnforward/src/routes/boltcard.ts:12-40)", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("pins exact outbound tap relay request: GET {backend_url}?p=&c= with X-BoltCard-* headers and manual redirects", async () => {
    const fake = makeFakeCashu({ behaviour: "success", host: "cashu.example.com", cardName: "alice", balanceMsat: 42000 });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupCashuCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlw(tapReq(pHex, cHex), env);
    expect(res.status).toBe(200);
    expect(fake.requests).toHaveLength(1);
    const out = fake.requests[0]!;
    expect(out.method).toBe("GET");
    expect(out.redirect).toBe("manual");
    const outUrl = new URL(out.url);
    expect(`${outUrl.origin}${outUrl.pathname}`).toBe(CASHU_BACKEND);
    expect(outUrl.searchParams.get("p")).toBe(pHex);
    expect(outUrl.searchParams.get("c")).toBe(cHex);
    expect(out.headers["x-boltcard-uid"]).toBe(UID);
    expect(out.headers["x-boltcard-cmac-validated"]).toBe("true");
    expect(out.headers["x-boltcard-cmac-deferred"]).toBe("false");

    expect(await res.json()).toEqual({
      tag: "withdrawRequest",
      callback: "https://cashu.example.com/withdraw/alice/callback",
      k1: "0123456789abcdef0123456789abcdef",
      balanceCheck: "https://cashu.example.com/withdraw/alice/balance",
      minWithdrawable: 1000,
      maxWithdrawable: 42000,
      defaultDescription: "Withdraw from alice",
    });
  });

  it("passes through lnforward LNURL error payloads (HTTP 200 {status:'ERROR',reason}) for documented error behaviours (lnforward/src/routes/boltcard.ts:21, withdraw.ts:47)", async () => {
    const fake = makeFakeCashu();
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupCashuCard();

    const lnforwardErrors = [
      { kind: "auth_failure" as const, reason: "CMAC validation failed" },
      { kind: "insufficient_funds" as const, reason: "No balance available for withdrawal" },
      { kind: "invalid_invoice" as const, reason: "Failed to decrypt card data" },
      { kind: "expired_invoice" as const, reason: "Invalid or expired k1" },
      { kind: "payment_failure" as const, reason: "Failed to get balance: mint unreachable" },
      { kind: "duplicate_request" as const, reason: "Card counter replay detected" },
    ];

    let counter = 2;
    for (const row of lnforwardErrors) {
      fake.setBehaviour(row.kind);
      const { pHex, cHex } = virtualTap(UID, counter++, keys.k1, keys.k2);
      const res = await handleLnurlw(tapReq(pHex, cHex), env);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "ERROR", reason: row.reason });
    }
  });

  it("passes through delayed_settlement (200), unknown_outcome (202), malformed_body (502 raw text), and maps network_error to 500 Internal error", async () => {
    const fake = makeFakeCashu({ behaviour: { kind: "delayed_settlement", delayMs: 20 } });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupCashuCard();

    const tap2 = virtualTap(UID, 2, keys.k1, keys.k2);
    const delayed = await handleLnurlw(tapReq(tap2.pHex, tap2.cHex), env);
    expect(delayed.status).toBe(200);
    expect((await delayed.json()) as Record<string, unknown>).toHaveProperty("tag", "withdrawRequest");

    fake.setBehaviour("unknown_outcome");
    const tap3 = virtualTap(UID, 3, keys.k1, keys.k2);
    const pending = await handleLnurlw(tapReq(tap3.pHex, tap3.cHex), env);
    expect(pending.status).toBe(202);
    expect(await pending.json()).toEqual({ status: "pending", reason: "Melt quote status pending" });

    fake.setBehaviour({ kind: "malformed_body", status: 502, rawBody: "non-json-upstream" });
    const tap4 = virtualTap(UID, 4, keys.k1, keys.k2);
    const malformed = await handleLnurlw(tapReq(tap4.pHex, tap4.cHex), env);
    expect(malformed.status).toBe(502);
    expect(await malformed.text()).toBe("non-json-upstream");

    fake.setBehaviour("network_error");
    const tap5 = virtualTap(UID, 5, keys.k1, keys.k2);
    const netErr = await handleLnurlw(tapReq(tap5.pHex, tap5.cHex), env);
    expect(netErr.status).toBe(500);
    expect(await netErr.json()).toEqual({
      status: "ERROR",
      reason: "Internal error",
      error: "Internal error",
      success: false,
    });
  });
});

describe("Cashu adapter contract — /api/balance-check (handlers/balanceCheckHandler.ts:21-37)", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("pins exact outbound balance-check request: GET {backend_url}?p=&c= with no custom headers", async () => {
    const fake = makeFakeCashu({ behaviour: { kind: "success", balanceMsat: 64000 } });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupCashuCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleBalanceCheck(balanceReq(pHex, cHex), env);
    expect(res.status).toBe(200);
    expect(fake.requests).toHaveLength(1);
    const out = fake.requests[0]!;
    expect(out.method).toBe("GET");
    const outUrl = new URL(out.url);
    expect(`${outUrl.origin}${outUrl.pathname}`).toBe(CASHU_BACKEND);
    expect(outUrl.searchParams.get("p")).toBe(pHex);
    expect(outUrl.searchParams.get("c")).toBe(cHex);
    expect(out.headers["x-boltcard-uid"]).toBeUndefined();

    expect(await res.json()).toEqual({
      success: true,
      balance: 64000,
      uidHex: UID,
      source: "cashu",
    });
  });

  it("maps lnforward {status:'ERROR',reason} payloads to 200 {success:false, balance:0, reason}", async () => {
    const fake = makeFakeCashu();
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupCashuCard();

    const errorBehaviours = [
      { kind: "auth_failure" as const, reason: "CMAC validation failed" },
      { kind: "insufficient_funds" as const, reason: "No balance available for withdrawal" },
      { kind: "invalid_invoice" as const, reason: "Failed to decrypt card data" },
      { kind: "expired_invoice" as const, reason: "Invalid or expired k1" },
      { kind: "payment_failure" as const, reason: "Failed to get balance: mint unreachable" },
      { kind: "duplicate_request" as const, reason: "Card counter replay detected" },
    ];

    let counter = 2;
    for (const row of errorBehaviours) {
      fake.setBehaviour(row.kind);
      const { pHex, cHex } = virtualTap(UID, counter++, keys.k1, keys.k2);
      const res = await handleBalanceCheck(balanceReq(pHex, cHex), env);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        success: false,
        balance: 0,
        reason: row.reason,
      });
    }
  });

  it("characterization: non-ERROR JSON without numeric maxWithdrawable (including unknown_outcome 202 or HTTP 401 {error}) maps to 200 {success:true, balance:0, source:'cashu'}", async () => {
    const fake = makeFakeCashu({ behaviour: "unknown_outcome" });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupCashuCard();

    const tap2 = virtualTap(UID, 2, keys.k1, keys.k2);
    const resPending = await handleBalanceCheck(balanceReq(tap2.pHex, tap2.cHex), env);
    expect(resPending.status).toBe(200);
    expect(await resPending.json()).toEqual({
      success: true,
      balance: 0,
      uidHex: UID,
      source: "cashu",
    });

    fake.setBehaviour({ kind: "delayed_settlement", delayMs: 15, balanceMsat: 12000 });
    const tap3 = virtualTap(UID, 3, keys.k1, keys.k2);
    const resDelayed = await handleBalanceCheck(balanceReq(tap3.pHex, tap3.cHex), env);
    expect(resDelayed.status).toBe(200);
    expect(await resDelayed.json()).toEqual({
      success: true,
      balance: 12000,
      uidHex: UID,
      source: "cashu",
    });
  });

  it("maps network_error and malformed_body (non-JSON) to 502 Failed to reach Cashu backend", async () => {
    const fake = makeFakeCashu({ behaviour: "network_error" });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupCashuCard();

    const tap2 = virtualTap(UID, 2, keys.k1, keys.k2);
    const resNet = await handleBalanceCheck(balanceReq(tap2.pHex, tap2.cHex), env);
    expect(resNet.status).toBe(502);
    expect(await resNet.json()).toEqual({
      status: "ERROR",
      reason: "Failed to reach Cashu backend",
      error: "Failed to reach Cashu backend",
      success: false,
    });

    fake.setBehaviour({ kind: "malformed_body", status: 502, rawBody: "<html>Bad Gateway</html>" });
    const tap3 = virtualTap(UID, 3, keys.k1, keys.k2);
    const resMalformed = await handleBalanceCheck(balanceReq(tap3.pHex, tap3.cHex), env);
    expect(resMalformed.status).toBe(502);
    expect(await resMalformed.json()).toEqual({
      status: "ERROR",
      reason: "Failed to reach Cashu backend",
      error: "Failed to reach Cashu backend",
      success: false,
    });
  });
});
