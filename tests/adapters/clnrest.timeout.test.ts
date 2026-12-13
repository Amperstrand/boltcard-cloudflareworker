import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { handleLnurlpPayment } from "../../handlers/lnurlHandler.js";
import { getDeterministicKeys } from "../../keygenerator.js";
import { FETCH_TIMEOUT_MS } from "../../utils/constants.js";
import { buildCardTestEnv, virtualTap } from "../testHelpers.js";
import type { ReplayNamespace } from "../replayNamespace.js";
import type { Env } from "../../types/core.js";
import { makeFakeClnRest } from "./fakes/index.js";

const UID = "04b10000000005";
const ISSUER_KEY = "00000000000000000000000000000001";
const CLN_HOST = "https://cln.example.com:3010";
const CLN_RUNE = "synthetic-pay-only-rune-timeout";

function setupClnCard() {
  const env = buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, balance: 0 });
  const keys = getDeterministicKeys(UID, { ISSUER_KEY } as Env, 1);
  const replay = env.CARD_REPLAY as ReplayNamespace;
  replay.__cardConfigs.set(UID, {
    K2: keys.k2,
    payment_method: "clnrest",
    clnrest: { host: CLN_HOST, rune: CLN_RUNE },
  });
  return { env, keys, replay };
}

function callbackReq(pHex: string, cHex: string, pr: string): Request {
  return new Request(
    `https://worker.example.com/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&pr=${encodeURIComponent(pr)}`,
  );
}

describe("CLN REST adapter timeout hardening", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
  });

  it("aborts a hanging /v1/pay call after FETCH_TIMEOUT_MS, returns 500 Payment request failed, and records tap unknown", async () => {
    const fake = makeFakeClnRest({ behaviour: { kind: "timeout", maxWaitMs: FETCH_TIMEOUT_MS * 10 } });
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupClnCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const pending = handleLnurlpPayment(callbackReq(pHex, cHex, "lnbc10n1hang001"), env);

    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS + 1);

    const res = await pending;
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      status: "ERROR",
      reason: "Payment request failed",
    });

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.hasSignal).toBe(true);
    expect(fake.requests[0]!.aborted).toBe(true);
    expect(replay.__taps.get(`${UID}:2`)?.status).toBe("unknown");
  });

  it("clears the timeout timer when CLN REST answers within FETCH_TIMEOUT_MS", async () => {
    const fake = makeFakeClnRest({ behaviour: { kind: "delayed_settlement", delayMs: 50 } });
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupClnCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const pending = handleLnurlpPayment(callbackReq(pHex, cHex, "lnbc10n1fast001"), env);
    await vi.advanceTimersByTimeAsync(50);

    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "OK",
      message: "Payment processed successfully",
    });
    expect(fake.requests[0]!.hasSignal).toBe(true);
    expect(fake.requests[0]!.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(replay.__taps.get(`${UID}:2`)?.status).toBe("completed");
  });

  it("aborts when CLN REST sends headers and then stalls the body stream (C3FR-5)", async () => {
    const stalledStream = new ReadableStream<Uint8Array>({
      start() {
        // Headers arrive immediately; body never closes.
      },
    });
    globalThis.fetch = (async () =>
      new Response(stalledStream, {
        status: 201,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;

    const { env, keys, replay } = setupClnCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const pending = handleLnurlpPayment(callbackReq(pHex, cHex, "lnbc10n1stallbody001"), env);
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS + 1);

    const res = await pending;
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      status: "ERROR",
      reason: "Payment request failed",
    });
    expect(replay.__taps.get(`${UID}:2`)).toMatchObject({ status: "unknown", transmitted: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });
});
