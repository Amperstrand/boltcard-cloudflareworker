import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { handleProxy } from "../../handlers/proxyHandler.js";
import { FETCH_TIMEOUT_MS } from "../../utils/constants.js";
import { makeFakeProxy } from "./fakes/index.js";

const UID = "04b10000000006";
const BASEURL = "https://lnbits.example.com/boltcard/api/v1/lnurl/1";

describe("Proxy adapter timeout hardening (C3FR-7)", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
  });

  it("aborts a hanging proxy request after FETCH_TIMEOUT_MS and returns 500 Internal error", async () => {
    const fake = makeFakeProxy({ behaviour: { kind: "timeout", maxWaitMs: FETCH_TIMEOUT_MS * 10 } });
    globalThis.fetch = fake.fetch;

    const req = new Request("https://worker.example.com/?p=aabb&c=ccdd", { method: "GET" });
    const pending = handleProxy(req, UID, "aabb", "ccdd", BASEURL);

    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS + 1);

    const res = await pending;
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ status: "ERROR", reason: "Internal error" });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.hasSignal).toBe(true);
    expect(fake.requests[0]!.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the timeout timer when the proxy upstream answers within FETCH_TIMEOUT_MS", async () => {
    const fake = makeFakeProxy({ behaviour: { kind: "delayed_settlement", delayMs: 50 } });
    globalThis.fetch = fake.fetch;

    const req = new Request("https://worker.example.com/?p=aabb&c=ccdd", { method: "GET" });
    const pending = handleProxy(req, UID, "aabb", "ccdd", BASEURL);
    await vi.advanceTimersByTimeAsync(50);

    const res = await pending;
    expect(res.status).toBe(200);
    expect(fake.requests[0]!.hasSignal).toBe(true);
    expect(fake.requests[0]!.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts when the proxy upstream sends headers and then stalls the body stream", async () => {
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

    const req = new Request("https://worker.example.com/?p=aabb&c=ccdd", { method: "GET" });
    const pending = handleProxy(req, UID, "aabb", "ccdd", BASEURL);
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS + 1);

    const res = await pending;
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ status: "ERROR", reason: "Internal error" });
    expect(vi.getTimerCount()).toBe(0);
  });
});
