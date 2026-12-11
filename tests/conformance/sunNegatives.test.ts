/**
 * SUN negatives and positives at the HTTP boundary (GET /?p=&c=).
 *
 * Each negative is a concrete request produced by the Python oracle from the
 * case list (fixtures/cross-language.json), so no Worker code took part in
 * building the attack input. Status codes are asserted exactly.
 */
import { describe, expect, it } from "vitest";
import { validateCmac } from "../../boltCardHelper.js";
import { hexToBytes } from "../../cryptoutils.js";
import { handleIdentifyCard } from "../../handlers/identifyCardHandler.js";
import { fetchBoltCardKeys } from "../../handlers/fetchBoltCardKeys.js";
import { handleRequest } from "../../index.js";
import type { Env } from "../../types/core.js";
import { matchCardIssuer } from "../../utils/cardMatching.js";
import { validateCardTap } from "../../utils/validateCardTap.js";
import { buildCardTestEnv } from "../testHelpers.js";
import cases from "./fixtures/cases.json";
import cross from "./fixtures/cross-language.json";

interface VerdictRow {
  id: string;
  k1: string;
  p: string;
  c: string;
  kind: string;
  window_hex: string;
}

const ISSUER_KEY = "00000000000000000000000000000001";
const LANE_B_UID = "04b20000000001";
const fixture = cross as unknown as { verdicts: VerdictRow[] };
const rowOf = (id: string): VerdictRow => {
  const row = fixture.verdicts.find((entry) => entry.id === id);
  if (!row) throw new Error(`verdict row ${id} missing from fixture`);
  return row;
};
const negatives = fixture.verdicts.filter((row) => row.kind === "negative");

const tap = (env: Env, p: string, c: string, host = "test.local") =>
  handleRequest(new Request(`https://${host}/?p=${p}&c=${c}`), env);
const laneBEnv = (): Env => buildCardTestEnv({ uid: LANE_B_UID, issuerKey: ISSUER_KEY, balance: 500 });

/** Declared HTTP contract for p that does not decode to a usable PICC block. */
const UNDECODABLE_P = ["neg-p-bit0", "neg-p-bit127", "neg-p-tag-c6", "neg-p-issuer2-k1", "neg-p-short-31", "neg-p-long-33", "neg-p-nonhex"];
/** Declared HTTP contract for a well-formed p whose c does not verify. */
const WRONG_C = [
  "neg-c-bit0", "neg-c-bit63", "neg-c-even-bytes", "neg-p-other-uid", "neg-p-other-counter",
  "neg-c-short-15", "neg-c-long-17", "neg-c-valid-with-suffix", "neg-c-mixed-mac-window", "neg-p-c-swapped-ctr-endian", "neg-windowed-c-empty-window",
  "neg-windowed-p-upper",
];

