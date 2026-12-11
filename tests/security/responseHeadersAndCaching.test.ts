import { describe, it, expect } from "vitest";
import worker, { handleRequest } from "../../index.js";
import { buildCardTestEnv, type TestEnv } from "../testHelpers.js";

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
