import { describe, test, expect } from "vitest";
import { matchCardIssuer, type MatchCardIssuerDeps } from "../utils/cardMatching.js";
import type { Env } from "../types/core.js";

const FAKE_ENV = {} as Env;
const CANDIDATE_1 = { hex: "00000000000000000000000000000000", label: "all-zeros" };
const CANDIDATE_2 = { hex: "00000000000000000000000000000001", label: "dev-01" };

describe("matchCardIssuer candidate loop (issue #133)", () => {
  test("continues to second candidate when first passes structural decryption but fails CMAC", async () => {
    const tried: string[] = [];
    const deps: MatchCardIssuerDeps = {
      getCandidates: () => [CANDIDATE_1, CANDIDATE_2],
      decode: (_p, keyHex) => {
        tried.push(keyHex);
        if (keyHex === CANDIDATE_1.hex) {
          return { success: true, decodings: [{ uidHex: "04deadbeef0001", ctr: "ffffff" }] };
        }
        return { success: true, decodings: [{ uidHex: "04b10000000001", ctr: "000002" }] };
      },
      getCardState: async () => null,
      getPerCardKeys: () => null,
      getUniquePerCardK1s: () => [],
      scanCmac: async (_uidHex, _uidBytes, _ctrBytes, _cHex, candidateHex) => {
        if (candidateHex === CANDIDATE_1.hex) {
          return { matchedVersion: null, attempts: [{ version: 1, cmac_validated: false }] };
        }
        return { matchedVersion: 1, attempts: [{ version: 1, cmac_validated: true }] };
      },
    };

    const result = await matchCardIssuer("a".repeat(32), "b".repeat(16), FAKE_ENV, deps);

    expect(tried).toEqual([CANDIDATE_1.hex, CANDIDATE_2.hex]);
    expect(result.matched).toBe(true);
    expect(result.issuerKey).toBe(CANDIDATE_2.hex);
    expect(result.issuerLabel).toBe("dev-01");
    expect(result.uidHex).toBe("04b10000000001");
    expect(result.ctr).toBe("000002");
    expect(result.cmacValid).toBe(true);
  });

  test("distinguishes decrypted-but-unverified from no-candidate-decrypted and leaks no UID or key", async () => {
    const deps: MatchCardIssuerDeps = {
      getCandidates: () => [CANDIDATE_1, CANDIDATE_2],
      decode: (_p, keyHex) => {
        if (keyHex === CANDIDATE_1.hex) {
          return { success: true, decodings: [{ uidHex: "04deadbeef0001", ctr: "ffffff" }] };
        }
        return { success: false, reason: "undecodable", error: "Invalid card data" };
      },
      getCardState: async () => null,
      getPerCardKeys: () => null,
      getUniquePerCardK1s: () => [],
      scanCmac: async () => ({ matchedVersion: null, attempts: [{ version: 1, cmac_validated: false }] }),
    };

    const result = await matchCardIssuer("a".repeat(32), "b".repeat(16), FAKE_ENV, deps);

    expect(result.matched).toBe(false);
    expect(result.decryptedWithoutVerification).toBe(true);
    expect(result.cmacValid).toBe(false);
    expect(Object.keys(result).sort()).toEqual(["cmacValid", "decryptedWithoutVerification", "matched"]);
    expect(result.uidHex).toBeUndefined();
    expect(result.ctr).toBeUndefined();
    expect(result.issuerKey).toBeUndefined();
    expect(result.issuerLabel).toBeUndefined();
  });

  test("marks decryptedWithoutVerification false when no candidate can decrypt", async () => {
    const deps: MatchCardIssuerDeps = {
      getCandidates: () => [CANDIDATE_1, CANDIDATE_2],
      decode: () => ({ success: false, reason: "undecodable", error: "Invalid card data" }),
      getCardState: async () => null,
      getPerCardKeys: () => null,
      getUniquePerCardK1s: () => [],
    };

    const result = await matchCardIssuer("a".repeat(32), "b".repeat(16), FAKE_ENV, deps);

    expect(result.matched).toBe(false);
    expect(result.decryptedWithoutVerification).toBe(false);
    expect(Object.keys(result).sort()).toEqual(["cmacValid", "decryptedWithoutVerification", "matched"]);
    expect(result.uidHex).toBeUndefined();
    expect(result.issuerKey).toBeUndefined();
  });
});
