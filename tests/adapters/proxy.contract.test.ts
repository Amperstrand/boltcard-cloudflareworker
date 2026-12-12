import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { handleLnurlw } from "../../handlers/lnurlwHandler.js";
import { handleProxy } from "../../handlers/proxyHandler.js";
import { getDeterministicKeys } from "../../keygenerator.js";
import { buildCardTestEnv, virtualTap } from "../testHelpers.js";
import type { ReplayNamespace } from "../replayNamespace.js";
import type { CardConfig, Env } from "../../types/core.js";
import { makeFakeProxy } from "./fakes/index.js";

const UID = "04b10000000002";
const ISSUER_KEY = "00000000000000000000000000000001";
const PROXY_BASEURL = "https://downstream.example.com/boltcards/api/v1/scan/wallet1";

function setupProxyCard(overrides: Partial<CardConfig> = {}) {
  const env = buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, balance: 0 });
  const keys = getDeterministicKeys(UID, { ISSUER_KEY } as Env, 1);
  const replay = env.CARD_REPLAY as ReplayNamespace;
  replay.__cardConfigs.set(UID, {
    K2: keys.k2,
    payment_method: "proxy",
    proxy: { baseurl: PROXY_BASEURL },
    ...overrides,
  });
  return { env, keys, replay };
}

function tapReq(pHex: string, cHex: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://worker.example.com/?p=${pHex}&c=${cHex}`, {
    method: "GET",
    headers,
  });
}

