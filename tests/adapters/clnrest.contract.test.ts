import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { handleLnurlpPayment } from "../../handlers/lnurlHandler.js";
import { getDeterministicKeys } from "../../keygenerator.js";
import { FETCH_TIMEOUT_MS } from "../../utils/constants.js";
import { buildCardTestEnv, virtualTap } from "../testHelpers.js";
import type { ReplayNamespace } from "../replayNamespace.js";
import type { CardConfig, Env } from "../../types/core.js";
import { makeFakeClnRest } from "./fakes/index.js";

const UID = "04b10000000001";
const ISSUER_KEY = "00000000000000000000000000000001";
const CLN_HOST = "https://cln.example.com:3010";
const CLN_RUNE = "synthetic-pay-only-rune-0001";
const SYNTHETIC_BOLT11 = "lnbc10n1syntheticcontractinvoice0001";

function callbackReq(pHex: string, cHex: string, pr = SYNTHETIC_BOLT11): Request {
  const url = new URL(`https://worker.example.com/boltcards/api/v1/lnurl/cb/${pHex}`);
  url.searchParams.set("k1", cHex);
  url.searchParams.set("pr", pr);
  return new Request(url.toString());
}

function setupClnCard(overrides: Partial<CardConfig> = {}) {
  const env = buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, balance: 0 });
  const keys = getDeterministicKeys(UID, { ISSUER_KEY } as Env, 1);
  const replay = env.CARD_REPLAY as ReplayNamespace;
  replay.__cardConfigs.set(UID, {
    K2: keys.k2,
    payment_method: "clnrest",
    clnrest: {
      protocol: "http",
      host: CLN_HOST,
      port: 9999,
      rune: CLN_RUNE,
    },
    ...overrides,
  });
  return { env, keys, replay };
}

