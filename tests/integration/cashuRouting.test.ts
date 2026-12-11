import { env } from "cloudflare:workers";
import { describe, it, expect, afterEach, vi } from "vitest";
import { apiFetch, makeUid, deriveKeys, virtualTap } from "./helpers.js";

const CASHU_BACKEND = "https://cashu.example.com/boltcard";
const PROXY_BACKEND = "https://proxy.example.com/boltcard";

interface UpstreamCall {
  url: string;
  headers: Headers;
}

function mockUpstream(body: Record<string, unknown>): UpstreamCall[] {
  const calls: UpstreamCall[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
    const req = input instanceof Request ? input : new Request(input);
    calls.push({ url: req.url, headers: new Headers(req.headers) });
    return Response.json(body);
  });
  return calls;
}

async function activateCardWithConfig(uid: string, config: Record<string, unknown>) {
  const { k1, k2 } = deriveKeys(uid, 1);
  const stub = env.CARD_REPLAY.get(env.CARD_REPLAY.idFromName(uid.toLowerCase()));

  const deliver = await stub.fetch(new Request("https://card-replay.internal/deliver-keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  }));
  expect(deliver.status).toBe(200);

  const activate = await stub.fetch(new Request("https://card-replay.internal/activate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ active_version: 1 }),
  }));
  expect(activate.status).toBe(200);

  const setCfg = await stub.fetch(new Request("https://card-replay.internal/set-config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  }));
  expect(setCfg.status).toBe(200);

  return { k1, k2, stub };
}

function expectRelayedTo(calls: UpstreamCall[], backend: string, pHex: string, cHex: string, uid: string) {
  expect(calls).toHaveLength(1);
  const upstreamUrl = new URL(calls[0]!.url);
  expect(`${upstreamUrl.origin}${upstreamUrl.pathname}`).toBe(backend);
  expect(upstreamUrl.searchParams.get("p")).toBe(pHex);
  expect(upstreamUrl.searchParams.get("c")).toBe(cHex);
  expect(calls[0]!.headers.get("X-BoltCard-UID")).toBe(uid.toLowerCase());
  expect(calls[0]!.headers.get("X-BoltCard-CMAC-Validated")).toBe("true");
  expect(calls[0]!.headers.get("X-BoltCard-CMAC-Deferred")).toBe("false");
}

describe("Cashu and proxy full-pipeline tap routing (FAULT-FINDING-5 regression)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("proxies a healthy Cashu card tap (real router -> handler -> fake upstream) to cashu.backend_url", async () => {
    const uid = makeUid();
    const { k1, k2, stub } = await activateCardWithConfig(uid, {
      K2: deriveKeys(uid, 1).k2,
      payment_method: "cashu",
      cashu: { backend_url: CASHU_BACKEND },
    });

    const upstreamCalls = mockUpstream({
      tag: "withdrawRequest",
      callback: "https://cashu.example.com/cb",
      k1: "fresh-cashu-k1",
      minWithdrawable: 1000,
      maxWithdrawable: 50000,
      defaultDescription: "Cashu boltcard",
    });

    const tap = virtualTap(uid, 2, k1, k2);
    const resp = await apiFetch(`/?p=${tap.pHex}&c=${tap.cHex}`);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({
      tag: "withdrawRequest",
      callback: "https://cashu.example.com/cb",
      k1: "fresh-cashu-k1",
      maxWithdrawable: 50000,
    });
    expectRelayedTo(upstreamCalls, CASHU_BACKEND, tap.pHex, tap.cHex, uid);

    const balResp = await stub.fetch(new Request("https://card-replay.internal/balance"));
    expect(await balResp.json()).toMatchObject({ balance: 0 });
  });

  it("routes a Cashu card without stored K2 (deterministic K2 fallback) to cashu.backend_url", async () => {
    const uid = makeUid();
    const { k1, k2 } = await activateCardWithConfig(uid, {
      payment_method: "cashu",
      cashu: { backend_url: CASHU_BACKEND },
    });

    const upstreamCalls = mockUpstream({
      tag: "withdrawRequest",
      callback: "https://cashu.example.com/cb",
      k1: "deterministic-k2",
      minWithdrawable: 1000,
      maxWithdrawable: 10000,
    });

    const tap = virtualTap(uid, 2, k1, k2);
    const resp = await apiFetch(`/?p=${tap.pHex}&c=${tap.cHex}`);
    expect(resp.status).toBe(200);
    expectRelayedTo(upstreamCalls, CASHU_BACKEND, tap.pHex, tap.cHex, uid);
  });

  it("routes a Cashu card to cashu.backend_url even if a stale proxy key is present", async () => {
    const uid = makeUid();
    const { k1, k2 } = await activateCardWithConfig(uid, {
      K2: deriveKeys(uid, 1).k2,
      payment_method: "cashu",
      cashu: { backend_url: CASHU_BACKEND },
      proxy: { baseurl: PROXY_BACKEND },
    });

    const upstreamCalls = mockUpstream({
      tag: "withdrawRequest",
      callback: "https://cashu.example.com/cb",
      k1: "cashu-only",
      minWithdrawable: 1000,
      maxWithdrawable: 25000,
    });

    const tap = virtualTap(uid, 2, k1, k2);
    const resp = await apiFetch(`/?p=${tap.pHex}&c=${tap.cHex}`);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({ callback: "https://cashu.example.com/cb" });
    expectRelayedTo(upstreamCalls, CASHU_BACKEND, tap.pHex, tap.cHex, uid);
  });

  it("preserves proxy card routing to proxy.baseurl identically", async () => {
    const uid = makeUid();
    const { k1, k2 } = await activateCardWithConfig(uid, {
      K2: deriveKeys(uid, 1).k2,
      payment_method: "proxy",
      proxy: { baseurl: PROXY_BACKEND },
    });

    const upstreamCalls = mockUpstream({
      tag: "withdrawRequest",
      callback: "https://proxy.example.com/cb",
      k1: "proxy-k1",
      minWithdrawable: 1000,
      maxWithdrawable: 40000,
    });

    const tap = virtualTap(uid, 2, k1, k2);
    const resp = await apiFetch(`/?p=${tap.pHex}&c=${tap.cHex}`);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({
      tag: "withdrawRequest",
      callback: "https://proxy.example.com/cb",
      k1: "proxy-k1",
      maxWithdrawable: 40000,
    });
    expectRelayedTo(upstreamCalls, PROXY_BACKEND, tap.pHex, tap.cHex, uid);
  });
});