describe("Proxy adapter contract (AGENTS.md Payment Methods + handlers/proxyHandler.ts characterization)", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("pins exact outbound request shape: GET {baseurl}?p=&c=, allow-listed headers, X-BoltCard-* metadata, manual redirects", async () => {
    const fake = makeFakeProxy({
      behaviour: {
        kind: "success",
        headers: {
          "X-BoltCard-Downstream": "keep-me",
          "Cache-Control": "no-store",
          "Server": "strip-me",
          "Set-Cookie": "strip-me=1",
        },
      },
    });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupProxyCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlw(
      tapReq(pHex, cHex, {
        "Accept": "application/json",
        "User-Agent": "WalletClient/1.0",
        "Accept-Language": "en-US",
        "Cookie": "op_session=secret",
        "Authorization": "Bearer secret",
      }),
      env,
    );

    expect(res.status).toBe(200);
    expect(fake.requests).toHaveLength(1);
    const out = fake.requests[0]!;
    expect(out.method).toBe("GET");
    expect(out.redirect).toBe("manual");
    const outUrl = new URL(out.url);
    expect(`${outUrl.origin}${outUrl.pathname}`).toBe(PROXY_BASEURL);
    expect(outUrl.searchParams.get("p")).toBe(pHex);
    expect(outUrl.searchParams.get("c")).toBe(cHex);
    expect(out.headers["accept"]).toBe("application/json");
    expect(out.headers["user-agent"]).toBe("WalletClient/1.0");
    expect(out.headers["accept-language"]).toBe("en-US");
    expect(out.headers["cookie"]).toBeUndefined();
    expect(out.headers["authorization"]).toBeUndefined();
    expect(out.headers["x-boltcard-uid"]).toBe(UID);
    expect(out.headers["x-boltcard-cmac-validated"]).toBe("true");
    expect(out.headers["x-boltcard-cmac-deferred"]).toBe("false");

    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-BoltCard-Downstream")).toBe("keep-me");
    expect(res.headers.get("Server")).toBeNull();
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("defers CMAC validation in production when K2 is null and ISSUER_KEY is absent, setting X-BoltCard-CMAC-Deferred=true", async () => {
    const fake = makeFakeProxy({ behaviour: "success" });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupProxyCard({ K2: null });
    const prodEnv: Env = {
      ...env,
      WORKER_ENV: "production",
      ISSUER_KEY: undefined,
      BOLT_CARD_K1: keys.k1,
    };
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlw(tapReq(pHex, cHex), prodEnv);
    expect(res.status).toBe(200);
    expect(fake.requests[0]!.headers["x-boltcard-cmac-validated"]).toBe("false");
    expect(fake.requests[0]!.headers["x-boltcard-cmac-deferred"]).toBe("true");
  });

  it("rejects non-HTTPS or unparseable proxy baseurl with 400 before egress", async () => {
    const fake = makeFakeProxy({ behaviour: "success" });
    globalThis.fetch = fake.fetch;
    const req = new Request("https://worker.example.com/?p=AA&c=BB");

    const httpRes = await handleProxy(req, UID, "AA", "BB", "http://downstream.example.com/scan");
    expect(httpRes.status).toBe(400);
    expect(await httpRes.json()).toEqual({
      status: "ERROR",
      reason: "Proxy baseurl must use HTTPS",
      error: "Proxy baseurl must use HTTPS",
      success: false,
    });

    const badUrlRes = await handleProxy(req, UID, "AA", "BB", "not a url");
    expect(badUrlRes.status).toBe(400);
    expect(await badUrlRes.json()).toEqual({
      status: "ERROR",
      reason: "Invalid proxy baseurl",
      error: "Invalid proxy baseurl",
      success: false,
    });
    expect(fake.requests).toHaveLength(0);
  });

  it("success: passes through downstream withdrawRequest JSON and status 200 verbatim", async () => {
    const fake = makeFakeProxy({ behaviour: { kind: "success", k1: "proxy-k1-99", balanceMsat: 75000 } });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupProxyCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlw(tapReq(pHex, cHex), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      tag: "withdrawRequest",
      k1: "proxy-k1-99",
      maxWithdrawable: 75000,
    });
  });

  it("passes through upstream HTTP status and body verbatim for auth_failure, insufficient_funds, invalid_invoice, expired_invoice, payment_failure, duplicate_request, and unknown_outcome (characterization)", async () => {
    const fake = makeFakeProxy();
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupProxyCard();

    const matrix = [
      { kind: "auth_failure" as const, expectedStatus: 401, expectedBody: { status: "ERROR", reason: "Invalid CMAC or unauthorized card" } },
      { kind: "insufficient_funds" as const, expectedStatus: 200, expectedBody: { status: "ERROR", reason: "Insufficient balance on downstream wallet" } },
      { kind: "invalid_invoice" as const, expectedStatus: 400, expectedBody: { status: "ERROR", reason: "Invalid tap parameters" } },
      { kind: "expired_invoice" as const, expectedStatus: 410, expectedBody: { status: "ERROR", reason: "Withdraw link expired" } },
      { kind: "payment_failure" as const, expectedStatus: 502, expectedBody: { status: "ERROR", reason: "Downstream payment settlement failed" } },
      { kind: "duplicate_request" as const, expectedStatus: 409, expectedBody: { status: "ERROR", reason: "Counter replay detected" } },
      { kind: "unknown_outcome" as const, expectedStatus: 202, expectedBody: { status: "pending", reason: "Upstream settlement status unknown" } },
    ];

    let counter = 2;
    for (const row of matrix) {
      fake.setBehaviour(row.kind);
      const { pHex, cHex } = virtualTap(UID, counter++, keys.k1, keys.k2);
      const res = await handleLnurlw(tapReq(pHex, cHex), env);
      expect(res.status).toBe(row.expectedStatus);
      expect(await res.json()).toEqual(row.expectedBody);
    }
  });

  it("delayed_settlement: waits for slow downstream response and relays 200", async () => {
    const fake = makeFakeProxy({ behaviour: { kind: "delayed_settlement", delayMs: 20 } });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupProxyCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlw(tapReq(pHex, cHex), env);
    expect(res.status).toBe(200);
    expect((await res.json()) as Record<string, unknown>).toHaveProperty("tag", "withdrawRequest");
  });

  it("malformed_body: relays raw non-JSON body and upstream status unchanged (characterization: handleProxy uses .text())", async () => {
    const fake = makeFakeProxy({
      behaviour: { kind: "malformed_body", status: 502, rawBody: "<html>Bad Gateway</html>", contentType: "text/html" },
    });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupProxyCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlw(tapReq(pHex, cHex), env);
    expect(res.status).toBe(502);
    expect(await res.text()).toBe("<html>Bad Gateway</html>");
    expect(res.headers.get("Content-Type")).toBe("text/html");
  });

  it("network_error: fetch TypeError maps to 500 Internal error without leaking upstream details", async () => {
    const fake = makeFakeProxy({ behaviour: { kind: "network_error", message: "ECONNREFUSED secret-internal-host" } });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupProxyCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlw(tapReq(pHex, cHex), env);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { status: string; reason: string; error: string; success: boolean };
    expect(body).toEqual({
      status: "ERROR",
      reason: "Internal error",
      error: "Internal error",
      success: false,
    });
    expect(body.reason).not.toContain("secret-internal-host");
  });
});
