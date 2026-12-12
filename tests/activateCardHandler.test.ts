import {
  handleActivateCardSubmit,
  handleActivateCardPage,
  ACTIVATE_FORM_NEWER_KEYS_MSG,
  ACTIVATE_FORM_OTHER_KEYS_MSG,
  ACTIVATE_FORM_OTHER_METHOD_MSG,
} from "../handlers/activateCardHandler.js";
import { handleActivatePage } from "../handlers/activatePageHandler.js";
import { buildCardTestEnv, type TestEnv } from "./testHelpers.js";
import { getDeterministicKeys } from "../keygenerator.js";
import type { Env } from "../types/core.js";

const UID = "04a39493cc8680";
const ISSUER_KEY = "00000000000000000000000000000001";

function buildEnv() {
  return buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY });
}

function versionKeys(version: number) {
  return getDeterministicKeys(UID, { ISSUER_KEY } as Env, version);
}

/** The same Durable Object, with one route made to fail. */
function withFailingRoute(env: TestEnv, failingPath: string): TestEnv {
  const base = env.CARD_REPLAY;
  const wrapped = {
    idFromName: (name: string) => base.idFromName(name),
    get: (id: DurableObjectId) => ({
      fetch: (req: Request) =>
        new URL(req.url).pathname === failingPath
          ? Promise.resolve(new Response("Durable Object unavailable", { status: 500 }))
          : base.get(id).fetch(req),
    }),
  };
  return { ...env, CARD_REPLAY: wrapped as unknown as TestEnv["CARD_REPLAY"] };
}

