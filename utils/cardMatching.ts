import { extractTapDecodings, validateCmac } from "../boltCardHelper.js";
import type { TapDecodings } from "../boltCardHelper.js";
import { hexToBytes } from "../cryptoutils.js";
import { deriveKeysFromHex } from "../keygenerator.js";
import { getAllIssuerKeyCandidates, getPerCardKeys, getUniquePerCardK1s, fingerprintHex } from "./keyLookup.js";
import { getCardState } from "../replayProtection.js";
import { cmacScanVersions } from "./cmacScan.js";
import type { Env, KeyCandidate } from "../types/core.js";
import { logger } from "./logger.js";
import { MAX_ISSUER_CANDIDATES, VERSION_SCAN_RANGE } from "./constants.js";

interface PerCardKeyData {
  uid: string;
  k0?: string;
  k1: string;
  k2: string;
  k3?: string;
  k4?: string;
  card_name?: string;
}

interface CmacScanAttempt {
  version: number;
  cmac_validated: boolean;
}

export interface MatchResult {
  matched: boolean;
  uidHex?: string;
  ctr?: string;
  matchedVersion?: number | null;
  latestVersion?: number;
  issuerKey?: string;
  issuerLabel?: string;
  issuerFingerprint?: string;
  isPercard?: boolean;
  perCard?: PerCardKeyData | null;
  cmacValid?: boolean;
  decryptedWithoutVerification?: boolean;
  perCardOverride?: boolean;
  perCardSource?: string;
  versionAttempts?: CmacScanAttempt[];
  /**
   * Issue #149: two different readings of the block, or one reading under two
   * second keys, both verified. That is a finding about the key set: no match
   * is returned and the caller refuses the tap.
   */
  ambiguous?: true;
  verifiedCount?: number;
}

/**
 * Injectable test seam for `matchCardIssuer`. Exists solely for deterministic unit tests;
 * production callers must omit `deps` and must never construct it from request data.
 */
export interface MatchCardIssuerDeps {
  getCandidates?: (env: Env) => KeyCandidate[];
  /** Every reading of the block under one key (issue #149), as the decode stage reports them. */
  decode?: (pHex: string, issuerKeyHex: string, env: Env) => TapDecodings;
  scanCmac?: (
    uidHex: string,
    uidBytes: Uint8Array,
    ctrBytes: Uint8Array,
    cHex: string,
    candidateHex: string,
    latestVersion: number,
  ) => Promise<{ matchedVersion: number | null; attempts: CmacScanAttempt[] }>;
  getCardState?: (env: Env, uidHex: string) => Promise<{ latest_issued_version?: number; active_version?: number } | null>;
  getPerCardKeys?: (uidHex: string) => PerCardKeyData | null;
  validateCmac?: (uidBytes: Uint8Array, ctrBytes: Uint8Array, cHex: string, k2Bytes: Uint8Array) => { cmac_validated: boolean };
  getUniquePerCardK1s?: () => PerCardKeyData[];
}

