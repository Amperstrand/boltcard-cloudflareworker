import { describe, it, expect } from "vitest";
import worker, { handleRequest } from "../../index.js";
import { buildCardTestEnv, virtualTap, type TestEnv } from "../testHelpers.js";
import { getDeterministicKeys } from "../../keygenerator.js";

const SYNTHETIC_UID = "04b10000000001";

function makeAuthedEnv(extraEnv: Partial<TestEnv> = {}) {
  return buildCardTestEnv({
    uid: SYNTHETIC_UID,
    operatorAuth: true,
    extraEnv: {
      OPERATOR_PIN: "1234",
      OPERATOR_SESSION_SECRET: "synthetic-cache-secret",
      ...extraEnv,
    },
  });
}

describe("Cache-Control: no-store on authenticated, session, and key-bearing responses", () => {
  it("sets Cache-Control: no-store on operator-authenticated API and key endpoints", async () => {
    const env = makeAuthedEnv();
    for (const path of [
      `/api/keys?uid=${SYNTHETIC_UID}`,
      `/api/debug/virtual-card-keys?uid=${SYNTHETIC_UID}`,
      "/operator/cards/data",
      "/operator/health/data",
      "/operator/health/cards",
    ]) {
      const res = await handleRequest(new Request(`https://example.com${path}`), env);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("Cache-Control"), path).toContain("no-store");
    }
  });

  it("sets Cache-Control: no-store on unauthenticated operator redirect and CSRF 403", async () => {
    const unauthedEnv = buildCardTestEnv({ uid: SYNTHETIC_UID, operatorAuth: false });
    const redirectRes = await handleRequest(new Request("https://example.com/operator/pos"), unauthedEnv);
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get("Cache-Control")).toContain("no-store");

    const env = makeAuthedEnv({ __TEST_OPERATOR_SESSION: undefined });
    const loginRes = await handleRequest(
      new Request("https://example.com/operator/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "pin=1234",
      }),
      env,
    );
    expect(loginRes.status).toBe(302);
    expect(loginRes.headers.get("Cache-Control")).toContain("no-store");

    const sessionCookie = loginRes.headers.get("Set-Cookie")!.split(";")[0]!;
    const csrfRes = await handleRequest(
      new Request("https://example.com/operator/pos/charge", {
        method: "POST",
        headers: { Cookie: sessionCookie, "Content-Type": "application/json" },
        body: "{}",
      }),
      env,
    );
    expect(csrfRes.status).toBe(403);
    expect(csrfRes.headers.get("Cache-Control")).toContain("no-store");
  });

  it("sets Cache-Control: no-store on open key-material endpoints wrapped in withKeyEndpointAuth", async () => {
    const env = buildCardTestEnv({ uid: SYNTHETIC_UID, operatorAuth: false });

    const vcKeysRes = await handleRequest(
      new Request(`https://example.com/api/vc/keys?uid=${SYNTHETIC_UID}`),
      env,
    );
    expect(vcKeysRes.status).toBe(200);
    expect(vcKeysRes.headers.get("Cache-Control")).toContain("no-store");

    const freshUid = "04b10000000002";
    const freshEnv = buildCardTestEnv({ uid: freshUid, cardState: "new", operatorAuth: false });
    const pullRes = await handleRequest(
      new Request("https://example.com/api/v1/pull-payments/synthetic-pp/boltcards", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ UID: freshUid }),
      }),
      freshEnv,
    );
    expect(pullRes.status).toBe(200);
    expect(pullRes.headers.get("Cache-Control")).toContain("no-store");
  });

  it("sets Cache-Control: no-store on operator login page and logout", async () => {
    const env = makeAuthedEnv();
    const getRes = await handleRequest(new Request("https://example.com/operator/login"), env);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Cache-Control")).toContain("no-store");

    const logoutRes = await handleRequest(
      new Request("https://example.com/operator/logout", { method: "POST" }),
      env,
    );
    expect(logoutRes.status).toBe(302);
    expect(logoutRes.headers.get("Cache-Control")).toContain("no-store");
  });
});

describe("Cache-Control: no-store on cardholder routes (E2 review F5)", () => {
  const FORGED_CMAC = "00".repeat(16);

  function jsonRequest(path: string, body: unknown): () => Request {
    return () => new Request(`https://example.com${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  function tapRequests(): Array<[string, () => Request]> {
    const env = buildCardTestEnv({ uid: SYNTHETIC_UID });
    const keys = getDeterministicKeys(SYNTHETIC_UID, env, 1);
    const { pHex, cHex } = virtualTap(SYNTHETIC_UID, 1, env.BOLT_CARD_K1!.split(",")[0]!, keys.k2);
    return [
      ["GET /card/info", () => new Request(`https://example.com/card/info?p=${pHex}&c=${cHex}`)],
      ["POST /login", jsonRequest("/login", { p: pHex, c: cHex })],
      ["GET /api/credential", () => new Request(`https://example.com/api/credential?p=${pHex}&c=${cHex}`)],
      ["POST /api/balance-check", jsonRequest("/api/balance-check", { p: pHex, c: cHex })],
    ];
  }

  it("sets Cache-Control: no-store on /card/info, POST /login, /api/credential and /api/balance-check", async () => {
    const env = buildCardTestEnv({ uid: SYNTHETIC_UID, balance: 1000 });
    for (const [label, makeRequest] of tapRequests()) {
      const res = await handleRequest(makeRequest(), env);
      expect(res.status, label).toBe(200);
      expect(res.headers.get("Cache-Control") ?? "", label).toContain("no-store");
    }
  });

  it("keeps Cache-Control: no-store on the refused answers of the same four routes", async () => {
    const env = buildCardTestEnv({ uid: SYNTHETIC_UID });
    const refused: Array<[string, () => Request]> = [
      ["GET /card/info", () => new Request(`https://example.com/card/info?p=not-hex&c=${FORGED_CMAC}`)],
      ["POST /login", jsonRequest("/login", { p: "zz", c: FORGED_CMAC })],
      ["GET /api/credential", () => new Request(`https://example.com/api/credential?p=not-hex&c=${FORGED_CMAC}`)],
      ["POST /api/balance-check", jsonRequest("/api/balance-check", { p: "zz", c: FORGED_CMAC })],
    ];
    for (const [label, makeRequest] of refused) {
      const res = await handleRequest(makeRequest(), env);
      expect([400, 403], label).toContain(res.status);
      expect(res.headers.get("Cache-Control") ?? "", label).toContain("no-store");
    }
  });
});

describe("Content-Security-Policy hardening", () => {
  it("restricts form-action to 'self' in addition to script-src 'self' and frame-ancestors 'none'", async () => {
    const env = makeAuthedEnv();
    const res = await worker.fetch(
      new Request("https://example.com/login"),
      env,
      {} as ExecutionContext,
    );
    const csp = res.headers.get("Content-Security-Policy") || "";
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");
  });
});