describe("SUN negatives at the HTTP boundary", () => {
  it("the fixture covers every negative exactly once", () => {
    expect([...UNDECODABLE_P, ...WRONG_C, "neg-c-nonhex", "neg-wrong-k2-k3", "neg-wrong-k2-zero"].sort()).toEqual(negatives.map((row) => row.id).sort());
  });

  it.each(UNDECODABLE_P)("%s: 400, p does not decode", async (id) => {
    const row = rowOf(id);
    const resp = await tap(laneBEnv(), row.p, row.c);
    expect(resp.status).toBe(400);
    expect(await resp.json()).toMatchObject({ status: "ERROR" });
  });

  it.each(WRONG_C)("%s: 403, CMAC does not verify", async (id) => {
    const row = rowOf(id);
    const resp = await tap(laneBEnv(), row.p, row.c);
    expect(resp.status).toBe(403);
    expect(await resp.json()).toMatchObject({ status: "ERROR", reason: "CMAC validation failed" });
  });

  it.each(["neg-wrong-k2-k3", "neg-wrong-k2-zero"])("%s: 200 - the mutation is in the verifier's key, not in the request", async (id) => {
    // These two negatives change the K2 handed to the verifier. An HTTP request
    // carries no key, so at this boundary the tap is simply a valid one; the
    // function-level rejection is asserted in crossLanguage.test.ts.
    const row = rowOf(id);
    const resp = await tap(laneBEnv(), row.p, row.c);
    expect(resp.status).toBe(200);
  });

  it("neg-c-nonhex: a 16-character non-hex c= is rejected with 400 Invalid card data (not 500)", async () => {
    const row = rowOf("neg-c-nonhex");
    const resp = await tap(laneBEnv(), row.p, row.c);
    expect(resp.status).toBe(400);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: "ERROR", reason: "Invalid card data" });
    expect(JSON.stringify(body)).not.toMatch(/stack|hexToBytes|Internal error/i);
  });

  it("GET /?p&c rejects 16-character c= with a single non-hex character with 400 (no 500, no stack)", async () => {
    const valid = rowOf("tap-laneB-ctr1");
    const oneNonHex = `${valid.c.slice(0, 15)}g`;
    const resp = await tap(laneBEnv(), valid.p, oneNonHex);
    expect(resp.status).toBe(400);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: "ERROR", reason: "Invalid card data" });
    expect(JSON.stringify(body)).not.toMatch(/stack|hexToBytes|Internal error/i);
  });

  it("validateCmac returns cmac_validated: false (never throws) on 16-character non-hex c", () => {
    const valid = rowOf("tap-laneB-ctr1");
    const oneNonHex = `${valid.c.slice(0, 15)}g`;
    const result = validateCmac(hexToBytes(LANE_B_UID), hexToBytes("000001"), oneNonHex, hexToBytes("00".repeat(16)));
    expect(result.cmac_validated).toBe(false);
    expect(result.cmac_error).toBeTruthy();
  });

  it("handleIdentifyCard rejects 16-character non-hex c with 400 (no throw, no 500)", async () => {
    const valid = rowOf("tap-laneB-ctr1");
    const oneNonHex = `${valid.c.slice(0, 15)}g`;
    const req = new Request("https://test.local/api/identify-card", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ p: valid.p, c: oneNonHex }),
    });
    const resp = await handleIdentifyCard(req, laneBEnv());
    expect(resp.status).toBe(400);
    expect(await resp.json()).toMatchObject({ status: "ERROR", reason: "Invalid card data" });
  });

  it("matchCardIssuer handles 16-character non-hex c without throwing", async () => {
    const valid = rowOf("tap-laneB-ctr1");
    const oneNonHex = `${valid.c.slice(0, 15)}g`;
    const result = await matchCardIssuer(valid.p, oneNonHex, laneBEnv());
    expect(result.matched).toBe(false);
    expect(result.cmacValid).toBe(false);
  });

  it("validateCardTap rejects 16-character non-hex c with 400 (no throw)", async () => {
    const valid = rowOf("tap-laneB-ctr1");
    const oneNonHex = `${valid.c.slice(0, 15)}g`;
    const req = new Request("https://test.local/operator/pos/charge", { method: "POST" });
    const result = await validateCardTap(req, laneBEnv(), { pHex: valid.p, cHex: oneNonHex, context: "test" });
    expect(result).toEqual({ ok: false, status: 400, error: "Invalid card data" });
  });

  it("fetchBoltCardKeys reset flow rejects 16-character non-hex c with 400 (no 500)", async () => {
    const valid = rowOf("tap-laneB-ctr1");
    const oneNonHex = `${valid.c.slice(0, 15)}g`;
    const lnurlw = `lnurlw://test.local/?p=${valid.p}&c=${oneNonHex}`;
    const req = new Request(
      `https://test.local/api/v1/pull-payments/pp1/boltcards?onExisting=KeepVersion&LNURLW=${encodeURIComponent(lnurlw)}`,
    );
    const resp = await fetchBoltCardKeys(req, laneBEnv());
    expect(resp.status).toBe(400);
    expect(await resp.json()).toMatchObject({ status: "ERROR", reason: "Invalid card data" });
  });

  it("a null PICC block (all-zero plaintext) is rejected at the HTTP boundary", async () => {
    const row = rowOf("tap-null-picc");
    expect((await tap(laneBEnv(), row.p, row.c)).status).toBe(400);
  });

  it("the UID-less 0x40 PICC layout is rejected at the HTTP boundary", async () => {
    const row = rowOf("nouid-0x40-ctr5");
    const env = buildCardTestEnv({ uid: "04b20000000001", issuerKey: ISSUER_KEY, balance: 500, extraEnv: { BOLT_CARD_K1: row.k1 } });
    expect((await tap(env, row.p, row.c)).status).toBe(400);
  });
});

describe("SUN positives at the HTTP boundary", () => {
  it.each(["tap-laneB-ctr0", "tap-laneB-ctr1", "tap-laneB-ctr-0x0100", "tap-laneB-ctr-0x010000", "tap-laneB-ctr-0x123456", "tap-laneB-ctr-max"])(
    "%s: 200 withdrawRequest with k1 = c",
    async (id) => {
      const row = rowOf(id);
      const resp = await tap(laneBEnv(), row.p, row.c);
      expect(resp.status).toBe(200);
      expect(await resp.json()).toMatchObject({ tag: "withdrawRequest", k1: row.c });
    },
  );

  it("MAC-windowed SUN: accepted only when the request URL is exactly the window", async () => {
    const row = rowOf("tap-laneB-windowed");
    const env = laneBEnv();
    expect((await tap(env, row.p, row.c, "example.com")).status).toBe(200);
    expect((await tap(env, row.p, row.c, "test.local")).status).toBe(403);
    expect((await tap(env, row.p, row.c, "other.local")).status).toBe(403);
  });

  it("a version-2 SUN is rejected while the card is at version 1", async () => {
    const row = rowOf("tap-laneB-v2-ctr7");
    expect((await tap(laneBEnv(), row.p, row.c)).status).toBe(403);
  });
});

describe("hex letter case at the HTTP boundary (cases.json presentations)", () => {
  it.each(cases.presentations.map((pres) => pres.id))("%s: 200; p and c are answered verbatim", async (id) => {
    const row = rowOf(id);
    // The MAC window is byte-exact up to the c value, so a windowed c is
    // presented on the host its window names.
    const host = row.window_hex ? "example.com" : "test.local";
    const resp = await tap(laneBEnv(), row.p, row.c, host);
    expect(resp.status).toBe(200);
    // Characterisation: the response carries the caller's own spelling of p
    // and c (the callback's PVALUE and k1 = c); nothing is normalised.
    expect(await resp.json()).toMatchObject({
      tag: "withdrawRequest",
      k1: row.c,
      callback: `https://${host}/boltcards/api/v1/lnurl/cb/${row.p}`,
    });
  });
});
