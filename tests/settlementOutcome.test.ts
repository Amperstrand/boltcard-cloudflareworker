import { afterEach, describe, expect, it, vi } from "vitest";
import { handleLnurlpPayment } from "../handlers/lnurlHandler.js";
import { getDeterministicKeys } from "../keygenerator.js";
import { virtualTap, buildCardTestEnv } from "./testHelpers.js";
import { makeFakeClnRest } from "./adapters/fakes/index.js";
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

  it("a 500 with an unreadable body keeps the reply it always produced and is recorded unknown", async () => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => new Response("<html>internal error</html>", { status: 500 }));
    expect(res.status).toBe(500);
    expect(await json(res)).toEqual({ status: "ERROR", reason: "Payment request failed" });
    expect(tapRow(env, 2)).toMatchObject({ status: "unknown", transmitted: 1 });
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

  // B3 duplicate debit: CLN answers a repeated `pay` for an already-settled
  // bolt11 with `201 complete` immediately and does not pay again
  // (doc/pay.7.md:18). Left alone, a fresh-counter tap carrying that invoice
  // became a second debit for one real payment.
  describe("an invoice this card already settled", () => {
    const SETTLED = "lnbc10n1alreadysettled0001";

    /** One successful payment of `SETTLED` on counter 2; the fake node is left in place. */
    async function settleOnce(env: Env) {
      const fake = makeFakeClnRest({ behaviour: "success" });
      globalThis.fetch = fake.fetch;
      const keys = getDeterministicKeys(UID, env, 1);
      const tap = virtualTap(UID, 2, keys.k1, keys.k2);
      expect((await handleLnurlpPayment(new Request(callbackUrl(tap.pHex, tap.cHex, { pr: SETTLED })), env)).status).toBe(200);
      expect(tapRow(env, 2)).toMatchObject({ status: "completed", transmitted: 1 });
      return fake;
    }

    async function freshTap(env: Env, counter: number, pr: string): Promise<Response> {
      const keys = getDeterministicKeys(UID, env, 1);
      const tap = virtualTap(UID, counter, keys.k1, keys.k2);
      return handleLnurlpPayment(new Request(callbackUrl(tap.pHex, tap.cHex, { pr })), env);
    }

    it("a fresh-counter tap with the settled invoice is refused 409: the node is not called, nothing is transmitted, the tap is not completed", async () => {
      const env = clnEnv();
      const fake = await settleOnce(env);
      // What the node would answer if it were asked: `201 complete`, again.
      fake.setBehaviour({ kind: "duplicate_request", duplicateMode: "idempotent_success" });

      const dup = await freshTap(env, 3, SETTLED);
      expect(dup.status).toBe(409);
      expect(await json(dup)).toEqual({ status: "ERROR", reason: "Invoice already settled" });
      expect(fake.requests).toHaveLength(1);
      expect(tapRow(env, 3)).toMatchObject({ status: "failed" });
      expect(tapRow(env, 3)!.transmitted).toBeFalsy();

      // The refused tap replays like any other claimed tap.
      expect((await freshTap(env, 3, SETTLED)).status).toBe(409);
      expect(fake.requests).toHaveLength(1);
    });

    it("the invoice is compared case-insensitively (bech32)", async () => {
      const env = clnEnv();
      const fake = await settleOnce(env);

      const dup = await freshTap(env, 3, SETTLED.toUpperCase());
      expect(dup.status).toBe(409);
      expect(fake.requests).toHaveLength(1);
      expect(tapRow(env, 3)).toMatchObject({ status: "failed" });
    });

    it("a different invoice on a fresh counter is paid normally", async () => {
      const env = clnEnv();
      const fake = await settleOnce(env);

      expect((await freshTap(env, 3, "lnbc10n1anotherinvoice0001")).status).toBe(200);
      expect(fake.requests).toHaveLength(2);
      expect(tapRow(env, 3)).toMatchObject({ status: "completed", transmitted: 1 });
    });

    it("an invoice whose earlier tap failed is sent again — that is a retry, not a duplicate", async () => {
      const env = clnEnv();
      const fake = makeFakeClnRest({ behaviour: { kind: "payment_failure" } });
      globalThis.fetch = fake.fetch;
      expect((await freshTap(env, 2, SETTLED)).status).toBe(500);
      expect(tapRow(env, 2)).toMatchObject({ status: "failed", transmitted: 1 });

      fake.setBehaviour("success");
      expect((await freshTap(env, 3, SETTLED)).status).toBe(200);
      expect(fake.requests).toHaveLength(2);
      expect(tapRow(env, 3)).toMatchObject({ status: "completed", transmitted: 1 });
    });

    it("an invoice whose earlier attempt ended unknown is still sent — only a completed tap marks an invoice settled", async () => {
      const env = clnEnv();
      globalThis.fetch = vi.fn().mockRejectedValueOnce(new TypeError("fetch failed")) as unknown as typeof fetch;
      expect((await freshTap(env, 2, SETTLED)).status).toBe(500);
      expect(tapRow(env, 2)).toMatchObject({ status: "unknown", transmitted: 1 });

      const fake = makeFakeClnRest({ behaviour: "success" });
      globalThis.fetch = fake.fetch;
      expect((await freshTap(env, 3, SETTLED)).status).toBe(200);
      expect(fake.requests).toHaveLength(1);
      expect(tapRow(env, 3)).toMatchObject({ status: "completed", transmitted: 1 });
    });

    it("when the settled-invoice lookup itself fails, nothing is sent", async () => {
      const env = clnEnv();
      const origGet = env.CARD_REPLAY.get.bind(env.CARD_REPLAY);
      (env as unknown as { CARD_REPLAY: { get: unknown } }).CARD_REPLAY.get = (id: DurableObjectId) => {
        const stub = origGet(id);
        const origFetch = stub.fetch.bind(stub);
        return {
          fetch: async (request: Request) =>
            new URL(request.url).pathname === "/find-settled-invoice"
              ? Response.json({ error: "lookup unavailable" }, { status: 500 })
              : origFetch(request),
        } as unknown as DurableObjectStub;
      };
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const res = await freshTap(env, 2, SETTLED);
      expect(res.status).toBe(500);
      expect(((await json(res)) as { error?: string }).error).toBe("Replay protection unavailable");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(tapRow(env, 2)).toMatchObject({ status: "failed" });
      expect(tapRow(env, 2)!.transmitted).toBeFalsy();
    });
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

// Review of C3f, L4, and of the orchestrator's follow-ups, M1 and L3: one
// pre-send failure the Worker can prove. The node address must be an http(s)
// URL without credentials; anything else is refused before anything is looked
// up or marked, and it is recorded `failed`, not `unknown`. `host:port`, the
// likeliest typo, parses as a URL whose scheme is the host, so "it parses" is
// not a check.
describe("settlement record — the CLN REST node address", () => {
  function envWithHost(host: string): Env {
    const env = buildEnv();
    (env.CARD_REPLAY as unknown as ReplayNamespace).__cardConfigs.set(UID, {
      K2: getDeterministicKeys(UID, env, 1).k2,
      payment_method: "clnrest",
      clnrest: { host, rune: "test-rune" },
    });
    return env;
  }

  it.each([
    "not a url",
    "localhost:3010",
    "cln.example.com:3010",
    "ftp://cln.example.com",
    "unix:///run/cln/rest.sock",
    "https://user:synthetic-password@cln.example.com",
    // A node address is a base URL: a query or a fragment would be sent as part
    // of the path (review ORCH-URL, L2).
    "https://cln.example.com/node?token=synthetic-token",
    "https://cln.example.com#fragment",
    // A bare delimiter reads as an empty query or fragment, which is none: the
    // pay path would be appended into it (review ORCH-REQ, M1).
    "https://cln.example.com#",
    "https://cln.example.com?",
  ])("refuses %j as failed before the marker is written; nothing is sent", async (host) => {
    const env = envWithHost(host);
    const res = await callback(env, 2, async () => Response.json({ status: "complete" }, { status: 201 }));
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ status: "ERROR", reason: "Invalid CLN REST configuration" });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(tapRow(env, 2)).toMatchObject({ status: "failed" });
    expect(tapRow(env, 2)!.transmitted).toBeFalsy();
  });

  // The request the node receives, written out: an accepted address is one
  // thing, the exact URL another (review ORCH-REQ, L1 and L2). A trailing slash
  // is dropped, so the pay path lands where the node routes it.
  it.each([
    ["https://cln.example.com", "https://cln.example.com/v1/pay"],
    ["http://cln.example.com:3010", "http://cln.example.com:3010/v1/pay"],
    ["https://cln.example.com:3010/node", "https://cln.example.com:3010/node/v1/pay"],
    ["https://[::1]:3010", "https://[::1]:3010/v1/pay"],
    ["HTTPS://CLN.EXAMPLE.COM", "https://cln.example.com/v1/pay"],
    ["https://cln.example.com/", "https://cln.example.com/v1/pay"],
    ["https://cln.example.com//", "https://cln.example.com/v1/pay"],
    // A trailing space used to pass the check and break the request (review
    // ORCH-URL, M1); the request is built from the parsed address now, so the
    // address is accepted and the request is well formed.
    ["https://cln.example.com ", "https://cln.example.com/v1/pay"],
  ])("accepts %j and sends the pay call to exactly %j", async (host, expectedHref) => {
    const env = envWithHost(host);
    const fetchMock = vi.fn().mockImplementation(async () => Response.json({ status: "complete" }, { status: 201 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const keys = getDeterministicKeys(UID, env, 1);
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const res = await handleLnurlpPayment(new Request(callbackUrl(pHex, cHex, { pr: "lnbc10n1test" })), env);
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toBe(expectedHref);
    expect(tapRow(env, 2)).toMatchObject({ status: "completed" });
  });

  function recordLogLines(): string[] {
    const lines: string[] = [];
    for (const level of ["info", "warn", "error"] as const) {
      vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
        lines.push(JSON.stringify(args));
      });
    }
    return lines;
  }

  it("the log line that names the node is emitted for an accepted address and carries its origin only", async () => {
    const lines = recordLogLines();
    // A path is accepted, so the request reaches the node and the line is
    // written; it must not repeat the path.
    const env = envWithHost("https://cln.example.com:3010/node");
    const res = await callback(env, 2, async () => Response.json({ status: "complete" }, { status: 201 }));
    expect(res.status).toBe(200);
    const emitted = lines.find((l) => l.includes("Calling CLN REST pay endpoint"));
    expect(emitted, "the line is written for an accepted address").toBeDefined();
    expect(emitted).toContain("https://cln.example.com:3010");
    expect(emitted).not.toContain("/node");
  });

  it.each([
    ["https://cln.example.com:3010/node", "Failed to parse URL from https://cln.example.com:3010/node/v1/pay"],
    ["http://cln.example.com:3010/node", "Invalid URL: http://cln.example.com:3010/node/v1/pay"],
    // The runtime could quote the request without its scheme.
    ["https://cln.example.com:3010/node", "Invalid URL: cln.example.com:3010/node/v1/pay"],
    // Or name the node and another path (a connect or proxy failure): the
    // node itself must not survive (review ORCH-PAY, L2).
    ["https://cln.example.com:3010/node", "connect cln.example.com:3010/other refused"],
  ])("a rejection message that quotes the request of %j never reaches the log as it came", async (host, message) => {
    const lines = recordLogLines();
    const env = envWithHost(host);
    const res = await callback(env, 2, async () => {
      throw new TypeError(message);
    });
    expect(res.status).toBe(500);
    expect(tapRow(env, 2)).toMatchObject({ status: "unknown" });
    expect(lines.join("\n")).not.toContain("/node/v1/pay");
    expect(lines.join("\n")).toContain("<url>");
    // The failure line itself names no node: the line that carries the origin
    // by design is the other one.
    const failure = lines.find((l) => l.includes("CLN REST pay request failed"));
    expect(failure, "the failure line is written").toBeDefined();
    expect(failure).not.toContain("cln.example.com:3010");
  });
});

describe("CLN REST redirect refusal (C3FR-12)", () => {
  it("passes redirect: 'manual' on the outbound /v1/pay call so the Rune header is never forwarded", async () => {
    const fake = makeFakeClnRest({ behaviour: "success" });
    globalThis.fetch = fake.fetch;
    const env = clnEnv();
    const keys = getDeterministicKeys(UID, env, 1);
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlpPayment(new Request(callbackUrl(pHex, cHex, { pr: "lnbc10n1redir001" })), env);
    expect(res.status).toBe(200);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.redirect).toBe("manual");
  });

  it.each([301, 302, 307, 308])("treats a %i redirect as no answer from the node: 500 Payment request failed, tap unknown with marker kept", async (status) => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => new Response(null, { status, headers: { Location: "https://other.example.com/v1/pay" } }));
    expect(res.status).toBe(500);
    expect(await json(res)).toEqual({ status: "ERROR", reason: "Payment request failed" });
    expect(tapRow(env, 2)).toMatchObject({ status: "unknown", transmitted: 1 });
  });
});

