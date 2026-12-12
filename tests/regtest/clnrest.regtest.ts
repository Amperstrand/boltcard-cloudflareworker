import { describe, it, expect } from "vitest";
import { handleLnurlpPayment } from "../../handlers/lnurlHandler.js";
import { getDeterministicKeys } from "../../keygenerator.js";
import { FETCH_TIMEOUT_MS } from "../../utils/constants.js";
import { buildCardTestEnv, virtualTap } from "../testHelpers.js";
import type { ReplayNamespace } from "../replayNamespace.js";
import type { Env } from "../../types/core.js";

const REGTEST_URL = process.env.CLNREST_REGTEST_URL;
const PAY_RUNE = process.env.CLNREST_REGTEST_PAY_RUNE;
const NO_PAY_RUNE = process.env.CLNREST_REGTEST_NO_PAY_RUNE;
const VALID_INVOICE = process.env.CLNREST_REGTEST_INVOICE;
const MALFORMED_URL = process.env.CLNREST_REGTEST_MALFORMED_URL;
const UNPAYABLE_INVOICE = process.env.CLNREST_REGTEST_UNPAYABLE_INVOICE;
const EXPIRED_INVOICE = process.env.CLNREST_REGTEST_EXPIRED_INVOICE;
const STOPPED_URL = process.env.CLNREST_REGTEST_STOPPED_URL;
const PHASE = process.env.CLNREST_REGTEST_PHASE ?? "live";

const UID = "04b10000000099";
const ISSUER_KEY = "00000000000000000000000000000001";

function setupCard(host: string, rune: string) {
  const env = buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, balance: 0 });
  const keys = getDeterministicKeys(UID, { ISSUER_KEY } as Env, 1);
  const replay = env.CARD_REPLAY as ReplayNamespace;
  replay.__cardConfigs.set(UID, {
    K2: keys.k2,
    payment_method: "clnrest",
    clnrest: { host, rune },
  });
  return { env, keys, replay };
}

function callbackReq(pHex: string, cHex: string, pr: string): Request {
  return new Request(
    `https://worker.example.com/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&pr=${encodeURIComponent(pr)}`,
  );
}

