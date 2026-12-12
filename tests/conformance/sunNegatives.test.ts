/**
 * SUN negatives and positives at the HTTP boundary (GET /?p=&c=).
 *
 * Each negative is a concrete request produced by the Python oracle from the
 * case list (fixtures/cross-language.json), so no Worker code took part in
 * building the attack input. Status codes are asserted exactly.
 */
import { describe, expect, it } from "vitest";
import { validateCmac } from "../../boltCardHelper.js";
import { hexToBytes, verifyCmac } from "../../cryptoutils.js";
import { handleCardInfo } from "../../handlers/cardDashboardHandler.js";
import { handleIdentifyCard } from "../../handlers/identifyCardHandler.js";
import { fetchBoltCardKeys } from "../../handlers/fetchBoltCardKeys.js";
import { handleRequest } from "../../index.js";
import type { Env } from "../../types/core.js";
import { matchCardIssuer } from "../../utils/cardMatching.js";
import { cmacScanVersions } from "../../utils/cmacScan.js";
import { validateCardTap } from "../../utils/validateCardTap.js";
import { detectCardVersion } from "../../utils/versionDetection.js";
import { buildCardTestEnv, MockKVNamespace } from "../testHelpers.js";
import { makeReplayNamespace } from "../replayNamespace.js";
import cases from "./fixtures/cases.json";
import cross from "./fixtures/cross-language.json";
import { browserSimTap } from "./helpers/browserSim.js";

interface VerdictRow {
  id: string;
  k1: string;
  p: string;
  c: string;
  kind: string;
  window_hex: string;
}

const ISSUER_KEY = "00000000000000000000000000000001";
const ISSUER_KEY_2 = "00000000000000000000000000000002";
const LANE_B_UID = "04b20000000001";
const LANE_B_UID_2 = "04b20000000002";
const fixture = cross as unknown as {
  verdicts: VerdictRow[];
  derivations: Array<{ id: string; results: { python: { k1: string; k2: string } } }>;
};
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
  "neg-c-valid-with-suffix", "neg-c-mixed-mac-window", "neg-p-c-swapped-ctr-endian", "neg-windowed-c-empty-window",
  "neg-windowed-p-upper",
];
const MALFORMED_C = ["neg-c-nonhex", "neg-c-short-15", "neg-c-long-17"];

