import { afterEach, describe, expect, it, vi } from "vitest";
import { handleLnurlpPayment } from "../handlers/lnurlHandler.js";
import { getDeterministicKeys } from "../keygenerator.js";
import { virtualTap, buildCardTestEnv } from "./testHelpers.js";
import { logger } from "../utils/logger.js";
import type { Env } from "../types/core.js";
import type { ReplayNamespace } from "./replayNamespace.js";

// Settlement record (FAULT-FINDING-3, docs/engineering-campaign/evidence/C/
// PAYMENT-INTENTS.md §2). What is durably recorded for a tap follows the
// backend's own answer:
//
//   completed  the backend confirmed the payment
//   failed     the request was never handed off, or the backend refused it
//   unknown    the request was sent and no usable answer came back
//
// `transmitted` is written BEFORE the outbound call, so a row that says
// "sent, no outcome" is never confused with one that says "nothing sent".
// The wallet-facing replies are exactly what they were before this existed.

const UID = "04a39493cc8680";
const ISSUER_KEY = "00000000000000000000000000000001";
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

function buildEnv(balance = 0): Env {
  return buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, balance });
}

function clnEnv(balance = 0): Env {
  const env = buildEnv(balance);
  (env.CARD_REPLAY as unknown as ReplayNamespace).__cardConfigs.set(UID, {
    K2: getDeterministicKeys(UID, env, 1).k2,
    payment_method: "clnrest",
    clnrest: { host: "https://cln.example.com", rune: "test-rune" },
  });
  return env;
}

function tapRow(env: Env, counter: number): { status: string; transmitted?: number | null } | undefined {
  return (env.CARD_REPLAY as unknown as ReplayNamespace).__taps.get(`${UID}:${counter}`);
}

function callbackUrl(pHex: string, cHex: string, params: Record<string, string | number> = {}): string {
  const url = new URL(`https://test.local/boltcards/api/v1/lnurl/cb/${pHex}`);
  url.searchParams.set("k1", cHex);
  if (params.pr) url.searchParams.set("pr", String(params.pr));
  if (params.amount) url.searchParams.set("amount", String(params.amount));
  return url.toString();
}

/** Sends one withdrawal callback for `counter`, with `fetch` replaced by `impl`. */
async function callback(env: Env, counter: number, impl: () => Promise<Response>, params: Record<string, string | number> = { pr: "lnbc10n1test" }): Promise<Response> {
  const fetchMock = vi.fn().mockImplementation(impl);
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const keys = getDeterministicKeys(UID, env, 1);
  const { pHex, cHex } = virtualTap(UID, counter, keys.k1, keys.k2);
  return handleLnurlpPayment(new Request(callbackUrl(pHex, cHex, params)), env);
}

const retry = async (env: Env, counter: number): Promise<Response> => {
  const keys = getDeterministicKeys(UID, env, 1);
  const { pHex, cHex } = virtualTap(UID, counter, keys.k1, keys.k2);
  return handleLnurlpPayment(new Request(callbackUrl(pHex, cHex, { pr: "lnbc10n1test" })), env);
};

const json = async (res: Response): Promise<Record<string, unknown>> => (await res.json()) as Record<string, unknown>;

