import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { handleBalanceCheck } from "../../handlers/balanceCheckHandler.js";
import { getDeterministicKeys } from "../../keygenerator.js";
import { FETCH_TIMEOUT_MS } from "../../utils/constants.js";
import { buildCardTestEnv, virtualTap } from "../testHelpers.js";
import type { ReplayNamespace } from "../replayNamespace.js";
import type { Env } from "../../types/core.js";
import { makeFakeCashu } from "./fakes/index.js";

const UID = "04b10000000007";
const ISSUER_KEY = "00000000000000000000000000000001";
const CASHU_URL = "https://lnforward.example.com/boltcard";

function setupCashuCard() {
  const env = buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, balance: 0 });
  const keys = getDeterministicKeys(UID, { ISSUER_KEY } as Env, 1);
  const replay = env.CARD_REPLAY as ReplayNamespace;
  replay.__cardConfigs.set(UID, {
    K2: keys.k2,
    payment_method: "cashu",
    cashu: { backend_url: CASHU_URL },
  });
  return { env, keys };
}

function balanceReq(pHex: string, cHex: string): Request {
  return new Request("https://worker.example.com/api/balance-check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ p: pHex, c: cHex }),
  });
}

describe("Cashu balance-check adapter timeout hardening (C3FR-7)", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
  });

  it("aborts a hanging Cashu balance check after FETCH_TIMEOUT_MS and returns 502", async () => {
    const fake = makeFakeCashu({ behaviour: { kind: "timeout", maxWaitMs: FETCH_TIMEOUT_MS * 10 } });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupCashuCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const pending = handleBalanceCheck(balanceReq(pHex, cHex), env);
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS + 1);

    const res = await pending;
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ status: "ERROR", reason: "Failed to reach Cashu backend" });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.hasSignal).toBe(true);
    expect(fake.requests[0]!.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the timeout timer when Cashu backend answers within FETCH_TIMEOUT_MS", async () => {
    const fake = makeFakeCashu({ behaviour: { kind: "delayed_settlement", delayMs: 50 }, balanceMsat: 25000 });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupCashuCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const pending = handleBalanceCheck(balanceReq(pHex, cHex), env);
    await vi.advanceTimersByTimeAsync(50);

    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, balance: 25000, source: "cashu" });
    expect(fake.requests[0]!.hasSignal).toBe(true);
    expect(fake.requests[0]!.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts when Cashu backend sends headers and then stalls the body stream", async () => {
    const stalledStream = new ReadableStream<Uint8Array>({
      start() {
        // Headers arrive immediately; body never closes.
      },
    });
    globalThis.fetch = (async () =>
      new Response(stalledStream, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;

    const { env, keys } = setupCashuCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const pending = handleBalanceCheck(balanceReq(pHex, cHex), env);
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS + 1);

    const res = await pending;
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ status: "ERROR", reason: "Failed to reach Cashu backend" });
    expect(vi.getTimerCount()).toBe(0);
  });
});