function postRequest(body: Record<string, unknown>) {
  return new Request("https://test.local/activate/form", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("handleActivateCardPage", () => {
  it("returns HTML response", () => {
    const res = handleActivateCardPage();
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
  });
});

describe("handleActivateCardSubmit", () => {
  it("activates a card successfully", async () => {
    const env = buildEnv();
    const req = postRequest({ uid: UID });
    const res = await handleActivateCardSubmit(req, env);
    expect(res.status).toBe(201);
    const body = await res.json() as Record<string, any>;
    expect(body.status).toBe("SUCCESS");
    expect(body.uid).toBe(UID);
    expect(body.config.K2).toBeDefined();
    expect(body.config.payment_method).toBe("fakewallet");
    expect(body.config.K2).toMatch(/^[0-9a-f]{32}$/);
  });

  it("returns 400 for invalid JSON body", async () => {
    const env = buildEnv();
    const req = new Request("https://test.local/activate/form", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json",
    });
    const res = await handleActivateCardSubmit(req, env);
    expect(res.status).toBe(400);
    const body = await res.json() as Record<string, unknown>;
    expect(body.reason).toContain("Invalid JSON");
  });

  it("returns 400 for missing uid", async () => {
    const env = buildEnv();
    const req = postRequest({});
    const res = await handleActivateCardSubmit(req, env);
    expect(res.status).toBe(400);
    const body = await res.json() as Record<string, unknown>;
    expect(body.reason).toContain("UID");
  });

  it("returns 400 for invalid uid format", async () => {
    const env = buildEnv();
    const req = postRequest({ uid: "ZZZZZZZZZZZZZZ" });
    const res = await handleActivateCardSubmit(req, env);
    expect(res.status).toBe(400);
    const body = await res.json() as Record<string, unknown>;
    expect(body.reason).toContain("UID");
  });

  it("returns 400 for uid too short", async () => {
    const env = buildEnv();
    const req = postRequest({ uid: "04a394" });
    const res = await handleActivateCardSubmit(req, env);
    expect(res.status).toBe(400);
  });

  it("writes config to DO after activation", async () => {
    const env = buildEnv();
    const req = postRequest({ uid: UID });
    await handleActivateCardSubmit(req, env);
    const storedConfig = (env.CARD_REPLAY as any).__cardConfigs.get(UID);
    expect(storedConfig).toBeDefined();
    expect(storedConfig.payment_method).toBe("fakewallet");
    expect(storedConfig.K2).toMatch(/^[0-9a-f]{32}$/);
  });

  it("returns consistent keys for same UID", async () => {
    const env1 = buildEnv();
    const env2 = buildEnv();
    const req1 = postRequest({ uid: UID });
    const req2 = postRequest({ uid: UID });
    const res1 = await handleActivateCardSubmit(req1, env1);
    const res2 = await handleActivateCardSubmit(req2, env2);
    const body1 = await res1.json() as Record<string, any>;
    const body2 = await res2.json() as Record<string, any>;
    expect(body1.config.K2).toBe(body2.config.K2);
  });

  it("returns different keys for different UIDs", async () => {
    const env1 = buildEnv();
    const env2 = buildEnv();
    const req1 = postRequest({ uid: "04a39493cc8680" });
    const req2 = postRequest({ uid: "04a39493cc8681" });
    const res1 = await handleActivateCardSubmit(req1, env1);
    const res2 = await handleActivateCardSubmit(req2, env2);
    const body1 = await res1.json() as Record<string, any>;
    const body2 = await res2.json() as Record<string, any>;
    expect(body1.config.K2).not.toBe(body2.config.K2);
  });

  it("normalizes uid to lowercase", async () => {
    const env = buildEnv();
    const req = postRequest({ uid: "04A39493CC8680" });
    const res = await handleActivateCardSubmit(req, env);
    expect(res.status).toBe(201);
    const body = await res.json() as Record<string, unknown>;
    expect(body.uid).toBe("04a39493cc8680");
  });
});

describe("handleActivateCardSubmit: what the form may not change (C2R-4)", () => {
  const keysV1 = versionKeys(1);

  it("refuses a card that was issued version-2 keys, and leaves its config alone", async () => {
    const env = buildEnv();
    const state = env.CARD_REPLAY.__cardStates.get(UID)!;
    state.latest_issued_version = 2;
    state.active_version = 2;
    const keysV2 = versionKeys(2);
    env.CARD_REPLAY.__cardConfigs.set(UID, { K2: keysV2.k2, payment_method: "fakewallet" });

    const res = await handleActivateCardSubmit(postRequest({ uid: UID }), env);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ status: "ERROR", success: false, reason: ACTIVATE_FORM_NEWER_KEYS_MSG });
    expect(env.CARD_REPLAY.__cardConfigs.get(UID)).toEqual({ K2: keysV2.k2, payment_method: "fakewallet" });
  });

  it("refuses a card issued version 2 that has no stored config (the fallback would use that version)", async () => {
    const env = buildEnv();
    const state = env.CARD_REPLAY.__cardStates.get(UID)!;
    state.latest_issued_version = 2;
    state.active_version = 2;
    env.CARD_REPLAY.__cardConfigs.delete(UID);

    const res = await handleActivateCardSubmit(postRequest({ uid: UID }), env);

    expect(res.status).toBe(409);
    expect(env.CARD_REPLAY.__cardConfigs.has(UID)).toBe(false);
  });

  it("refuses a card whose stored keys are not the version-1 deterministic keys", async () => {
    const env = buildEnv();
    env.CARD_REPLAY.__cardConfigs.set(UID, { K2: "0123456789abcdef0123456789abcdef", payment_method: "fakewallet" });

    const res = await handleActivateCardSubmit(postRequest({ uid: UID }), env);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ status: "ERROR", success: false, reason: ACTIVATE_FORM_OTHER_KEYS_MSG });
    expect(env.CARD_REPLAY.__cardConfigs.get(UID)?.K2).toBe("0123456789abcdef0123456789abcdef");
  });

  it("refuses a card with another payment method, and keeps its whole config", async () => {
    const env = buildEnv();
    const pos = {
      K2: keysV1.k2,
      payment_method: "lnurlpay" as const,
      pull_payment_id: "pp-pos-1",
      lnurlpay: { lightning_address: "merchant@example.com", min_sendable: 1000, max_sendable: 1000 },
    };
    env.CARD_REPLAY.__cardConfigs.set(UID, pos);

    const res = await handleActivateCardSubmit(postRequest({ uid: UID }), env);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ status: "ERROR", success: false, reason: ACTIVATE_FORM_OTHER_METHOD_MSG });
    expect(env.CARD_REPLAY.__cardConfigs.get(UID)).toEqual(pos);
  });

  it.each(["clnrest", "proxy", "cashu", "twofactor"] as const)("refuses a %s card", async (payment_method) => {
    const env = buildEnv();
    env.CARD_REPLAY.__cardConfigs.set(UID, { K2: keysV1.k2, payment_method });

    const res = await handleActivateCardSubmit(postRequest({ uid: UID }), env);

    expect(res.status).toBe(409);
    expect(env.CARD_REPLAY.__cardConfigs.get(UID)?.payment_method).toBe(payment_method);
  });

  it("registers a version-1 card and keeps the rest of its config (merge, not replace)", async () => {
    const env = buildEnv();
    env.CARD_REPLAY.__cardConfigs.set(UID, {
      K2: keysV1.k2,
      payment_method: "fakewallet",
      pull_payment_id: "pp-keep-1",
      card_type: "fakewallet",
    });

    const res = await handleActivateCardSubmit(postRequest({ uid: UID }), env);

    expect(res.status).toBe(201);
    // The response names what the form registers; the stored row keeps everything.
    expect(await res.json()).toMatchObject({
      status: "SUCCESS",
      uid: UID,
      config: { K2: keysV1.k2, payment_method: "fakewallet" },
    });
    expect(env.CARD_REPLAY.__cardConfigs.get(UID)).toMatchObject({
      K2: keysV1.k2,
      payment_method: "fakewallet",
      pull_payment_id: "pp-keep-1",
      card_type: "fakewallet",
    });
  });

  it("keeps a stored key string that differs only by letter case", async () => {
    const env = buildEnv();
    const upperK2 = keysV1.k2.toUpperCase();
    env.CARD_REPLAY.__cardConfigs.set(UID, { K2: upperK2, payment_method: "fakewallet" });

    const res = await handleActivateCardSubmit(postRequest({ uid: UID }), env);

    expect(res.status).toBe(201);
    expect(env.CARD_REPLAY.__cardConfigs.get(UID)?.K2).toBe(upperK2);
  });

  it("touches nothing when the card config cannot be read", async () => {
    const env = buildEnv();
    env.CARD_REPLAY.__cardConfigs.delete(UID);

    const res = await handleActivateCardSubmit(postRequest({ uid: UID }), withFailingRoute(env, "/get-config"));

    expect(res.status).toBe(500);
    expect(env.CARD_REPLAY.__cardConfigs.has(UID)).toBe(false);
  });

  it("touches nothing when the card state cannot be read", async () => {
    const env = buildEnv();
    const before = env.CARD_REPLAY.__cardConfigs.get(UID);

    const res = await handleActivateCardSubmit(postRequest({ uid: UID }), withFailingRoute(env, "/card-state"));

    expect(res.status).toBe(500);
    expect(env.CARD_REPLAY.__cardConfigs.get(UID)).toEqual(before);
  });

  it("does not touch the tap claims, the counter or the card state", async () => {
    const env = buildEnv();
    const stateBefore = { ...env.CARD_REPLAY.__cardStates.get(UID)! };

    const res = await handleActivateCardSubmit(postRequest({ uid: UID }), env);

    expect(res.status).toBe(201);
    expect(env.CARD_REPLAY.__cardStates.get(UID)).toEqual(stateBefore);
    expect(env.CARD_REPLAY.__counters.has(UID)).toBe(false);
  });
});

describe("handleActivatePage", () => {
  const minimalEnv = { UID_CONFIG: {} as KVNamespace, CARD_REPLAY: {} as DurableObjectNamespace };

  it("returns HTML with default pullPaymentId", () => {
    const req = new Request("https://test.local/experimental/activate");
    const res = handleActivatePage(req, minimalEnv);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
  });

  it("uses pullPaymentId from URL query param", async () => {
    const req = new Request("https://test.local/experimental/activate?pullPaymentId=custom-pp-999");
    const res = handleActivatePage(req, minimalEnv);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("custom-pp-999");
  });

  it("uses DEFAULT_PULL_PAYMENT_ID from env when no URL param", async () => {
    const req = new Request("https://test.local/experimental/activate");
    const res = handleActivatePage(req, { ...minimalEnv, DEFAULT_PULL_PAYMENT_ID: "env-pp-42" });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("env-pp-42");
  });

  it("works with minimal env", () => {
    const req = new Request("https://test.local/experimental/activate");
    const res = handleActivatePage(req, minimalEnv);
    expect(res.status).toBe(200);
  });
});