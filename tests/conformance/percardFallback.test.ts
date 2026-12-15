/**
 * Per-card key fallback (`ENABLE_PERCARD_FALLBACK`, default OFF).
 *
 * Two retries are gated by the flag: identification (`extractUIDAndCounter`
 * decrypts p again under the per-card K1s of utils/generatedKeyData.js) and
 * authentication (`validateCmacWithPercardFallback` checks c again under the
 * card's per-card K2 when the configured K2 fails).
 *
 * The fallback reads the module-level key table, so the tap cannot use a key
 * chosen here. What is made independent is the tap itself: p is encrypted with
 * the aes-js AES core and c is built with helpers/aesjsCmac.ts (RFC 4493
 * CMAC), following the AN12196 formulas. Neither @ntag424/crypto nor
 * tests/testHelpers.ts takes part in producing the bytes the Worker is held
 * to, and the builder is first pinned to the published AN12196 Table 5 MAC
 * and to the recorded Python oracle.
 */
import aesjs from "aes-js";
import { describe, expect, it } from "vitest";
import { extractTapDecodings, extractUIDAndCounter, validateCmac, validateCmacWithPercardFallback } from "../../boltCardHelper.js";
import { getDeterministicKeys } from "../../keygenerator.js";
import { PERCARD_KEYS } from "../../utils/generatedKeyData.js";
import type { Env } from "../../types/core.js";
import { bytesToHex, hexToBytes } from "../../cryptoutils.js";
import published from "./fixtures/published.json";
import cases from "./fixtures/cases.json";
import cross from "./fixtures/cross-language.json";
import { aesjsCmac } from "./helpers/aesjsCmac.js";

const ISSUER_KEY = "00000000000000000000000000000001";
/** A key no card uses: stands for the configured K2 of a card whose row K2 does not match. */
const UNRELATED_K2 = "5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a";
const SV2_HEADER = hexToBytes("3cc300010080");

const envWith = (flag?: string): Env => ({ ISSUER_KEY, ...(flag ? { ENABLE_PERCARD_FALLBACK: flag } : {}) }) as unknown as Env;
const msbFirst = (counter: number): string => counter.toString(16).padStart(6, "0");
/** A refused decode carries `success: false` (issue #149: typed, with a reason). */
const decodes = (p: string, env: Env): boolean => extractUIDAndCounter(p, env).success === true;

function aesjsEcbEncrypt(key: Uint8Array, block: Uint8Array): Uint8Array {
  // aes-js types its block as Uint8Array<ArrayBuffer>; copy so any Uint8Array source is accepted.
  const copy = new Uint8Array(new ArrayBuffer(16));
  copy.set(block);
  return new Uint8Array(new aesjs.ModeOfOperation.ecb(key).encrypt(copy));
}

/**
 * AN12196: PICCData = C7 || UID || SDMReadCtr(3, little-endian) || padding,
 * encrypted as one AES block;
 * SV2 = 3CC3 0001 0080 || UID || SDMReadCtr bytes; SDMMAC = odd bytes of
 * CMAC(CMAC(K2, SV2), empty). No MAC window.
 */
function independentTap(uidHex: string, counter: number, k1Hex: string, k2Hex: string): { p: string; c: string } {
  const uid = hexToBytes(uidHex);
  const picc = new Uint8Array(16);
  picc[0] = 0xc7;
  picc.set(uid, 1);
  picc[8] = counter & 0xff;
  picc[9] = (counter >> 8) & 0xff;
  picc[10] = (counter >> 16) & 0xff;
  const sv2 = new Uint8Array(16);
  sv2.set(SV2_HEADER);
  sv2.set(uid, 6);
  sv2.set(picc.subarray(8, 11), 13);
  const cm = aesjsCmac(new Uint8Array(0), aesjsCmac(sv2, hexToBytes(k2Hex)));
  return {
    p: bytesToHex(aesjsEcbEncrypt(hexToBytes(k1Hex), picc)),
    c: bytesToHex(cm.filter((_byte, index) => index % 2 === 1)),
  };
}

const rows = PERCARD_KEYS;
if (rows.length < 2) throw new Error("generatedKeyData needs at least two per-card entries - fixture drift");
const [first] = rows as [{ uid: string; k1: string; k2: string }, ...unknown[]];
const lower = (hex: string): string => hex.toLowerCase();

describe("the independent tap builder", () => {
  it("reproduces the published AN12196 Table 5 SDMMAC", () => {
    const t5 = published.an12196.table5_sun_mac;
    expect(independentTap(published.an12196.table3_picc_decrypt.uid, 0x3d, t5.k_sdm_file_read_mac, t5.k_sdm_file_read_mac).c).toBe(t5.sdm_mac);
  });

  // The tap rows carry their own k1 / k2: no Worker code is involved in making
  // the input. Only the plain SUN rows: this builder has no MAC window.
  const plainTaps = cross.taps.filter((tap) => typeof tap.uid === "string" && tap.window_text === null);

  it("covers every tap of the case list that has a UID and no MAC window", () => {
    expect(plainTaps.map((tap) => tap.id)).toEqual(cases.taps.filter((tap) => !("window" in tap) && !("window_hex" in tap)).map((tap) => tap.id));
  });

  it.each(plainTaps)("agrees with the recorded Python oracle for $id", (row) => {
    if (typeof row.uid !== "string") throw new Error("unreachable");
    expect(independentTap(row.uid, row.counter, row.k1, row.k2)).toEqual({ p: row.results.python!.p, c: row.results.python!.c });
  });
});

