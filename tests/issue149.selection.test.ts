/**
 * Issue #149, the decode and selection stage on its own.
 *
 * Every key here is synthetic and made up for the test: two issuer keys,
 * written below, from which the card's keys are derived. No key is written
 * out and nothing comes from the repository's key tables.
 */
import { describe, expect, it, vi } from "vitest";
import { decryptP, hexToBytes, bytesToHex } from "@ntag424/crypto";
import {
  AMBIGUOUS_TAP_MSG,
  UNDECODABLE_TAP_MSG,
  extractTapDecodings,
  extractUIDAndCounter,
  logAmbiguousTap,
  selectVerifiedTap,
} from "../boltCardHelper.js";
import type { TapDecoding, TapProbe } from "../boltCardHelper.js";
import { getBoltCardK1 } from "../getUidConfig.js";
import { deriveKeysFromHex, getDeterministicKeys } from "../keygenerator.js";
import { logger } from "../utils/logger.js";
import { virtualTap } from "./testHelpers.js";
import type { Env } from "../types/core.js";

const ISSUER_A = "1490000000000000000000000000000a";
const ISSUER_B = "1490000000000000000000000000000b";
const UID = "04c13200000031";
const cardKeys = getDeterministicKeys(UID, { ISSUER_KEY: ISSUER_A } as Env, 1);
const k1B = deriveKeysFromHex(UID, ISSUER_B, 1).k1;

const env = (k1s: string[]): Env => ({ ISSUER_KEY: ISSUER_A, BOLT_CARD_K1: k1s.join(",") }) as Env;
const ctr = (counter: number): string => counter.toString(16).padStart(6, "0");

describe("extractTapDecodings: every reading of the block, in the order the keys are tried", () => {
  it("one candidate key: the card's reading", () => {
    const { pHex } = virtualTap(UID, 7, cardKeys.k1, cardKeys.k2);
    expect(extractTapDecodings(pHex, env([cardKeys.k1]))).toStrictEqual({ success: true, decodings: [{ uidHex: UID, ctr: ctr(7) }] });
  });

  it("a key listed twice is one candidate", () => {
    const { pHex } = virtualTap(UID, 8, cardKeys.k1, cardKeys.k2);
    expect(extractTapDecodings(pHex, env([cardKeys.k1, cardKeys.k1]))).toStrictEqual({ success: true, decodings: [{ uidHex: UID, ctr: ctr(8) }] });
  });

  it("two candidates and an ordinary read: the card's reading alone; the unrelated key does not begin with the marker byte", () => {
    const read = virtualTap(UID, 1, cardKeys.k1, cardKeys.k2);
    const wrong = decryptP(read.pHex, [hexToBytes(k1B)]);
    expect(wrong.success, "fixture: counter 1 is a read the unrelated key does not decode").toBe(false);
    expect(extractTapDecodings(read.pHex, env([k1B, cardKeys.k1]))).toStrictEqual({ success: true, decodings: [{ uidHex: UID, ctr: ctr(1) }] });
  });

  it("two candidates and the read that defeats a first-match decoder: both readings, the unrelated one first", () => {
    let found: { pHex: string; counter: number; garbage: string } | null = null;
    for (let counter = 1; counter <= 4000 && !found; counter++) {
      const { pHex } = virtualTap(UID, counter, cardKeys.k1, cardKeys.k2);
      const wrong = decryptP(pHex, [hexToBytes(k1B)]);
      if (wrong.success) found = { pHex, counter, garbage: bytesToHex(new Uint8Array(wrong.uidBytes)) };
    }
    if (!found) throw new Error("fixture drift: no defeating read under these synthetic keys");
    const result = extractTapDecodings(found.pHex, env([k1B, cardKeys.k1]));
    // What the first-match decoder of the library makes of it, for the record.
    expect(decryptP(found.pHex, getBoltCardK1(env([k1B, cardKeys.k1])))).toMatchObject({ success: true });
    expect(result).toStrictEqual({
      success: true,
      decodings: [
        { uidHex: found.garbage, ctr: expect.stringMatching(/^[0-9a-f]{6}$/) },
        { uidHex: UID, ctr: ctr(found.counter) },
      ],
    });
  });

  it("nothing decodes the block: no reading, which is not an error", () => {
    const { pHex } = virtualTap(UID, 9, k1B, cardKeys.k2);
    expect(extractTapDecodings(pHex, env([cardKeys.k1]))).toStrictEqual({ success: true, decodings: [] });
  });

  it("a block that is not 16 bytes: the library's refusal", () => {
    const result = extractTapDecodings("aabbccdd", env([cardKeys.k1]));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.reason).toBe("malformed");
      expect(result.error).toMatch(/16 bytes/);
    }
  });

  it("the candidate order is the configured keys, lower or upper case as written", () => {
    expect(getBoltCardK1(env([k1B.toUpperCase(), cardKeys.k1])).map(bytesToHex)).toEqual([k1B, cardKeys.k1]);
  });
});