describe("CLN REST adapter contract (cln-pin-26.06.8 plugins/rest-plugin)", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("pins exact outbound request shape: POST {host}/v1/pay with Rune header and JSON {bolt11, retry_for}, ignoring unused protocol/port config fields", async () => {
    const fake = makeFakeClnRest({ behaviour: "success", expectedRune: CLN_RUNE });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupClnCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlpPayment(callbackReq(pHex, cHex), env);
    expect(res.status).toBe(200);

    expect(fake.requests).toHaveLength(1);
    const req = fake.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe(`${CLN_HOST}/v1/pay`);
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.headers["rune"]).toBe(CLN_RUNE);
    expect(JSON.parse(req.body!)).toEqual({ bolt11: SYNTHETIC_BOLT11, retry_for: 8 });
  });

  it("sends retry_for just under FETCH_TIMEOUT_MS, so the node stops retrying before the Worker stops waiting (doc/pay.7.md:29; the node's default is 60)", async () => {
    const fake = makeFakeClnRest({ behaviour: "success" });
    globalThis.fetch = fake.fetch;
    const { env, keys } = setupClnCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    await handleLnurlpPayment(callbackReq(pHex, cHex), env);

    const body = JSON.parse(fake.requests[0]!.body!) as { bolt11: string; retry_for: number };
    expect(body.bolt11).toBe(SYNTHETIC_BOLT11);
    // A u16 of whole seconds, inside the Worker's window, with time to spare
    // for the node's final answer to come back.
    expect(Number.isInteger(body.retry_for)).toBe(true);
    expect(body.retry_for).toBeGreaterThan(0);
    expect(body.retry_for).toBeLessThanOrEqual(65_535);
    expect(FETCH_TIMEOUT_MS - body.retry_for * 1000).toBeGreaterThanOrEqual(2_000);
  });

  it("the bound is never below one second, whatever the Worker timeout is set to", async () => {
    const { clnRetryForSeconds } = await import("../../handlers/lnurlHandler.js");
    expect(clnRetryForSeconds(10_000)).toBe(8);
    expect(clnRetryForSeconds(2_999)).toBe(1);
    expect(clnRetryForSeconds(0)).toBe(1);
    expect(clnRetryForSeconds(3_000)).toBe(1);
  });

  it("distinguishes fakewallet internal DO accounting (no outbound fetch) from CLN REST Lightning settlement", async () => {
    const fake = makeFakeClnRest({ behaviour: "success" });
    globalThis.fetch = fake.fetch;
    const env = buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, balance: 10000 });
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as Env, 1);
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlpPayment(
      new Request(`https://worker.example.com/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&amount=1000`),
      env,
    );
    expect(res.status).toBe(200);
    expect(fake.requests).toHaveLength(0);
  });

  it("success: CLN 201 {status:'complete'} (handlers.rs:491-531, doc/pay.7.md:58-67) maps to 200 OK and marks tap completed", async () => {
    const fake = makeFakeClnRest({ behaviour: "success", expectedRune: CLN_RUNE });
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupClnCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlpPayment(callbackReq(pHex, cHex), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "OK",
      message: "Payment processed successfully",
    });
    expect(replay.__taps.get(`${UID}:2`)?.status).toBe("completed");
  });

  it("auth_failure (401 invalid/unpermitted rune, shared.rs:42-58, handlers.rs:216) passes through 401 and marks tap failed", async () => {
    const fake = makeFakeClnRest({ behaviour: { kind: "auth_failure", status: 401 } });
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupClnCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlpPayment(callbackReq(pHex, cHex), env);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      status: "ERROR",
      reason: "Payment failed with status 401",
    });
    expect(replay.__taps.get(`${UID}:2`)?.status).toBe("failed");
  });

  it("auth_failure (403 forbidden/missing rune, shared.rs:18-26, handlers.rs:217, structs.rs:43) passes through 403 and marks tap failed", async () => {
    const fake = makeFakeClnRest({ behaviour: { kind: "auth_failure", status: 403 } });
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupClnCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlpPayment(callbackReq(pHex, cHex), env);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      status: "ERROR",
      reason: "Payment failed with status 403",
    });
    expect(replay.__taps.get(`${UID}:2`)?.status).toBe("failed");
  });

  it("insufficient_funds (500 RPC code 205, handlers.rs:287, structs.rs:46, doc/pay.7.md:83) maps to 500 and marks tap failed", async () => {
    const fake = makeFakeClnRest({ behaviour: "insufficient_funds" });
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupClnCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlpPayment(callbackReq(pHex, cHex), env);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      status: "ERROR",
      reason: "Payment failed with status 500",
    });
    expect(replay.__taps.get(`${UID}:2`)?.status).toBe("failed");
  });

  it("invalid_invoice (500 RPC code -32602, handlers.rs:287, structs.rs:46) maps to 500 and marks tap failed", async () => {
    const fake = makeFakeClnRest({ behaviour: "invalid_invoice" });
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupClnCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlpPayment(callbackReq(pHex, cHex, "not-a-bolt11"), env);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      status: "ERROR",
      reason: "Payment failed with status 500",
    });
    expect(replay.__taps.get(`${UID}:2`)?.status).toBe("failed");
  });

  it("expired_invoice (500 RPC code 207, handlers.rs:287, doc/pay.7.md:85) maps to 500 and marks tap failed", async () => {
    const fake = makeFakeClnRest({ behaviour: "expired_invoice" });
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupClnCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlpPayment(callbackReq(pHex, cHex), env);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      status: "ERROR",
      reason: "Payment failed with status 500",
    });
    expect(replay.__taps.get(`${UID}:2`)?.status).toBe("failed");
  });

  it("payment_failure: passes through documented CLN REST error statuses (400, 404, 405, 406, 413, 500; structs.rs:39-48)", async () => {
    const fake = makeFakeClnRest();
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupClnCard();

    const statuses = [400, 404, 405, 406, 413, 500];
    let counter = 2;
    for (const status of statuses) {
      fake.setBehaviour({ kind: "payment_failure", status });
      const { pHex, cHex } = virtualTap(UID, counter, keys.k1, keys.k2);
      const res = await handleLnurlpPayment(callbackReq(pHex, cHex, `lnbc10n1err${status}`), env);
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({
        status: "ERROR",
        reason: `Payment failed with status ${status}`,
      });
      expect(replay.__taps.get(`${UID}:${counter}`)?.status).toBe("failed");
      counter++;
    }
  });

  it("delayed_settlement: waits for slow CLN 201 {status:'complete'} and maps to 200 OK", async () => {
    const fake = makeFakeClnRest({ behaviour: { kind: "delayed_settlement", delayMs: 20 } });
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupClnCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlpPayment(callbackReq(pHex, cHex), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "OK",
      message: "Payment processed successfully",
    });
    expect(replay.__taps.get(`${UID}:2`)?.status).toBe("completed");
  });

  it("network_error: fetch TypeError maps to 500 Payment request failed and marks tap unknown (outcome uncertain)", async () => {
    const fake = makeFakeClnRest({ behaviour: "network_error" });
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupClnCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlpPayment(callbackReq(pHex, cHex), env);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      status: "ERROR",
      reason: "Payment request failed",
    });
    expect(replay.__taps.get(`${UID}:2`)?.status).toBe("unknown");
  });

  it("duplicate_request: same tap counter is rejected 409 before egress; new tap with already-settled bolt11 is refused 409 before egress; upstream conflict 500 maps to failed (doc/pay.7.md:18,81)", async () => {
    const fake = makeFakeClnRest({ behaviour: "success" });
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupClnCard();

    const tap2 = virtualTap(UID, 2, keys.k1, keys.k2);
    const first = await handleLnurlpPayment(callbackReq(tap2.pHex, tap2.cHex, SYNTHETIC_BOLT11), env);
    expect(first.status).toBe(200);
    expect(fake.requests).toHaveLength(1);

    const replaySameTap = await handleLnurlpPayment(callbackReq(tap2.pHex, tap2.cHex, SYNTHETIC_BOLT11), env);
    expect(replaySameTap.status).toBe(409);
    expect(fake.requests).toHaveLength(1);

    // Even though CLN `pay` would answer `201 complete` again (pay.7.md:18),
    // the Worker refuses an already-settled invoice on a fresh tap before egress.
    fake.setBehaviour({ kind: "duplicate_request", duplicateMode: "idempotent_success" });
    const tap3 = virtualTap(UID, 3, keys.k1, keys.k2);
    const sameInvoiceAgain = await handleLnurlpPayment(callbackReq(tap3.pHex, tap3.cHex, SYNTHETIC_BOLT11), env);
    expect(sameInvoiceAgain.status).toBe(409);
    expect(await sameInvoiceAgain.json()).toEqual({
      status: "ERROR",
      reason: "Invoice already settled",
    });
    expect(fake.requests).toHaveLength(1);
    expect(replay.__taps.get(`${UID}:3`)?.status).toBe("failed");

    // Upstream conflict_error (code 201 — e.g. hash paid elsewhere on the node)
    // still maps through as 500 failed when the card has no local settled tap.
    fake.setBehaviour({ kind: "duplicate_request", duplicateMode: "conflict_error" });
    const tap4 = virtualTap(UID, 4, keys.k1, keys.k2);
    const conflictingDuplicate = await handleLnurlpPayment(
      callbackReq(tap4.pHex, tap4.cHex, "lnbc10n1conflictinghash0001"),
      env,
    );
    expect(conflictingDuplicate.status).toBe(500);
    expect(await conflictingDuplicate.json()).toEqual({
      status: "ERROR",
      reason: "Payment failed with status 500",
    });
  });

  it("malformed_body: non-JSON body on 201 or 502 maps to same 500 Payment request failed without throwing", async () => {
    const fake = makeFakeClnRest({ behaviour: { kind: "malformed_body", status: 201, rawBody: "{truncated" } });
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupClnCard();

    const tap2 = virtualTap(UID, 2, keys.k1, keys.k2);
    const res201 = await handleLnurlpPayment(callbackReq(tap2.pHex, tap2.cHex), env);
    expect(res201.status).toBe(500);
    expect(await res201.json()).toEqual({
      status: "ERROR",
      reason: "Payment request failed",
    });
    expect(replay.__taps.get(`${UID}:2`)?.status).toBe("unknown");

    fake.setBehaviour({ kind: "malformed_body", status: 502, rawBody: "<html>502 Bad Gateway</html>" });
    const tap3 = virtualTap(UID, 3, keys.k1, keys.k2);
    const res502 = await handleLnurlpPayment(callbackReq(tap3.pHex, tap3.cHex, "lnbc10n1badgw"), env);
    expect(res502.status).toBe(500);
    expect(await res502.json()).toEqual({
      status: "ERROR",
      reason: "Payment request failed",
    });
    expect(replay.__taps.get(`${UID}:3`)?.status).toBe("unknown");
  });

  it("unknown_outcome: CLN 201 with non-complete status ('pending', doc/pay.7.md:66) maps to 202 Payment not completed and marks tap unknown", async () => {
    const fake = makeFakeClnRest({ behaviour: "unknown_outcome" });
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupClnCard();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlpPayment(callbackReq(pHex, cHex), env);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      status: "ERROR",
      reason: "Payment not completed",
    });
    expect(replay.__taps.get(`${UID}:2`)?.status).toBe("unknown");
  });

  it("missing rune or clnrest config fails closed with 400 before any outbound fetch", async () => {
    const fake = makeFakeClnRest({ behaviour: "success" });
    globalThis.fetch = fake.fetch;
    const { env, keys, replay } = setupClnCard({
      clnrest: { host: CLN_HOST, rune: "" },
    });
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await handleLnurlpPayment(callbackReq(pHex, cHex), env);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      status: "ERROR",
      reason: "Invalid CLN REST configuration",
    });
    expect(fake.requests).toHaveLength(0);
    expect(replay.__taps.get(`${UID}:2`)?.status).toBe("failed");
  });
});