describe("settlement record — CLN REST", () => {
  it("the node confirms the payment: completed, transmitted", async () => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => Response.json({ status: "complete" }, { status: 201 }));
    expect(res.status).toBe(200);
    expect(tapRow(env, 2)).toMatchObject({ status: "completed", transmitted: 1 });
  });

  it("the node refuses the payment: failed (transmitted), wallet reply unchanged", async () => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => Response.json({ code: 203, message: "Invoice expired" }, { status: 500 }));
    expect(res.status).toBe(500);
    expect(await json(res)).toEqual({ status: "ERROR", reason: "Payment failed with status 500" });
    expect(tapRow(env, 2)).toMatchObject({ status: "failed", transmitted: 1 });
  });

  it("the node accepts but the payment is still pending: unknown, wallet reply unchanged, retry 409", async () => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => Response.json({ status: "pending" }, { status: 201 }));
    expect(res.status).toBe(202);
    expect(await json(res)).toEqual({ status: "ERROR", reason: "Payment not completed" });
    expect(tapRow(env, 2)).toMatchObject({ status: "unknown", transmitted: 1 });
    expect((await retry(env, 2)).status).toBe(409);
    expect(tapRow(env, 2)).toMatchObject({ status: "unknown", transmitted: 1 });
  });

  it("the node answers 201 with an unreadable body: unknown, wallet reply unchanged", async () => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => new Response("{{{truncated-non-json", { status: 201 }));
    expect(res.status).toBe(500);
    expect(await json(res)).toEqual({ status: "ERROR", reason: "Payment request failed" });
    expect(tapRow(env, 2)).toMatchObject({ status: "unknown", transmitted: 1 });
  });

  it("the network fails after the request was sent: unknown — the Worker does not claim to know more", async () => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => {
      throw new TypeError("fetch failed");
    });
    expect(res.status).toBe(500);
    expect(await json(res)).toEqual({ status: "ERROR", reason: "Payment request failed" });
    expect(tapRow(env, 2)).toMatchObject({ status: "unknown", transmitted: 1 });
  });

  it("any fetch rejection defaults to unknown (e.g. workerd Error 'Network connection lost', non-TypeError)", async () => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => {
      throw new Error("Network connection lost");
    });
    expect(res.status).toBe(500);
    expect(await json(res)).toEqual({ status: "ERROR", reason: "Payment request failed" });
    expect(tapRow(env, 2)).toMatchObject({ status: "unknown", transmitted: 1 });
  });

  it("an AbortError/TimeoutError rejection from the runtime is recorded unknown even if our controller did not abort", async () => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    expect(res.status).toBe(500);
    expect(await json(res)).toEqual({ status: "ERROR", reason: "Payment request failed" });
    expect(tapRow(env, 2)).toMatchObject({ status: "unknown", transmitted: 1 });
  });

  it("a non-201 with an unreadable body keeps the reply it always produced and is a refusal", async () => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => new Response("<html>bad gateway</html>", { status: 502 }));
    expect(res.status).toBe(500);
    expect(await json(res)).toEqual({ status: "ERROR", reason: "Payment request failed" });
    expect(tapRow(env, 2)).toMatchObject({ status: "failed", transmitted: 1 });
  });

  it("a non-201 2xx (202 pending) is unknown, marker set, wallet reply unchanged", async () => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => Response.json({ status: "pending" }, { status: 202 }));
    expect(res.status).toBe(202);
    expect(await json(res)).toEqual({ status: "ERROR", reason: "Payment failed with status 202" });
    expect(tapRow(env, 2)).toMatchObject({ status: "unknown", transmitted: 1 });
  });

  it("a non-201 2xx with an unreadable body is unknown, marker set, wallet reply unchanged", async () => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => new Response("accepted", { status: 202 }));
    expect(res.status).toBe(500);
    expect(await json(res)).toEqual({ status: "ERROR", reason: "Payment request failed" });
    expect(tapRow(env, 2)).toMatchObject({ status: "unknown", transmitted: 1 });
  });

  it("a non-201 2xx whose body positively reports failure stays failed", async () => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => Response.json({ status: "failed" }, { status: 202 }));
    expect(res.status).toBe(202);
    expect(await json(res)).toEqual({ status: "ERROR", reason: "Payment failed with status 202" });
    expect(tapRow(env, 2)).toMatchObject({ status: "failed", transmitted: 1 });
  });

  it("the marker cannot be written: the payment is NOT sent, the tap is failed and untransmitted", async () => {
    const env = clnEnv();
    const origGet = env.CARD_REPLAY.get.bind(env.CARD_REPLAY);
    (env as unknown as { CARD_REPLAY: { get: unknown } }).CARD_REPLAY.get = (id: DurableObjectId) => {
      const stub = origGet(id);
      const origFetch = stub.fetch.bind(stub);
      return {
        fetch: async (request: Request) => {
          if (new URL(request.url).pathname === "/mark-transmitted") {
            return Response.json({ reason: "Storage error" }, { status: 500 });
          }
          return origFetch(request);
        },
      } as unknown as DurableObjectStub;
    };
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const res = await callback(env, 2, async () => Response.json({ status: "complete" }, { status: 201 }));
    expect(res.status).toBe(500);
    expect(((await json(res)) as { error?: string }).error).toBe("Replay protection unavailable");
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(tapRow(env, 2)).toMatchObject({ status: "failed" });
    expect(tapRow(env, 2)!.transmitted).toBeFalsy();
  });

  it("when /mark-transmitted answers 200 {updated:false}, fails closed and does NOT call the node", async () => {
    const env = clnEnv();
    const origGet = env.CARD_REPLAY.get.bind(env.CARD_REPLAY);
    (env as unknown as { CARD_REPLAY: { get: unknown } }).CARD_REPLAY.get = (id: DurableObjectId) => {
      const stub = origGet(id);
      const origFetch = stub.fetch.bind(stub);
      return {
        fetch: async (request: Request) => {
          if (new URL(request.url).pathname === "/mark-transmitted") {
            return Response.json({ updated: false }, { status: 200 });
          }
          return origFetch(request);
        },
      } as unknown as DurableObjectStub;
    };

    const res = await callback(env, 2, async () => Response.json({ status: "complete" }, { status: 201 }));
    expect(res.status).toBe(500);
    expect(((await json(res)) as { error?: string }).error).toBe("Replay protection unavailable");
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(tapRow(env, 2)).toMatchObject({ status: "failed" });
    expect(tapRow(env, 2)!.transmitted).toBeFalsy();
  });

  it("when the tap row is absent at /mark-transmitted, DO answers 404 and the node is NOT called", async () => {
    const env = clnEnv();
    const replay = env.CARD_REPLAY as unknown as ReplayNamespace;
    const origGet = env.CARD_REPLAY.get.bind(env.CARD_REPLAY);
    let markStatus = 0;
    (env as unknown as { CARD_REPLAY: { get: unknown } }).CARD_REPLAY.get = (id: DurableObjectId) => {
      const stub = origGet(id);
      const origFetch = stub.fetch.bind(stub);
      return {
        fetch: async (request: Request) => {
          if (new URL(request.url).pathname === "/mark-transmitted") {
            replay.__taps.delete(`${UID}:2`);
            const res = await origFetch(request);
            markStatus = res.status;
            return res;
          }
          return origFetch(request);
        },
      } as unknown as DurableObjectStub;
    };

    const res = await callback(env, 2, async () => Response.json({ status: "complete" }, { status: 201 }));
    expect(markStatus).toBe(404);
    expect(res.status).toBe(500);
    expect(((await json(res)) as { error?: string }).error).toBe("Replay protection unavailable");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe("settlement record — fakewallet", () => {
  it("nothing is transmitted and the outcome is known", async () => {
    const env = buildEnv(1000);
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const res = await callback(env, 2, async () => Response.json({ status: "complete" }, { status: 201 }), { amount: 10 });
    expect(res.status).toBe(200);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(tapRow(env, 2)).toMatchObject({ status: "completed" });
    expect(tapRow(env, 2)!.transmitted).toBeFalsy();

    // The settlement log carries the amount in msat (was: rounded to a sat multiple).
    expect(info).toHaveBeenCalledWith("Fakewallet payment processed", expect.objectContaining({ amountMsat: 10, balance: 990 }));
    info.mockRestore();
  });

  it("a refused internal payment is failed, with nothing transmitted", async () => {
    const env = buildEnv(5);
    const res = await callback(env, 2, async () => Response.json({ status: "complete" }, { status: 201 }), { amount: 10 });
    expect(res.status).toBe(402);
    expect(tapRow(env, 2)).toMatchObject({ status: "failed" });
    expect(tapRow(env, 2)!.transmitted).toBeFalsy();
  });
});
