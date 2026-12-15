import { decryptP, verifyCmac, hexToBytes, bytesToHex } from "@ntag424/crypto";
import { getBoltCardK1 } from "./getUidConfig.js";
import { getUniquePerCardK1s, getPerCardKeys, percardFallbackEnabled } from "./utils/keyLookup.js";
import { logger, getErrorMessage } from "./utils/logger.js";
import { errorResponse } from "./utils/responses.js";
import type { Env } from "./types/core.js";

export function buildMacWindowData(requestUrl: string, cHex: string): Uint8Array | null {
  const uriContent = requestUrl.replace(/^https?:\/\//, "");
  const encoded = cHex.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = uriContent.match(new RegExp(`[?&]c=${encoded}`));
  if (!match || match.index === undefined) return null;
  const macValueStart = match.index + match[0].length - cHex.length;
  return new TextEncoder().encode(uriContent.slice(0, macValueStart));
}

interface ExtractSuccess {
  success: true;
  uidHex: string;
  ctr: string;
}

/**
 * Why the decode stage gave no reading. `undecodable`: no candidate key made
 * a marker-byte plaintext of the block. `ambiguous`: more than one did, and
 * the decode alone cannot say which is the card. `malformed`: not a block, or
 * no candidate key configured (the message is the library's or the parser's).
 */
export type ExtractFailureReason = "undecodable" | "ambiguous" | "malformed";

export interface ExtractFailure {
  success: false;
  reason: ExtractFailureReason;
  error: string;
}

export type ExtractResult = ExtractSuccess | ExtractFailure;

/**
 * One reading of a tap's encrypted block: the identifier and counter that one
 * candidate K1 produced. The marker byte that admits a reading is a format
 * check, not authentication: a wrong key produces it on about one read in 256
 * (issue #149). Which reading is the card's is decided only by the
 * authenticated stage (see `selectVerifiedTap`).
 */
export interface TapDecoding {
  uidHex: string;
  ctr: string;
}

/** Every distinct reading of the block, in the order the candidate keys are tried. May be empty. */
export type TapDecodings = { success: true; decodings: TapDecoding[] } | ExtractFailure;

export const UNDECODABLE_TAP_MSG = "Unable to decode UID from provided p parameter.";

const AMBIGUOUS_DECODE_MSG =
  "Unable to decode UID from provided p parameter: two candidate keys decode this block, and only the card's MAC can say which reading is the card's.";

/**
 * Refusal for a tap that two candidates verified (issue #149). Two readings of one block whose
 * (identifier, counter) both pass the card's second key is a finding about the key set, never a
 * choice to make: the tap is refused and the finding is logged by `logAmbiguousTap`.
 */
export const AMBIGUOUS_TAP_MSG =
  "Two candidate keys both verified this tap. This points at the card's key set: the tap is refused until the keys are checked.";

export function ambiguousTapResponse(): Response {
  return errorResponse(AMBIGUOUS_TAP_MSG, 403, { ambiguous: true });
}

/**
 * Log line for a tap two candidates verified. Carries the identifiers and
 * counters of the readings, which name the cards whose keys need attention;
 * never a key.
 */
export function logAmbiguousTap(context: string, decoded: readonly TapDecoding[], verified: readonly TapDecoding[]): void {
  logger.warn("Tap refused: two candidate keys both verified it (issue #149)", {
    action: "card_tap",
    context,
    decoded: decoded.length,
    verified: verified.length,
    uids: verified.map((reading) => reading.uidHex),
    counters: verified.map((reading) => reading.ctr),
  });
}

export function extractTapDecodings(pHex: string, env: Env): TapDecodings {
  const k1Keys = getBoltCardK1(env);

  if (!k1Keys || k1Keys.length === 0) {
    return { success: false, reason: "malformed", error: "Failed to parse BOLT_CARD_K1." };
  }

  // Candidate keys in the order they are tried: the configured K1s, then the
  // unique percard K1s of generatedKeyData when the opt-in percard fallback is
  // on (ENABLE_PERCARD_FALLBACK=1; docs/percard-fallback.md). Every candidate
  // is tried, also once one has decoded the block: the decoder of the library
  // keeps the first plaintext that begins with the marker byte, and a wrong
  // key produces that byte on about one read in 256 (issue #149).
  const candidates: Uint8Array[] = [...k1Keys];
  if (percardFallbackEnabled(env)) {
    try {
      const seen = new Set(k1Keys.map(bytesToHex));
      for (const entry of getUniquePerCardK1s()) {
        const key = hexToBytes(entry.k1);
        const keyHex = bytesToHex(key);
        if (!seen.has(keyHex)) {
          seen.add(keyHex);
          candidates.push(key);
        }
      }
    } catch {
      // a percard row that does not parse leaves the configured candidates
    }
  }

  const decodings: TapDecoding[] = [];
  const seen = new Set<string>();
  let viaPercard = false;

  for (const [index, k1] of candidates.entries()) {
    let result: ReturnType<typeof decryptP>;
    try {
      result = decryptP(pHex, [k1]);
    } catch (error: unknown) {
      return { success: false, reason: "malformed", error: getErrorMessage(error) };
    }
    if (!result.success) continue;

    const reading: TapDecoding = {
      uidHex: bytesToHex(new Uint8Array(result.uidBytes)),
      ctr: bytesToHex(new Uint8Array(result.ctr)),
    };
    // The same reading from a listed-twice key is one candidate; only two
    // different (identifier, counter) readings are a real ambiguity.
    const identity = `${reading.uidHex}:${reading.ctr}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    decodings.push(reading);
    if (index >= k1Keys.length) viaPercard = true;
  }

  if (viaPercard) {
    logger.info("p decoded via percard K1 fallback", { action: "card_tap" });
  }

  return { success: true, decodings };
}

/**
 * The single-answer form of the decode, for a caller that does not run the
 * authenticated stage itself. It returns the one reading of the block, or a
 * typed failure: none decodes it, or more than one does. It never returns the
 * first of several readings. A tap route does not pick a card with it: it
 * reads with `extractTapDecodings` and lets the MAC select.
 */
export function extractUIDAndCounter(pHex: string, env: Env): ExtractResult {
  const tap = extractTapDecodings(pHex, env);
  if (!tap.success) return tap;
  if (tap.decodings.length === 1) return { success: true, ...tap.decodings[0]! };
  if (tap.decodings.length === 0) return { success: false, reason: "undecodable", error: UNDECODABLE_TAP_MSG };
  return { success: false, reason: "ambiguous", error: AMBIGUOUS_DECODE_MSG };
}

/** What the authenticated stage says about one reading: it verified, or the candidate is refused. */
export type TapProbe<T, F> = { verified: true; value: T } | { verified: false; refusal: F };

export type TapSelection<T, F> =
  | { kind: "one"; decoding: TapDecoding; value: T; decoded: number }
  | { kind: "none"; first: { decoding: TapDecoding; refusal: F } | null; decoded: number }
  | { kind: "ambiguous"; verified: TapDecoding[]; decoded: number };

/**
 * Issue #149. The authenticated stage selects among the readings of a tap's
 * block: every reading is put to `probe`, which verifies its (identifier,
 * counter) under the card's second key exactly as a single reading is
 * verified today, and must not answer "verified" for anything else.
 *
 * Exactly one reading verifies: it is the card. None does: `first` carries the
 * first reading and its refusal, the answer a single reading gets today (`null`
 * when nothing decoded the block). More than one does: `ambiguous`, and the
 * caller refuses the tap (`ambiguousTapResponse`, `logAmbiguousTap`). The first
 * of two verifying readings is never picked.
 */
export async function selectVerifiedTap<T, F>(
  decodings: readonly TapDecoding[],
  probe: (reading: TapDecoding) => Promise<TapProbe<T, F>>,
): Promise<TapSelection<T, F>> {
  const verified: TapDecoding[] = [];
  let one: { decoding: TapDecoding; value: T } | null = null;
  let first: { decoding: TapDecoding; refusal: F } | null = null;

  for (const decoding of decodings) {
    const verdict = await probe(decoding);
    if (verdict.verified) {
      verified.push(decoding);
      one ??= { decoding, value: verdict.value };
      if (verified.length > 1) return { kind: "ambiguous", verified, decoded: decodings.length };
    } else {
      first ??= { decoding, refusal: verdict.refusal };
    }
  }

  if (one) return { kind: "one", decoding: one.decoding, value: one.value, decoded: decodings.length };
  return { kind: "none", first, decoded: decodings.length };
}

export const CMAC_HEX_RE = /^[0-9a-fA-F]{16}$/;
export const EVEN_HEX_RE = /^(?:[0-9a-fA-F]{2})+$/;

export function isValidCmacHex(cHex: string | null | undefined): cHex is string {
  return typeof cHex === "string" && CMAC_HEX_RE.test(cHex);
}

export function isEvenHex(hex: string | null | undefined): hex is string {
  return typeof hex === "string" && EVEN_HEX_RE.test(hex);
}

/**
 * `quiet` is for a caller that asks the same check again to learn how it went
 * (the step-1 refusal of issue #132) and logs its own line for the outcome.
 * The result is the same either way.
 */
export function validateCmac(
  uidBytes: Uint8Array,
  ctr: Uint8Array,
  cHex: string | null | undefined,
  k2Bytes: Uint8Array | undefined,
  windowData?: Uint8Array | null,
  quiet = false,
): { cmac_validated: boolean; cmac_error: string | null } {
  if (!cHex) {
    return { cmac_validated: false, cmac_error: null };
  }

  if (!isValidCmacHex(cHex)) {
    return { cmac_validated: false, cmac_error: "CMAC validation failed" };
  }

  if (!ctr || ctr.length === 0) {
    return { cmac_validated: false, cmac_error: 'Invalid counter value' };
  }

  if (k2Bytes) {
    const verification = verifyCmac(uidBytes, ctr, cHex, k2Bytes);
    if (verification.cmac_validated) return verification;

    if (windowData && windowData.length > 0) {
      const fallback = verifyCmac(uidBytes, ctr, cHex, k2Bytes, windowData);
      if (fallback.cmac_validated) {
        if (!quiet) logger.info("CMAC validated via MAC window fallback");
        return fallback;
      }
    }

    if (!quiet) logger.warn("CMAC validation failed", { error: verification.cmac_error });
    return verification;
  }

  return { cmac_validated: false, cmac_error: "K2 key not available" };
}

interface DecodeAndValidateSuccess {
  success: true;
  uidHex: string;
  ctr: string;
  cmac_validated: boolean;
  cmac_error: string | null;
}

interface DecodeAndValidateFailure {
  success: false;
  error: string;
}

type DecodeAndValidateResult = DecodeAndValidateSuccess | DecodeAndValidateFailure;

/**
 * The single-answer form for a caller that already holds the card's K2: the
 * one reading of the block, checked against that K2, or a typed failure when
 * none decodes or two do (`extractUIDAndCounter`). It cannot select between two
 * readings, so a tap route with several candidate keys reads with
 * `extractTapDecodings` and selects with `selectVerifiedTap` instead.
 */
export function decodeAndValidate(
  pHex: string,
  cHex: string | null | undefined,
  env: Env,
  k2Bytes?: Uint8Array,
  requestUrl?: string,
): DecodeAndValidateResult {
  const decryption = extractUIDAndCounter(pHex, env);
  if (!decryption.success) {
    return { success: false, error: decryption.error };
  }

  const { uidHex, ctr } = decryption;

  const uidBytes = hexToBytes(uidHex);
  const ctrBytes = hexToBytes(ctr);

  const windowData = requestUrl && cHex ? buildMacWindowData(requestUrl, cHex) : null;
  const validation = validateCmac(uidBytes, ctrBytes, cHex, k2Bytes, windowData);

  return {
    success: true,
    uidHex,
    ctr,
    cmac_validated: validation.cmac_validated,
    cmac_error: validation.cmac_error
  };
}

/**
 * CMAC validation with percard K2 fallback (ENABLE_PERCARD_FALLBACK).
 * The config K2 comes from the card's DO row (deterministic-era for
 * previously-deterministic cards) and never matches a percard-burned card;
 * retry with the percard row K2 — the same public key material as the
 * identification fallback in extractUIDAndCounter (docs/percard-fallback.md).
 * Shared by resolveCardIdentity (all card-tap endpoints) and the LNURLW
 * handler so operator paths (topup/POS/refund) accept percard cards too.
 */
export function validateCmacWithPercardFallback(
  uidBytes: Uint8Array,
  ctr: Uint8Array,
  cHex: string,
  configK2Bytes: Uint8Array,
  env: Env,
  windowData?: Uint8Array | null,
  quiet = false,
): { cmac_validated: boolean; cmac_error: string | null } {
  const first = validateCmac(uidBytes, ctr, cHex, configK2Bytes, windowData, quiet);
  if (first.cmac_validated || !percardFallbackEnabled(env)) return first;

  const percard = getPerCardKeys(bytesToHex(uidBytes));
  if (!percard?.k2) return first;

  const retry = validateCmac(uidBytes, ctr, cHex, hexToBytes(percard.k2), windowData, quiet);
  if (retry.cmac_validated && !quiet) {
    logger.info("CMAC validated via percard K2 fallback");
  }
  return retry;
}