export async function matchCardIssuer(
  pHex: string,
  cHex: string,
  env: Env,
  deps?: MatchCardIssuerDeps,
): Promise<MatchResult> {
  const getCandidatesFn = deps?.getCandidates ?? getAllIssuerKeyCandidates;
  const decodeFn = deps?.decode ?? ((p, keyHex, e) => extractTapDecodings(p, { ...e, ISSUER_KEY: keyHex }));
  const getCardStateFn = deps?.getCardState ?? getCardState;
  const getPerCardKeysFn = deps?.getPerCardKeys ?? getPerCardKeys;
  const validateCmacFn = deps?.validateCmac ?? validateCmac;
  const getUniquePerCardK1sFn = deps?.getUniquePerCardK1s ?? getUniquePerCardK1s;
  const scanCmacFn =
    deps?.scanCmac ??
    (async (uidHex, uidBytes, ctrBytes, c, candidateHex, latestVersion) =>
      cmacScanVersions(uidBytes, ctrBytes, c, {
        k2ForVersion: async (v) => hexToBytes(deriveKeysFromHex(uidHex, candidateHex, v).k2),
        highVersion: latestVersion,
        lowVersion: Math.max(1, latestVersion - VERSION_SCAN_RANGE),
      }));

  const candidates = [...getCandidatesFn(env)];
  if (candidates.length > MAX_ISSUER_CANDIDATES) {
    candidates.length = MAX_ISSUER_CANDIDATES;
  }

  let anyDecrypted = false;

  // Issue #149. The block may decode under more than one key, and a decoder
  // that keeps the first plaintext beginning with the marker byte answers
  // "no match" for a genuine card on about one read in 256 per unrelated key
  // ahead of its own. Every reading under every key is put to the card's
  // second key, and the verified ones are counted. Exactly one is the match;
  // two are a finding about the key set and match nothing.
  // Every candidate is put to the block, so one card's state would be read
  // once per candidate that decodes to it. It is read once per tap.
  const cardStates = new Map<string, ReturnType<typeof getCardStateFn>>();
  const cardStateOf = (uidHex: string): ReturnType<typeof getCardStateFn> => {
    const read = cardStates.get(uidHex);
    if (read) return read;
    const pending = getCardStateFn(env, uidHex);
    cardStates.set(uidHex, pending);
    return pending;
  };

  const verified: MatchResult[] = [];
  const seenVerified = new Set<string>();
  const consider = (match: MatchResult, verifyingK2: string): void => {
    // The same (identifier, counter) under the same second key is one match,
    // whichever key decoded the block and whichever loop found it.
    const key = `${match.uidHex}:${match.ctr}:${verifyingK2.toLowerCase()}`;
    if (seenVerified.has(key)) return;
    seenVerified.add(key);
    verified.push(match);
  };

  for (const candidate of candidates) {
    const tap = decodeFn(pHex, candidate.hex, env);
    if (!tap.success) continue;

    for (const { uidHex, ctr } of tap.decodings) {
      anyDecrypted = true;

      const uidBytes = hexToBytes(uidHex);
      const ctrBytes = hexToBytes(ctr);

      const cardState = await cardStateOf(uidHex);
      const latestVersion = cardState?.latest_issued_version || cardState?.active_version || 1;

      const validCmacHex = /^[0-9a-fA-F]{16}$/.test(cHex);
      const { matchedVersion, attempts } = validCmacHex
        ? await scanCmacFn(uidHex, uidBytes, ctrBytes, cHex, candidate.hex, latestVersion)
        : { matchedVersion: null, attempts: [] };

      if (matchedVersion !== null) {
        const perCard = getPerCardKeysFn(uidHex);
        consider({
          matched: true,
          uidHex,
          ctr,
          matchedVersion,
          latestVersion,
          issuerKey: candidate.hex,
          issuerLabel: candidate.label,
          issuerFingerprint: fingerprintHex(candidate.hex),
          isPercard: !!perCard,
          perCard,
          cmacValid: true,
          versionAttempts: attempts,
        }, deriveKeysFromHex(uidHex, candidate.hex, matchedVersion).k2);
        continue;
      }

      const perCard = getPerCardKeysFn(uidHex);
      if (perCard) {
        const { cmac_validated: pcCmac } = validateCmacFn(uidBytes, ctrBytes, cHex, hexToBytes(perCard.k2));
        if (pcCmac) {
          consider({
            matched: true,
            uidHex,
            ctr,
            matchedVersion: latestVersion,
            latestVersion,
            issuerKey: candidate.hex,
            issuerLabel: candidate.label,
            issuerFingerprint: fingerprintHex(candidate.hex),
            isPercard: true,
            perCard,
            cmacValid: true,
            perCardOverride: true,
            perCardSource: perCard.card_name || "recovered",
            versionAttempts: attempts,
          }, perCard.k2);
        }
      }
    }
  }

  for (const entry of getUniquePerCardK1sFn()) {
    const tap = decodeFn(pHex, entry.k1, env);
    if (!tap.success) continue;

    for (const { uidHex, ctr } of tap.decodings) {
      anyDecrypted = true;

      const perCard = getPerCardKeysFn(uidHex);
      if (!perCard) continue;

      const uidBytes = hexToBytes(uidHex);
      const ctrBytes = hexToBytes(ctr);
      const { cmac_validated } = validateCmacFn(uidBytes, ctrBytes, cHex, hexToBytes(perCard.k2));

      if (cmac_validated) {
        consider({
          matched: true,
          uidHex,
          ctr,
          matchedVersion: 1,
          latestVersion: 1,
          issuerKey: entry.k1,
          issuerLabel: perCard.card_name || "recovered",
          issuerFingerprint: fingerprintHex(entry.k1),
          isPercard: true,
          perCard,
          cmacValid: true,
          perCardOverride: true,
          perCardSource: perCard.card_name || "recovered",
          versionAttempts: [],
        }, perCard.k2);
      }
    }
  }

  if (verified.length === 1) return verified[0]!;

  if (verified.length > 1) {
    logger.warn("Issuer match refused: two candidate keys both verified the tap (issue #149)", {
      verified: verified.length,
      uids: [...new Set(verified.map((match) => match.uidHex))],
      issuerFingerprints: [...new Set(verified.map((match) => match.issuerFingerprint))],
    });
    return {
      matched: false,
      cmacValid: false,
      decryptedWithoutVerification: anyDecrypted,
      ambiguous: true,
      verifiedCount: verified.length,
    };
  }

  logger.info("No issuer key matched from card tap", {
    pHexLength: pHex?.length,
    decryptedWithoutVerification: anyDecrypted,
  });
  return {
    matched: false,
    cmacValid: false,
    decryptedWithoutVerification: anyDecrypted,
  };
}