describe("extractUIDAndCounter: the single-answer form", () => {
  it("one reading: it", () => {
    const { pHex } = virtualTap(UID, 7, cardKeys.k1, cardKeys.k2);
    expect(extractUIDAndCounter(pHex, env([cardKeys.k1]))).toStrictEqual({ success: true, uidHex: UID, ctr: ctr(7) });
  });

  it("no reading: the undecodable failure, typed", () => {
    const { pHex } = virtualTap(UID, 9, k1B, cardKeys.k2);
    expect(extractUIDAndCounter(pHex, env([cardKeys.k1]))).toStrictEqual({ success: false, reason: "undecodable", error: UNDECODABLE_TAP_MSG });
  });

  it("two readings: the ambiguous failure, typed, with no identifier", () => {
    const read = defeatingRead();
    const result = extractUIDAndCounter(read.pHex, env([k1B, cardKeys.k1]));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.reason).toBe("ambiguous");
      expect(result).not.toHaveProperty("uidHex");
      expect(result).not.toHaveProperty("ctr");
    }
  });
});

function defeatingRead(): { pHex: string; counter: number; garbage: string } {
  for (let counter = 1; counter <= 4000; counter++) {
    const { pHex } = virtualTap(UID, counter, cardKeys.k1, cardKeys.k2);
    const wrong = decryptP(pHex, [hexToBytes(k1B)]);
    if (wrong.success) return { pHex, counter, garbage: bytesToHex(new Uint8Array(wrong.uidBytes)) };
  }
  throw new Error("fixture drift");
}

const reading = (suffix: string, counter: number): TapDecoding => ({ uidHex: `04c13200${suffix}`, ctr: ctr(counter) });
const refusal = (decoding: TapDecoding) => `refused ${decoding.uidHex}`;

describe("selectVerifiedTap: exactly one reading may verify", () => {
  it("no reading: nothing, with no first", async () => {
    const probe = vi.fn();
    expect(await selectVerifiedTap([], probe)).toStrictEqual({ kind: "none", first: null, decoded: 0 });
    expect(probe).not.toHaveBeenCalled();
  });

  it("one reading that verifies: it, with what the probe learned", async () => {
    const only = reading("aa", 1);
    expect(await selectVerifiedTap([only], async () => ({ verified: true, value: 42 }))).toStrictEqual({
      kind: "one",
      decoding: only,
      value: 42,
      decoded: 1,
    });
  });

  it("one reading that does not verify: its refusal is the answer", async () => {
    const only = reading("aa", 1);
    expect(await selectVerifiedTap([only], async () => ({ verified: false, refusal: "no" }))).toStrictEqual({
      kind: "none",
      first: { decoding: only, refusal: "no" },
      decoded: 1,
    });
  });

  it("none verifies: the first reading's refusal, not the last", async () => {
    const first = reading("aa", 1);
    const second = reading("bb", 2);
    expect(await selectVerifiedTap([first, second], async (d) => ({ verified: false, refusal: refusal(d) }))).toStrictEqual({
      kind: "none",
      first: { decoding: first, refusal: refusal(first) },
      decoded: 2,
    });
  });

  it("the second reading verifies: it, although the first was decoded first", async () => {
    const first = reading("aa", 1);
    const second = reading("bb", 2);
    const probe = vi.fn(async (d: TapDecoding): Promise<TapProbe<string, string>> =>
      d === second ? { verified: true, value: "card" } : { verified: false, refusal: refusal(d) });
    expect(await selectVerifiedTap([first, second], probe)).toStrictEqual({ kind: "one", decoding: second, value: "card", decoded: 2 });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("one verifies among three: every reading was put to the probe", async () => {
    const readings = [reading("aa", 1), reading("bb", 2), reading("cc", 3)];
    const probe = vi.fn(async (d: TapDecoding): Promise<TapProbe<number, string>> =>
      d === readings[1] ? { verified: true, value: 1 } : { verified: false, refusal: refusal(d) });
    expect(await selectVerifiedTap(readings, probe)).toStrictEqual({ kind: "one", decoding: readings[1], value: 1, decoded: 3 });
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it("two verify: ambiguous, with both, and the first of two is not picked", async () => {
    const first = reading("aa", 1);
    const second = reading("bb", 2);
    const third = reading("cc", 3);
    const probe = vi.fn(async (): Promise<TapProbe<string, never>> => ({ verified: true, value: "x" }));
    expect(await selectVerifiedTap([first, second, third], probe)).toStrictEqual({ kind: "ambiguous", verified: [first, second], decoded: 3 });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("a probe that throws: the error is not swallowed and not turned into a refusal", async () => {
    await expect(selectVerifiedTap([reading("aa", 1)], async () => { throw new Error("storage down"); })).rejects.toThrow("storage down");
  });
});

describe("the finding that two verified is logged, with identifiers and no key", () => {
  it("logs context, counts and the identifiers of both readings", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      logAmbiguousTap("test", [reading("aa", 1), reading("bb", 2)], [reading("aa", 1), reading("bb", 2)]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![1]).toEqual({
        action: "card_tap",
        context: "test",
        decoded: 2,
        verified: 2,
        uids: ["04c13200aa", "04c13200bb"],
        counters: [ctr(1), ctr(2)],
      });
      expect(String(warn.mock.calls[0]![0])).toMatch(/two candidate keys both verified/);
      expect(JSON.stringify(warn.mock.calls[0])).not.toMatch(/k1|k2|issuerKey/i);
    } finally {
      warn.mockRestore();
    }
  });

  it("the refusal message names the finding", () => {
    expect(AMBIGUOUS_TAP_MSG).toMatch(/[Tt]wo candidate keys both verified/);
  });
});
