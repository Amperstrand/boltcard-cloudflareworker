/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env as cfEnv } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, it, expect, afterEach, vi } from "vitest";
import worker from "../../index.js";
import type { Env } from "../../types/core.js";
import { makeUid, deriveKeys, virtualTap } from "./helpers.js";

const CASHU_BACKEND = "https://cashu.example.com/boltcard";
const PROXY_BACKEND = "https://proxy.example.com/boltcard";

async function dispatch(path: string, init: RequestInit = {}): Promise<Response> {
  const execCtx = createExecutionContext();
  const req = new Request(`http://localhost${path}`, { redirect: "manual", ...init });
  const resp = await worker.fetch(req, cfEnv as unknown as Env, execCtx);
  await waitOnExecutionContext(execCtx);
  return resp;
}

async function setupActiveCard(uid: string, config: Record<string, unknown>) {
  const { k1, k2 } = deriveKeys(uid, 1);
  const id = (cfEnv as unknown as Env).CARD_REPLAY.idFromName(uid.toLowerCase());
  const stub = (cfEnv as unknown as Env).CARD_REPLAY.get(id);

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

describe("Cashu and proxy full-pipeline tap routing (FAULT-FINDING-5 regression)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("proxies a healthy Cashu card tap (real router -> handler -> fake upstream) to cashu.backend_url", async () => {
    const uid = makeUid();
    const { k1, k2, stub } = await setupActiveCard(uid, {
      K2: deriveKeys(uid, 1).k2,
      payment_method: "cashu",
      cashu: { backend_url: CASHU_BACKEND },
    });

    const upstreamCalls: Array<{ url: string; headers: Headers }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const req = input instanceof Request ? input : new Request(input);
      upstreamCalls.push({ url: req.url, headers: new Headers(req.headers) });
      return Response.json({
        tag: "withdrawRequest",
        callback: "https://cashu.example.com/cb",
        k1: "fresh-cashu-k1",
        minWithdrawable: 1000,
        maxWithdrawable: 50000,
        defaultDescription: "Cashu boltcard",
      });
    });

    const tap = virtualTap(uid, 2, k1, k2);
    const resp = await dispatch(`/?p=${tap.pHex}&c=${tap.cHex}`);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({
      tag: "withdrawRequest",
      callback: "https://cashu.example.com/cb",
      k1: "fresh-cashu-k1",
      maxWithdrawable: 50000,
    });

    expect(upstreamCalls).toHaveLength(1);
    const upstreamUrl = new URL(upstreamCalls[0]!.url);
    expect(`${upstreamUrl.origin}${upstreamUrl.pathname}`).toBe(CASHU_BACKEND);
    expect(upstreamUrl.searchParams.get("p")).toBe(tap.pHex);
    expect(upstreamUrl.searchParams.get("c")).toBe(tap.cHex);
    expect(upstreamCalls[0]!.headers.get("X-BoltCard-UID")).toBe(uid.toLowerCase());
    expect(upstreamCalls[0]!.headers.get("X-BoltCard-CMAC-Validated")).toBe("true");
    expect(upstreamCalls[0]!.headers.get("X-BoltCard-CMAC-Deferred")).toBe("false");

    const balResp = await stub.fetch(new Request("https://card-replay.internal/balance"));
    expect(await balResp.json()).toMatchObject({ balance: 0 });
  });

  it("routes a Cashu card without stored K2 (deterministic K2 fallback) to cashu.backend_url", async () => {
    const uid = makeUid();
    const { k1, k2 } = await setupActiveCard(uid, {
      payment_method: "cashu",
      cashu: { backend_url: CASHU_BACKEND },
    });

    const upstreamCalls: Array<{ url: string; headers: Headers }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const req = input instanceof Request ? input : new Request(input);
      upstreamCalls.push({ url: req.url, headers: new Headers(req.headers) });
      return Response.json({ tag: "withdrawRequest", callback: "https://cashu.example.com/cb", k1: "deferred-k1", minWithdrawable: 1000, maxWithdrawable: 10000 });
    });

    const tap = virtualTap(uid, 2, k1, k2);
    const resp = await dispatch(`/?p=${tap.pHex}&c=${tap.cHex}`);
    expect(resp.status).toBe(200);
    expect(upstreamCalls).toHaveLength(1);
    expect(upstreamCalls[0]!.url.startsWith(CASHU_BACKEND)).toBe(true);
    expect(upstreamCalls[0]!.headers.get("X-BoltCard-CMAC-Validated")).toBe("true");
  });

  it("routes a Cashu card to cashu.backend_url even if a stale proxy key is present", async () => {
    const uid = makeUid();
    const { k1, k2 } = await setupActiveCard(uid, {
      K2: deriveKeys(uid, 1).k2,
      payment_method: "cashu",
      cashu: { backend_url: CASHU_BACKEND },
      proxy: { baseurl: PROXY_BACKEND },
    });

    const upstreamUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const req = input instanceof Request ? input : new Request(input);
      upstreamUrls.push(req.url);
      return Response.json({ tag: "withdrawRequest", callback: "https://cashu.example.com/cb", k1: "cashu-only", minWithdrawable: 1000, maxWithdrawable: 25000 });
    });

    const tap = virtualTap(uid, 2, k1, k2);
    const resp = await dispatch(`/?p=${tap.pHex}&c=${tap.cHex}`);
    expect(resp.status).toBe(200);
    expect(upstreamUrls).toHaveLength(1);
    expect(upstreamUrls[0]!.startsWith(CASHU_BACKEND)).toBe(true);
  });

  it("preserves proxy card routing to proxy.baseurl identically", async () => {
    const uid = makeUid();
    const { k1, k2 } = await setupActiveCard(uid, {
      K2: deriveKeys(uid, 1).k2,
      payment_method: "proxy",
      proxy: { baseurl: PROXY_BACKEND },
    });

    const upstreamCalls: Array<{ url: string; headers: Headers }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const req = input instanceof Request ? input : new Request(input);
      upstreamCalls.push({ url: req.url, headers: new Headers(req.headers) });
      return Response.json({ tag: "withdrawRequest", callback: "https://proxy.example.com/cb", k1: "proxy-k1", minWithdrawable: 1000, maxWithdrawable: 40000 });
    });

    const tap = virtualTap(uid, 2, k1, k2);
    const resp = await dispatch(`/?p=${tap.pHex}&c=${tap.cHex}`);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({
      tag: "withdrawRequest",
      callback: "https://proxy.example.com/cb",
      k1: "proxy-k1",
      maxWithdrawable: 40000,
    });

    expect(upstreamCalls).toHaveLength(1);
    const upstreamUrl = new URL(upstreamCalls[0]!.url);
    expect(`${upstreamUrl.origin}${upstreamUrl.pathname}`).toBe(PROXY_BACKEND);
    expect(upstreamUrl.searchParams.get("p")).toBe(tap.pHex);
    expect(upstreamUrl.searchParams.get("c")).toBe(tap.cHex);
    expect(upstreamCalls[0]!.headers.get("X-BoltCard-UID")).toBe(uid.toLowerCase());
    expect(upstreamCalls[0]!.headers.get("X-BoltCard-CMAC-Validated")).toBe("true");
    expect(upstreamCalls[0]!.headers.get("X-BoltCard-CMAC-Deferred")).toBe("false");
  });
});