describe("CLN REST non-2xx outcome classification (C3FR-4)", () => {
  it.each([500, 502, 503, 504, 520, 522, 524])("records %i with an HTML body as unknown with marker kept", async (status) => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => new Response("<html>Gateway error</html>", { status }));
    expect(res.status).toBe(500);
    expect(await json(res)).toEqual({ status: "ERROR", reason: "Payment request failed" });
    expect(tapRow(env, 2)).toMatchObject({ status: "unknown", transmitted: 1 });
  });

  it("records a 502 whose body is API-gateway JSON without a numeric code as unknown with marker kept", async () => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => Response.json({ message: "Bad Gateway" }, { status: 502 }));
    expect(res.status).toBe(502);
    expect(await json(res)).toEqual({ status: "ERROR", reason: "Payment failed with status 502" });
    expect(tapRow(env, 2)).toMatchObject({ status: "unknown", transmitted: 1 });
  });

  it.each([
    ["non-numeric code", 500, { code: "205", message: "No route" }],
    ["missing string message", 500, { code: 205 }],
    ["JSON array", 502, ["bad gateway"]],
    ["JSON primitive", 500, "internal error"],
  ])("records non-2xx JSON body (%s) that is not a CLN JSON-RPC error object as unknown", async (_label, status, body) => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => Response.json(body, { status }));
    expect(res.status).toBe(status);
    expect(await json(res)).toEqual({ status: "ERROR", reason: `Payment failed with status ${status}` });
    expect(tapRow(env, 2)).toMatchObject({ status: "unknown", transmitted: 1 });
  });

  it.each([
    [500, { code: 205, message: "No route" }],
    [401, { code: 1502, message: "Rune is not valid" }],
  ])("still records the node's own %i JSON-RPC error refusal as failed", async (status, body) => {
    const env = clnEnv();
    const res = await callback(env, 2, async () => Response.json(body, { status }));
    expect(res.status).toBe(status);
    expect(await json(res)).toEqual({ status: "ERROR", reason: `Payment failed with status ${status}` });
    expect(tapRow(env, 2)).toMatchObject({ status: "failed", transmitted: 1 });
  });
});