describe("identification fallback: p under a per-card K1", () => {
  const tap = independentTap(first.uid, 31, first.k1, first.k2);

  it("is refused while the flag is unset", () => {
    expect(decodes(tap.p, envWith())).toBe(false);
    expect(extractUIDAndCounter(tap.p, envWith())).toStrictEqual({
      success: false,
      reason: "undecodable",
      error: "Unable to decode UID from provided p parameter.",
    });
  });

  it.each(["1", "true"])("decodes to the UID and counter in the plaintext when the flag is %s", (flag) => {
    expect(extractUIDAndCounter(tap.p, envWith(flag))).toStrictEqual({ success: true, uidHex: lower(first.uid), ctr: msbFirst(31) });
  });

  it("every row of the table: refused without the flag; with it, the row's UID and counter is a reading of the block", () => {
    for (const [index, row] of rows.entries()) {
      const made = independentTap(row.uid, index + 1, row.k1, row.k2);
      expect(decodes(made.p, envWith()), row.uid).toBe(false);
      const tap = extractTapDecodings(made.p, envWith("1"));
      expect(tap.success, row.uid).toBe(true);
      if (!tap.success) continue;
      expect(tap.decodings.map((reading) => `${reading.uidHex}:${reading.ctr}`), row.uid).toContain(`${lower(row.uid)}:${msbFirst(index + 1)}`);
      // Issue #149: the configured K1 reads about one block in 256 too. The
      // single-answer form returns the row's reading when it is the only one,
      // and a typed refusal when a configured key also reads the block. It
      // never returns another UID.
      const single = extractUIDAndCounter(made.p, envWith("1"));
      if (single.success) {
        expect(single, row.uid).toStrictEqual({ success: true, uidHex: lower(row.uid), ctr: msbFirst(index + 1) });
      } else {
        expect(single, row.uid).toMatchObject({ success: false, reason: "ambiguous" });
      }
    }
  });

  it("other spellings of the flag leave the fallback off", () => {
    for (const flag of ["0", "yes", "TRUE", ""]) {
      expect(decodes(tap.p, envWith(flag)), JSON.stringify(flag)).toBe(false);
    }
  });
});

describe("authentication fallback: c under the card's per-card K2", () => {
  const counter = 31;
  const tap = independentTap(first.uid, counter, first.k1, first.k2);
  const decoded = extractUIDAndCounter(tap.p, envWith("1"));
  if (!decoded.success) throw new Error(decoded.error);
  const ctrBytes = hexToBytes(decoded.ctr);
  /** The retry as the LNURLW handler calls it: configured K2 = UNRELATED_K2, no MAC window. */
  const authenticates = (uidHex: string, ctr: Uint8Array, c: string, env: Env): boolean =>
    validateCmacWithPercardFallback(hexToBytes(uidHex), ctr, c, hexToBytes(UNRELATED_K2), env).cmac_validated;
  const checkFirst = (c: string, env: Env): boolean => authenticates(first.uid, ctrBytes, c, env);
  const flipFirstBit = (c: string): string => {
    const bytes = hexToBytes(c);
    bytes[0]! ^= 0x80;
    return bytesToHex(bytes);
  };

  it("the configured K2 and the plain check refuse the per-card c, whatever the flag", () => {
    expect(validateCmac(hexToBytes(first.uid), ctrBytes, tap.c, hexToBytes(UNRELATED_K2)).cmac_validated).toBe(false);
    expect(checkFirst(tap.c, envWith())).toBe(false);
  });

  it("the retry under the card's row K2 accepts it once the flag is set", () => {
    expect(checkFirst(tap.c, envWith("1"))).toBe(true);
  });

  it("every row of the table authenticates under its own row K2 once the flag is set, and never without it", () => {
    for (const [index, row] of rows.entries()) {
      const made = independentTap(row.uid, index + 1, row.k1, row.k2);
      const ctr = hexToBytes(msbFirst(index + 1));
      expect(authenticates(row.uid, ctr, made.c, envWith()), row.uid).toBe(false);
      expect(authenticates(row.uid, ctr, made.c, envWith("1")), row.uid).toBe(true);
    }
  });

  it("exactly one K2 of the whole table authenticates a tap for one UID: the K2 of that UID's own row", () => {
    const verdicts = rows.map((row) => checkFirst(independentTap(first.uid, counter, first.k1, row.k2).c, envWith("1")));
    expect(new Set(rows.map((row) => lower(row.k2))).size, "the table's K2s are pairwise distinct").toBe(rows.length);
    expect(verdicts.filter(Boolean)).toHaveLength(1);
    expect(verdicts[0]).toBe(true);
  });

  it.each([
    ["c made under the deterministic K2 of the same UID", independentTap(first.uid, counter, first.k1, getDeterministicKeys(first.uid, envWith(), 1).k2).c],
    ["the per-card c of another counter", independentTap(first.uid, counter + 1, first.k1, first.k2).c],
    ["the per-card c with its first bit flipped", flipFirstBit(tap.c)],
  ] as const)("%s is refused under the flag", (_name, c) => {
    expect(c).not.toBe(tap.c);
    expect(checkFirst(c, envWith("1"))).toBe(false);
  });
});
