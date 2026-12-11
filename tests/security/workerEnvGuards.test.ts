import { describe, it, expect } from "vitest";
import type { IRequest } from "itty-router";
import type { Env, SessionPayload } from "../../types/core.js";
import {
  requireOperator,
  validatePinConfig,
  checkPin,
  createSession,
} from "../../middleware/operatorAuth.js";
import { withOperatorAuth } from "../../middleware/withOperatorAuth.js";
import { getBoltCardK1 } from "../../getUidConfig.js";
import { getDeterministicKeys, deriveKeysFromHex } from "../../keygenerator.js";

const SYNTHETIC_UID = "04b10000000001";
const DEV_ISSUER_KEY = "00000000000000000000000000000001";

const VALID_TEST_SESSION: SessionPayload = {
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 3600,
  shiftId: "synthetic-shift-0001",
};

function makeRequest(method = "GET"): IRequest {
  return new Request("https://example.com/operator/pos", { method }) as IRequest;
}

describe("WORKER_ENV fail-open characterization: operator auth bypass and dev defaults", () => {
  it.each([
    ["unset", {}],
    ["development", { WORKER_ENV: "development" }],
    ["staging", { WORKER_ENV: "staging" }],
    ["test", { WORKER_ENV: "test" }],
  ])("allows __TEST_OPERATOR_SESSION object bypass when WORKER_ENV is %s", async (_label, envFlags) => {
    const env = {
      ...envFlags,
      __TEST_OPERATOR_SESSION: VALID_TEST_SESSION,
    } as unknown as Env;

    const auth = requireOperator(makeRequest("GET"), env);
    expect(auth.authorized).toBe(true);
    if (auth.authorized) {
      expect(auth.session.shiftId).toBe(VALID_TEST_SESSION.shiftId);
    }

    const wrapped = withOperatorAuth((_req, _env, session) => {
      return new Response(JSON.stringify({ ok: true, shiftId: session.shiftId }), { status: 200 });
    });
    const postResp = await wrapped(makeRequest("POST"), env);
    expect(postResp.status).toBe(200);
  });

  it("refuses __TEST_OPERATOR_SESSION bypass when WORKER_ENV is production", async () => {
    const env = {
      WORKER_ENV: "production",
      OPERATOR_PIN: "9876",
      OPERATOR_SESSION_SECRET: "synthetic-prod-secret",
      __TEST_OPERATOR_SESSION: VALID_TEST_SESSION,
    } as unknown as Env;

    const auth = requireOperator(makeRequest("GET"), env);
    expect(auth.authorized).toBe(false);
    if (!auth.authorized) {
      expect(auth.response.status).toBe(302);
      expect(auth.response.headers.get("Location")).toContain("/operator/login");
    }

    const wrapped = withOperatorAuth(() => new Response("ok", { status: 200 }));
    const postResp = await wrapped(makeRequest("POST"), env);
    expect(postResp.status).toBe(302);
  });

  it("enforces CSRF in production even with a valid signed session cookie and __TEST_OPERATOR_SESSION set", async () => {
    const env = {
      WORKER_ENV: "production",
      OPERATOR_PIN: "9876",
      OPERATOR_SESSION_SECRET: "synthetic-prod-secret",
      __TEST_OPERATOR_SESSION: VALID_TEST_SESSION,
    } as unknown as Env;

    const { cookie } = createSession(env, true);
    const cookiePair = cookie.split(";")[0]!;
    const req = new Request("https://example.com/operator/pos/charge", {
      method: "POST",
      headers: { Cookie: cookiePair },
    }) as IRequest;

    const wrapped = withOperatorAuth(() => new Response("ok", { status: 200 }));
    const resp = await wrapped(req, env);
    expect(resp.status).toBe(403);
  });

  it("falls back to dev PIN and dev session secret when WORKER_ENV is unset, and refuses in production", () => {
    const unsetEnv = {} as unknown as Env;
    expect(validatePinConfig(unsetEnv)).toBe(true);
    expect(checkPin("1234", unsetEnv)).toBe(true);
    expect(createSession(unsetEnv, true).cookie).toContain("op_session=");

    const prodEnv = { WORKER_ENV: "production" } as unknown as Env;
    expect(validatePinConfig(prodEnv)).toBe(false);
    expect(() => checkPin("1234", prodEnv)).toThrow("OPERATOR_PIN must be set in production");
    expect(() => createSession(prodEnv, true)).toThrow("OPERATOR_SESSION_SECRET must be set in production");
  });
});

describe("WORKER_ENV fail-open characterization: key derivation and K1 defaults", () => {
  it.each([
    ["unset", {}],
    ["development", { WORKER_ENV: "development" }],
    ["staging", { WORKER_ENV: "staging" }],
  ])("returns dev fallback K1 and public dev issuer key when WORKER_ENV is %s", (_label, envFlags) => {
    const env = { ...envFlags } as unknown as Env;

    const k1List = getBoltCardK1(env);
    expect(k1List).toHaveLength(2);

    const keys = getDeterministicKeys(SYNTHETIC_UID, env, 1);
    const expected = deriveKeysFromHex(SYNTHETIC_UID, DEV_ISSUER_KEY, 1);
    expect(keys.k1).toBe(expected.k1);
    expect(keys.k2).toBe(expected.k2);
  });

  it("refuses dev fallback K1 and issuer key when WORKER_ENV is production", () => {
    const prodEnv = { WORKER_ENV: "production" } as unknown as Env;
    expect(() => getBoltCardK1(prodEnv)).toThrow("Production deploy must set BOLT_CARD_K1 or BOLT_CARD_K1_0/1");
    expect(() => getDeterministicKeys(SYNTHETIC_UID, prodEnv, 1)).toThrow("ISSUER_KEY must be set in production");
  });

  it("characterizes ENVIRONMENT=production mismatch between getBoltCardK1 and getDeterministicKeys", () => {
    const envOnly = { ENVIRONMENT: "production" } as unknown as Env;
    expect(() => getBoltCardK1(envOnly)).toThrow("Production deploy must set BOLT_CARD_K1 or BOLT_CARD_K1_0/1");

    const keys = getDeterministicKeys(SYNTHETIC_UID, envOnly, 1);
    const expected = deriveKeysFromHex(SYNTHETIC_UID, DEV_ISSUER_KEY, 1);
    expect(keys.k1).toBe(expected.k1);
  });
});