describe("SUN negatives at the HTTP boundary", () => {
  it("the fixture covers every negative exactly once", () => {
    expect([...UNDECODABLE_P, ...WRONG_C, ...MALFORMED_C, "neg-wrong-k2-k3", "neg-wrong-k2-zero"].sort()).toEqual(negatives.map((row) => row.id).sort());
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

  it.each(MALFORMED_C)("%s: 400 Invalid card data (not 500)", async (id) => {
    const row = rowOf(id);
    const resp = await tap(laneBEnv(), row.p, row.c);
    expect(resp.status).toBe(400);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: "ERROR", reason: "Invalid card data" });
    expect(JSON.stringify(body)).not.toMatch(/stack|hexToBytes|Internal error/i);
  });

  it.each(["neg-wrong-k2-k3", "neg-wrong-k2-zero"])("%s: 200 - the mutation is in the verifier's key, not in the request", async (id) => {
    // These two negatives change the K2 handed to the verifier. An HTTP request
    // carries no key, so at this boundary the tap is simply a valid one; the
    // function-level rejection is asserted in crossLanguage.test.ts.
    const row = rowOf(id);
    const resp = await tap(laneBEnv(), row.p, row.c);
    expect(resp.status).toBe(200);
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

  it("validateCardTap rejects 16-character non-hex c with 403 in both active and keys_delivered states (no throw)", async () => {
    const valid = rowOf("tap-laneB-ctr1");
    const oneNonHex = `${valid.c.slice(0, 15)}g`;
    const req = new Request("https://test.local/operator/pos/charge", { method: "POST" });
    const activeResult = await validateCardTap(req, laneBEnv(), { pHex: valid.p, cHex: oneNonHex, context: "test" });
    expect(activeResult).toEqual({ ok: false, status: 403, error: "Card authentication failed" });

    const deliveredEnv = buildCardTestEnv({ uid: LANE_B_UID, issuerKey: ISSUER_KEY, cardState: "keys_delivered" });
    const deliveredResult = await validateCardTap(req, deliveredEnv, { pHex: valid.p, cHex: oneNonHex, context: "test" });
    expect(deliveredResult.ok).toBe(false);
    if (!deliveredResult.ok) expect(deliveredResult.status).toBe(403);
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

  describe("odd-length and wrong-length hex c across HTTP gates and helpers (B2-1)", () => {
    const valid = rowOf("tap-laneB-ctr1");
    const uidBytes = hexToBytes(LANE_B_UID);
    const ctrBytes = hexToBytes("000001");
    const k2Bytes = hexToBytes(
      fixture.derivations.find((entry) => entry.id === "det-laneB-v1")!.results.python.k2,
    );
    const ODD_HEX_SAMPLES = ["abc", "a", "aabbccddaabbccdd1"] as const;
    const WRONG_LENGTH_C: Array<[string, string]> = [
      ["16-char non-hex", `${valid.c.slice(0, 15)}g`],
      ["odd short abc", "abc"],
      ["single hex char", "a"],
      ["15 hex chars", valid.c.slice(0, 15)],
      ["17 hex chars", `${valid.c}1`],
      ["18 hex chars", `${valid.c}00`],
      ["valid c with trailing newline", `${valid.c}\n`],
    ];
    const deliveredEnv = (): Env => buildCardTestEnv({ uid: LANE_B_UID, issuerKey: ISSUER_KEY, cardState: "keys_delivered" });

    it.each(ODD_HEX_SAMPLES)("GET /?p&c rejects odd-length hex c=%s on an active card with 400 Invalid card data", async (badC) => {
      const resp = await tap(laneBEnv(), valid.p, badC);
      expect(resp.status).toBe(400);
      const body = (await resp.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ status: "ERROR", reason: "Invalid card data" });
      expect(JSON.stringify(body)).not.toMatch(/stack|hexToBytes|Internal error/i);
    });

    it.each(ODD_HEX_SAMPLES)("GET /?p&c rejects odd-length hex c=%s on a keys_delivered card with 400 Invalid card data", async (badC) => {
      const resp = await tap(deliveredEnv(), valid.p, badC);
      expect(resp.status).toBe(400);
      const body = (await resp.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ status: "ERROR", reason: "Invalid card data" });
      expect(JSON.stringify(body)).not.toMatch(/stack|hexToBytes|Internal error/i);
    });

    it.each(ODD_HEX_SAMPLES)("GET /card/info rejects odd-length hex c=%s on active and keys_delivered cards with 400 Invalid card data", async (badC) => {
      for (const env of [laneBEnv(), deliveredEnv()]) {
        const resp = await handleCardInfo(new Request(`https://test.local/card/info?p=${valid.p}&c=${badC}`), env);
        expect(resp.status).toBe(400);
        const body = (await resp.json()) as Record<string, unknown>;
        expect(body).toMatchObject({ status: "ERROR", reason: "Invalid card data" });
      }
    });

    it("a valid c followed by a newline (%0A) is malformed: 400 Invalid card data on GET / and /card/info, active and keys_delivered", async () => {
      const badC = encodeURIComponent(`${valid.c}\n`);
      for (const env of [laneBEnv(), deliveredEnv()]) {
        const rootResp = await handleRequest(new Request(`https://test.local/?p=${valid.p}&c=${badC}`), env);
        expect(rootResp.status).toBe(400);
        expect(await rootResp.json()).toMatchObject({ status: "ERROR", reason: "Invalid card data" });
        const infoResp = await handleCardInfo(new Request(`https://test.local/card/info?p=${valid.p}&c=${badC}`), env);
        expect(infoResp.status).toBe(400);
        expect(await infoResp.json()).toMatchObject({ status: "ERROR", reason: "Invalid card data" });
      }
    });

    it("GET /card/info answers 403 CMAC validation failed (no throw) for a wrong-length even-hex c, active and keys_delivered", async () => {
      const longEvenC = "00".repeat(16);
      for (const env of [laneBEnv(), deliveredEnv()]) {
        const resp = await handleCardInfo(new Request(`https://test.local/card/info?p=${valid.p}&c=${longEvenC}`), env);
        expect(resp.status).toBe(403);
        expect(await resp.json()).toMatchObject({ status: "ERROR", reason: "CMAC validation failed" });
      }
    });

    it.each(ODD_HEX_SAMPLES)("handleIdentifyCard rejects odd-length hex c=%s with 400 Invalid card data", async (badC) => {
      const req = new Request("https://test.local/api/identify-card", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ p: valid.p, c: badC }),
      });
      const resp = await handleIdentifyCard(req, laneBEnv());
      expect(resp.status).toBe(400);
      expect(await resp.json()).toMatchObject({ status: "ERROR", reason: "Invalid card data" });
    });

    it.each(ODD_HEX_SAMPLES)("fetchBoltCardKeys reset flow rejects odd-length hex c=%s with 400 Invalid card data", async (badC) => {
      const lnurlw = `lnurlw://test.local/?p=${valid.p}&c=${badC}`;
      const req = new Request(
        `https://test.local/api/v1/pull-payments/pp1/boltcards?onExisting=KeepVersion&LNURLW=${encodeURIComponent(lnurlw)}`,
      );
      const resp = await fetchBoltCardKeys(req, laneBEnv());
      expect(resp.status).toBe(400);
      expect(await resp.json()).toMatchObject({ status: "ERROR", reason: "Invalid card data" });
    });

    it.each(ODD_HEX_SAMPLES)("validateCardTap keeps its operator 403 contract for odd-length hex c=%s (active and keys_delivered)", async (badC) => {
      const req = new Request("https://test.local/operator/pos/charge", { method: "POST" });
      const activeRes = await validateCardTap(req, laneBEnv(), { pHex: valid.p, cHex: badC, context: "test" });
      expect(activeRes).toEqual({ ok: false, status: 403, error: "Card authentication failed" });
      const deliveredRes = await validateCardTap(req, deliveredEnv(), { pHex: valid.p, cHex: badC, context: "test" });
      expect(deliveredRes.ok).toBe(false);
      if (!deliveredRes.ok) expect(deliveredRes.status).toBe(403);
    });

    it.each([
      ["15 hex chars", valid.c.slice(0, 15)],
      ["17 hex chars", `${valid.c}1`],
      ["18 hex chars", `${valid.c}00`],
      ["valid c with trailing newline", `${valid.c}\n`],
    ])("validateCmac applies its own 16-hex rule to %s before the K2 check (k2Bytes undefined still answers CMAC validation failed)", (_label, badC) => {
      const withK2 = validateCmac(uidBytes, ctrBytes, badC, k2Bytes);
      expect(withK2).toEqual({ cmac_validated: false, cmac_error: "CMAC validation failed" });
      const withoutK2 = validateCmac(uidBytes, ctrBytes, badC, undefined);
      expect(withoutK2).toEqual({ cmac_validated: false, cmac_error: "CMAC validation failed" });
    });

    it.each(WRONG_LENGTH_C)("cmacScanVersions wrapper refuses non-16-hex c (%s) without throwing or invoking k2ForVersion", async (_label, badC) => {
      let calls = 0;
      const result = await cmacScanVersions(uidBytes, ctrBytes, badC, {
        k2ForVersion: async () => {
          calls++;
          return k2Bytes;
        },
        highVersion: 3,
        lowVersion: 1,
      });
      expect(result).toEqual({ matchedVersion: null, attempts: [] });
      expect(calls).toBe(0);
    });

    it.each(WRONG_LENGTH_C)("detectCardVersion refuses non-16-hex c (%s) before decoding uidHex (never throws)", async (_label, badC) => {
      expect(await detectCardVersion(LANE_B_UID, "000001", badC, laneBEnv(), 3)).toBeNull();
      expect(await detectCardVersion("not-hex", "000001", badC, laneBEnv(), 3)).toBeNull();
    });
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

  describe("missing c negatives (HTTP boundary, validateCmac helper, verifyCmac primitive)", () => {
    const valid = rowOf("tap-laneB-ctr1");
    const uidBytes = hexToBytes(LANE_B_UID);
    const ctrBytes = hexToBytes("000001");
    const k2Bytes = hexToBytes(
      fixture.derivations.find((entry) => entry.id === "det-laneB-v1")!.results.python.k2,
    );

    it("HTTP GET /?p=<valid> without c parameter is refused with 400", async () => {
      const resp = await handleRequest(new Request(`https://test.local/?p=${valid.p}`), laneBEnv());
      expect(resp.status).toBe(400);
      expect(await resp.json()).toMatchObject({ status: "ERROR" });
    });

    it("HTTP GET /?p=<valid>&c= with empty c parameter is refused with 400", async () => {
      const resp = await tap(laneBEnv(), valid.p, "");
      expect(resp.status).toBe(400);
      expect(await resp.json()).toMatchObject({ status: "ERROR" });
    });

    it.each([
      ["null", null],
      ["undefined", undefined],
      ["empty string", ""],
    ])("validateCmac refuses missing c (%s)", (_label, missingC) => {
      const res = validateCmac(uidBytes, ctrBytes, missingC, k2Bytes);
      expect(res.cmac_validated).toBe(false);
    });

    it.each([
      ["null", null as unknown as string],
      ["undefined", undefined as unknown as string],
      ["empty string", ""],
    ])("verifyCmac refuses missing c (%s)", (_label, missingC) => {
      const res = verifyCmac(uidBytes, ctrBytes, missingC, k2Bytes);
      expect(res.cmac_validated).toBe(false);
      expect(res.cmac_error).toBeTruthy();
    });

    it("verifyCmac directly refuses valid c with trailing suffix (enforces exact 16-char length)", () => {
      const withSuffix = rowOf("neg-c-valid-with-suffix");
      const res = verifyCmac(uidBytes, ctrBytes, withSuffix.c, k2Bytes);
      expect(res.cmac_validated).toBe(false);
      expect(res.cmac_error).toBeTruthy();
    });
  });
});

describe("ISSUER_KEY-only K1 derivation at the HTTP boundary (no BOLT_CARD_K1)", () => {
  function buildIssuerKeyOnlyEnv(uid: string, issuerKey: string, version: number, k2: string): Env {
    const replay = makeReplayNamespace();
    replay.__activate(uid, version);
    replay.__cardStates.get(uid.toLowerCase())!.balance = 500;
    replay.__cardConfigs.set(uid.toLowerCase(), { K2: k2, payment_method: "fakewallet" });
    return {
      UID_CONFIG: new MockKVNamespace() as unknown as KVNamespace,
      CARD_REPLAY: replay as unknown as DurableObjectNamespace,
      ISSUER_KEY: issuerKey,
    } as Env;
  }

  it("issuer ...01: accepts a tap encrypted with K1 derived from ISSUER_KEY alone and rejects issuer ...02", async () => {
    const k2 = fixture.derivations.find((entry) => entry.id === "det-laneB-v1")!.results.python.k2;
    const env = buildIssuerKeyOnlyEnv(LANE_B_UID, ISSUER_KEY, 1, k2);
    expect(env.BOLT_CARD_K1).toBeUndefined();

    const good = rowOf("tap-laneB-ctr1");
    const okResp = await tap(env, good.p, good.c);
    expect(okResp.status).toBe(200);
    expect(await okResp.json()).toMatchObject({ tag: "withdrawRequest", k1: good.c });

    const wrongIssuer = rowOf("neg-p-issuer2-k1");
    const badResp = await tap(env, wrongIssuer.p, wrongIssuer.c);
    expect(badResp.status).toBe(400);
  });

  it("issuer ...02 (K1 absent from dev fallback): derives K1 from ISSUER_KEY and rejects dev-fallback issuer ...01", async () => {
    const issuer2Keys = fixture.derivations.find((entry) => entry.id === "det-issuer2-v3")!.results.python;
    const env = buildIssuerKeyOnlyEnv(LANE_B_UID_2, ISSUER_KEY_2, 3, issuer2Keys.k2);
    expect(env.BOLT_CARD_K1).toBeUndefined();

    const goodTap = browserSimTap({ uid: LANE_B_UID_2, k1: issuer2Keys.k1, k2: issuer2Keys.k2, counter: 1 });
    const okResp = await tap(env, goodTap.p, goodTap.c);
    expect(okResp.status).toBe(200);
    expect(await okResp.json()).toMatchObject({ tag: "withdrawRequest", k1: goodTap.c });

    const devFallbackTap = rowOf("tap-laneB-ctr1");
    const badResp = await tap(env, devFallbackTap.p, devFallbackTap.c);
    expect(badResp.status).toBe(400);
  });

  it("issuer ...02: same UID, counter and K2 as the accepted tap; only the K1-deriving issuer key differs, so p is refused", async () => {
    const issuer2Keys = fixture.derivations.find((entry) => entry.id === "det-issuer2-v3")!.results.python;
    const issuer1K1 = rowOf("tap-laneB-ctr1").k1;
    expect(issuer1K1).not.toBe(issuer2Keys.k1);
    const env = buildIssuerKeyOnlyEnv(LANE_B_UID_2, ISSUER_KEY_2, 3, issuer2Keys.k2);

    const badTap = browserSimTap({ uid: LANE_B_UID_2, k1: issuer1K1, k2: issuer2Keys.k2, counter: 1 });
    expect((await tap(env, badTap.p, badTap.c)).status).toBe(400);

    const goodTap = browserSimTap({ uid: LANE_B_UID_2, k1: issuer2Keys.k1, k2: issuer2Keys.k2, counter: 1 });
    const okResp = await tap(env, goodTap.p, goodTap.c);
    expect(okResp.status).toBe(200);
    expect(await okResp.json()).toMatchObject({ tag: "withdrawRequest", k1: goodTap.c });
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