describe.skipIf(!REGTEST_URL)("CLN REST live regtest adapter contract", () => {
  it.skipIf(PHASE !== "live")("valid invoice -> 200 OK and tap completed; same tap replay -> 409; fresh tap with the settled invoice -> 409 before egress (C3f, B3 duplicate debit)", async () => {
    expect(REGTEST_URL).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect(PAY_RUNE).toBeTruthy();
    expect(VALID_INVOICE).toBeTruthy();

    const { env, keys, replay } = setupCard(REGTEST_URL!, PAY_RUNE!);

    const tap2 = virtualTap(UID, 2, keys.k1, keys.k2);
    const res1 = await handleLnurlpPayment(callbackReq(tap2.pHex, tap2.cHex, VALID_INVOICE!), env);
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({
      status: "OK",
      message: "Payment processed successfully",
    });
    expect(replay.__taps.get(`${UID}:2`)?.status).toBe("completed");

    const sameTapReplay = await handleLnurlpPayment(callbackReq(tap2.pHex, tap2.cHex, VALID_INVOICE!), env);
    expect(sameTapReplay.status).toBe(409);

    const tap3 = virtualTap(UID, 3, keys.k1, keys.k2);
    const sameInvoiceNewTap = await handleLnurlpPayment(callbackReq(tap3.pHex, tap3.cHex, VALID_INVOICE!), env);
    const body3 = (await sameInvoiceNewTap.json()) as Record<string, unknown>;
    console.log("[regtest] replay same invoice on new tap:", { status: sameInvoiceNewTap.status, body: body3 });
    expect(sameInvoiceNewTap.status).toBe(409);
    expect(body3).toEqual({ status: "ERROR", reason: "Invoice already settled" });
    expect(replay.__taps.get(`${UID}:3`)?.status).not.toBe("completed");
  });

  // checkrune never answers valid:false on the pinned node (lightningd/runes.c:975-977):
  // every refusal is an RPC error, which the REST plugin maps to 401 (shared.rs:42-48).
  // The runner captures clnrest's real status and body for both cases next to this matrix.
  it.skipIf(PHASE !== "live")("rune without pay permission -> 401 (checkrune fails RUNE_NOT_PERMITTED, runes.c:954-971; rest maps the RPC error to Unauthorized, shared.rs:42-48); tap failed", async () => {
    expect(NO_PAY_RUNE).toBeTruthy();
    const { env, keys, replay } = setupCard(REGTEST_URL!, NO_PAY_RUNE!);
    const tap = virtualTap(UID, 4, keys.k1, keys.k2);
    const res = await handleLnurlpPayment(callbackReq(tap.pHex, tap.cHex, VALID_INVOICE!), env);
    const body = (await res.json()) as Record<string, unknown>;
    console.log("[regtest] rune without pay:", { status: res.status, body });
    expect(res.status).toBe(401);
    expect(body).toEqual({
      status: "ERROR",
      reason: "Payment failed with status 401",
    });
    expect(replay.__taps.get(`${UID}:4`)?.status).toBe("failed");
  });

  it.skipIf(PHASE !== "live")("invalid rune -> 401 (checkrune refuses the rune as an RPC error; rest maps it to Unauthorized, shared.rs:42-48); tap failed", async () => {
    const { env, keys, replay } = setupCard(REGTEST_URL!, "not-a-valid-rune");
    const tap = virtualTap(UID, 5, keys.k1, keys.k2);
    const res = await handleLnurlpPayment(callbackReq(tap.pHex, tap.cHex, VALID_INVOICE!), env);
    const body = (await res.json()) as Record<string, unknown>;
    console.log("[regtest] invalid rune:", { status: res.status, body });
    expect(res.status).toBe(401);
    expect(body).toEqual({
      status: "ERROR",
      reason: "Payment failed with status 401",
    });
    expect(replay.__taps.get(`${UID}:5`)?.status).toBe("failed");
  });

  it.skipIf(PHASE !== "live")("invalid invoice -> 500 passthrough and tap failed", async () => {
    const { env, keys, replay } = setupCard(REGTEST_URL!, PAY_RUNE!);
    const tap = virtualTap(UID, 6, keys.k1, keys.k2);
    const res = await handleLnurlpPayment(callbackReq(tap.pHex, tap.cHex, "lnbcrt1invalidinvoice"), env);
    const body = (await res.json()) as Record<string, unknown>;
    console.log("[regtest] invalid invoice:", { status: res.status, body });
    expect(res.status).toBe(500);
    expect(body).toEqual({
      status: "ERROR",
      reason: "Payment failed with status 500",
    });
    expect(replay.__taps.get(`${UID}:6`)?.status).toBe("failed");
  });

  // The node refuses both without paying. The Worker passes the node's status
  // through and records a terminal failure: the node itself says it did not pay.
  // Which JSON-RPC error code the node answers is logged by the runner's probes.
  it.skipIf(PHASE !== "live" || !UNPAYABLE_INVOICE)("invoice larger than the channel can carry -> 500 passthrough and tap failed", async () => {
    const { env, keys, replay } = setupCard(REGTEST_URL!, PAY_RUNE!);
    const tap = virtualTap(UID, 10, keys.k1, keys.k2);
    const res = await handleLnurlpPayment(callbackReq(tap.pHex, tap.cHex, UNPAYABLE_INVOICE!), env);
    const body = (await res.json()) as Record<string, unknown>;
    console.log("[regtest] unpayable invoice:", { status: res.status, body });
    expect(res.status).toBe(500);
    expect(body).toEqual({
      status: "ERROR",
      reason: "Payment failed with status 500",
    });
    expect(replay.__taps.get(`${UID}:10`)?.status).toBe("failed");
  });

  it.skipIf(PHASE !== "live" || !EXPIRED_INVOICE)("invoice past its expiry -> 500 passthrough and tap failed", async () => {
    const { env, keys, replay } = setupCard(REGTEST_URL!, PAY_RUNE!);
    const tap = virtualTap(UID, 11, keys.k1, keys.k2);
    const res = await handleLnurlpPayment(callbackReq(tap.pHex, tap.cHex, EXPIRED_INVOICE!), env);
    const body = (await res.json()) as Record<string, unknown>;
    console.log("[regtest] expired invoice:", { status: res.status, body });
    expect(res.status).toBe(500);
    expect(body).toEqual({
      status: "ERROR",
      reason: "Payment failed with status 500",
    });
    expect(replay.__taps.get(`${UID}:11`)?.status).toBe("failed");
  });

  it.skipIf(PHASE !== "live" || !MALFORMED_URL)("malformed non-JSON body over real HTTP loopback -> 500 Payment request failed", async () => {
    const { env, keys, replay } = setupCard(MALFORMED_URL!, PAY_RUNE!);
    const tap = virtualTap(UID, 7, keys.k1, keys.k2);
    const res = await handleLnurlpPayment(callbackReq(tap.pHex, tap.cHex, VALID_INVOICE!), env);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      status: "ERROR",
      reason: "Payment request failed",
    });
    expect(replay.__taps.get(`${UID}:7`)?.status).toBe("unknown");
  });

  it.skipIf(PHASE !== "stopped")("stopped REST port -> 500 Payment request failed and tap unknown", async () => {
    const target = STOPPED_URL ?? REGTEST_URL!;
    const { env, keys, replay } = setupCard(target, PAY_RUNE ?? "unused-rune");
    const tap = virtualTap(UID, 8, keys.k1, keys.k2);
    const res = await handleLnurlpPayment(callbackReq(tap.pHex, tap.cHex, VALID_INVOICE ?? "lnbcrt10n1stopped"), env);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      status: "ERROR",
      reason: "Payment request failed",
    });
    expect(replay.__taps.get(`${UID}:8`)?.status).toBe("unknown");
  });

  // A stopped port fails at once. A paused node accepts the TCP connection and never
  // answers, which is the case the outbound timeout exists for. Without it the
  // callback stays open until something below the Worker gives up.
  it.skipIf(PHASE !== "paused")("paused REST port (connection accepted, no answer) -> FETCH_TIMEOUT_MS fires -> 500 Payment request failed and tap unknown", async () => {
    const { env, keys, replay } = setupCard(REGTEST_URL!, PAY_RUNE ?? "unused-rune");
    const tap = virtualTap(UID, 9, keys.k1, keys.k2);
    const started = Date.now();
    const res = await handleLnurlpPayment(callbackReq(tap.pHex, tap.cHex, VALID_INVOICE ?? "lnbcrt10n1paused"), env);
    const elapsedMs = Date.now() - started;
    console.log("[regtest] paused REST port:", { status: res.status, elapsedMs, fetchTimeoutMs: FETCH_TIMEOUT_MS });
    expect(elapsedMs).toBeGreaterThanOrEqual(FETCH_TIMEOUT_MS);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      status: "ERROR",
      reason: "Payment request failed",
    });
    expect(replay.__taps.get(`${UID}:9`)?.status).toBe("unknown");
  }, FETCH_TIMEOUT_MS + 15_000);
});
