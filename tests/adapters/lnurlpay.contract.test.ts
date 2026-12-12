import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { handleLnurlPayCallback } from "../../handlers/lnurlPayHandler.js";
import { getDeterministicKeys } from "../../keygenerator.js";
import { buildCardTestEnv, virtualTap } from "../testHelpers.js";
import type { ReplayNamespace } from "../replayNamespace.js";
import type { CardConfig, Env } from "../../types/core.js";
import { makeFakeLnurlPay, type FakeBehaviourKind } from "./fakes/index.js";

const UID = "04b10000000004";
const ISSUER_KEY = "00000000000000000000000000000001";
const LIGHTNING_ADDRESS = "pos@pay.example.com";

function setupLnurlPayCard(overrides: Partial<CardConfig> = {}) {
  const env = buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, balance: 0 });
  const keys = getDeterministicKeys(UID, { ISSUER_KEY } as Env, 1);
  const replay = env.CARD_REPLAY as ReplayNamespace;
  replay.__cardConfigs.set(UID, {
    K2: keys.k2,
    payment_method: "lnurlpay",
    lnurlpay: {
      lightning_address: LIGHTNING_ADDRESS,
      min_sendable: 1000,
      max_sendable: 100_000,
    },
    ...overrides,
  });
  return { env, keys, replay };
}

function callbackReq(pHex: string, cHex: string, amountMsat = 5000): Request {
  return new Request(`https://worker.example.com/lnurlp/cb?p=${pHex}&c=${cHex}&amount=${amountMsat}`);
}

describe("LNURL-pay adapter contract (LUD-06/LUD-16 + handlers/lnurlPayHandler.ts & utils/lightningAddress.ts)", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("pins exact two-step outbound request shape: GET /.well-known/lnurlp/{user} then GET {callback}?amount={msat}, both with AbortSignal", async () => {
    const fake = makeFakeLnurlPay({
      behaviour: { kind: "success", pr: "lnbc50n1syntheticpay0001" },
      domain: "pay.example.com",
      user: "pos",
    });
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupLnurlPayCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlPayCallback(callbackReq(pHex, cHex, 5000), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pr: "lnbc50n1syntheticpay0001", routes: [] });
    expect(replay.__taps.get(`${UID}:2`)?.status).toBe("completed");

    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[0]!.method).toBe("GET");
    expect(fake.requests[0]!.url).toBe("https://pay.example.com/.well-known/lnurlp/pos");
    expect(fake.requests[0]!.hasSignal).toBe(true);

    expect(fake.requests[1]!.method).toBe("GET");
    expect(fake.requests[1]!.url).toBe("https://pay.example.com/lnurlp/cb?amount=5000");
    expect(fake.requests[1]!.hasSignal).toBe(true);
  });

  it("delayed_settlement: succeeds after upstream delay on callback step", async () => {
    const fake = makeFakeLnurlPay({
      behaviour: { kind: "delayed_settlement", delayMs: 20, pr: "lnbc50n1delayedpay" },
      domain: "pay.example.com",
      user: "pos",
    });
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupLnurlPayCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlPayCallback(callbackReq(pHex, cHex, 5000), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pr: "lnbc50n1delayedpay", routes: [] });
    expect(replay.__taps.get(`${UID}:2`)?.status).toBe("completed");
  });

  it("characterization: every callback-step failure behaviour collapses to sanitized 500 Internal error", async () => {
    const fake = makeFakeLnurlPay({ domain: "pay.example.com", user: "pos" });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupLnurlPayCard();

    const failureKinds: FakeBehaviourKind[] = [
      "auth_failure",
      "insufficient_funds",
      "invalid_invoice",
      "expired_invoice",
      "payment_failure",
      "network_error",
      "duplicate_request",
      "malformed_body",
      "unknown_outcome",
    ];

    let counter = 2;
    for (const kind of failureKinds) {
      fake.setBehaviour({ kind, step: "callback" });
      const { pHex, cHex } = virtualTap(UID, counter++, keys.k1, keys.k2);
      const res = await handleLnurlPayCallback(callbackReq(pHex, cHex, 5000), env);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        status: "ERROR",
        reason: "Internal error",
        error: "Internal error",
        success: false,
      });
    }
  });

  it("characterization: metadata-step failure stops before callback fetch and returns 500 Internal error", async () => {
    const fake = makeFakeLnurlPay({
      behaviour: { kind: "malformed_body", step: "metadata", status: 200, rawBody: "not-json" },
      domain: "pay.example.com",
      user: "pos",
    });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupLnurlPayCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlPayCallback(callbackReq(pHex, cHex, 5000), env);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      status: "ERROR",
      reason: "Internal error",
      error: "Internal error",
      success: false,
    });
    expect(fake.requests).toHaveLength(1);
  });
});
