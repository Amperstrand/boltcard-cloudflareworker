import { extractTapDecodings, selectVerifiedTap, validateCmac, isEvenHex, isValidCmacHex, logAmbiguousTap, ambiguousTapResponse, UNDECODABLE_TAP_MSG } from "../boltCardHelper.js";
import type { TapDecoding, TapProbe } from "../boltCardHelper.js";
import type { CardConfig, CardStateRow, Env, KeyCandidate } from "../types/core.js";
import { getErrorMessage } from "../utils/logger.js";
import { getUidConfig } from "../getUidConfig.js";
import { getDeterministicKeys, deriveKeysFromHex } from "../keygenerator.js";
import { hexToBytes } from "../cryptoutils.js";
import { getCardState, resolveActiveVersion } from "../replayProtection.js";
import { jsonResponse, errorResponse } from "../utils/responses.js";
import { parseValidatedBody, cardTapBodySchema, type CardTapBody } from "../utils/schemas.js";
import { cmacScanVersions } from "../utils/cmacScan.js";
import { getAllIssuerKeyCandidates, getPerCardKeys, getUniquePerCardK1s, fingerprintHex } from "../utils/keyLookup.js";
import { logger } from "../utils/logger.js";
import { CARD_STATE, MAX_ISSUER_CANDIDATES, MISSING_PARAMS_MSG, VERSION_SCAN_RANGE } from "../utils/constants.js";

export interface LegacyIdentifyResult {
  uidHex: string;
  counterValue: number;
  cardState: CardStateRow | null;
  cmacValid: boolean;
  version: number | null;
  issuerLabel: string | null;
  issuerFingerprint: string;
  isPercard: boolean;
}

function stripK1Overrides(env: Env): Env {
  const { BOLT_CARD_K1: _k1, BOLT_CARD_K1_0: _k10, BOLT_CARD_K1_1: _k11, ...rest } = env;
  return rest as Env;
}

async function safeReadCardState(env: Env, uidHex: string): Promise<CardStateRow | null> {
  try {
    return await getCardState(env, uidHex);
  } catch (e: unknown) {
    logger.warn("Identify card: getCardState failed", { uidHex, error: getErrorMessage(e) });
    return null;
  }
}

/**
 * Outcome of the old-family scan (issue #149): exactly one reading verified,
 * none did (with the first unverified reading, as before), or more than one
 * did, which is a finding about the key set and matches nothing.
 */
export type LegacyIdentifyOutcome =
  | { kind: "match"; result: LegacyIdentifyResult }
  | { kind: "none"; result: LegacyIdentifyResult | null }
  | { kind: "ambiguous"; verified: number };

export async function identifyLegacyCard(
  pHex: string,
  cHex: string,
  env: Env,
  issuerCandidates?: KeyCandidate[],
): Promise<LegacyIdentifyOutcome> {
  const baseEnv = stripK1Overrides(env);
  const candidates = (issuerCandidates ?? getAllIssuerKeyCandidates(env)).slice(0, MAX_ISSUER_CANDIDATES);
  const validCmacHex = isValidCmacHex(cHex);
  let firstUnverified: LegacyIdentifyResult | null = null;

  // Every candidate is put to the block, so one card's state would be read
  // once per candidate that decodes to it. It is read once per request.
  const cardStates = new Map<string, Promise<CardStateRow | null>>();
  const cardStateOf = (uidHex: string): Promise<CardStateRow | null> => {
    const read = cardStates.get(uidHex);
    if (read) return read;
    const pending = safeReadCardState(env, uidHex);
    cardStates.set(uidHex, pending);
    return pending;
  };

  // Issue #149. Every reading of the block under every key is put to the
  // card's second key, and the verified ones are counted: exactly one is the
  // match, two are a finding about the key set. A reading under a wrong key
  // begins with the marker byte on about one read in 256.
  const verified: LegacyIdentifyResult[] = [];
  const seenVerified = new Set<string>();
  const consider = (result: LegacyIdentifyResult, verifyingK2: string): void => {
    const key = `${result.uidHex}:${result.counterValue}:${verifyingK2.toLowerCase()}`;
    if (seenVerified.has(key)) return;
    seenVerified.add(key);
    verified.push(result);
  };

  for (const candidate of candidates) {
    const tryEnv = { ...baseEnv, ISSUER_KEY: candidate.hex } as Env;
    const tap = extractTapDecodings(pHex, tryEnv);
    if (!tap.success) continue;

    for (const { uidHex, ctr } of tap.decodings) {
      const counterValue = parseInt(ctr, 16);
      if (!Number.isFinite(counterValue)) continue;

      const uidBytes = hexToBytes(uidHex);
      const ctrBytes = hexToBytes(ctr);
      const cardState = await cardStateOf(uidHex);
      const latestVersion = cardState?.latest_issued_version || cardState?.active_version || 1;
      const perCard = getPerCardKeys(uidHex);
      const issuerFingerprint = fingerprintHex(candidate.hex);

      if (validCmacHex) {
        const { matchedVersion } = await cmacScanVersions(uidBytes, ctrBytes, cHex, {
          k2ForVersion: async (v) => hexToBytes(deriveKeysFromHex(uidHex, candidate.hex, v).k2),
          highVersion: latestVersion,
          lowVersion: Math.max(1, latestVersion - VERSION_SCAN_RANGE),
        });

        if (matchedVersion !== null) {
          consider({
            uidHex,
            counterValue,
            cardState,
            cmacValid: true,
            version: matchedVersion,
            issuerLabel: candidate.label ?? null,
            issuerFingerprint,
            isPercard: !!perCard,
          }, deriveKeysFromHex(uidHex, candidate.hex, matchedVersion).k2);
          continue;
        }

        if (perCard?.k2) {
          const pcCmac = validateCmac(uidBytes, ctrBytes, cHex, hexToBytes(perCard.k2));
          if (pcCmac.cmac_validated) {
            consider({
              uidHex,
              counterValue,
              cardState,
              cmacValid: true,
              version: latestVersion,
              issuerLabel: candidate.label ?? perCard.card_name ?? null,
              issuerFingerprint,
              isPercard: true,
            }, perCard.k2);
            continue;
          }
        }
      }

      if (!firstUnverified) {
        firstUnverified = {
          uidHex,
          counterValue,
          cardState,
          cmacValid: false,
          version: null,
          issuerLabel: candidate.label ?? null,
          issuerFingerprint,
          isPercard: !!perCard,
        };
      }
    }
  }

  for (const entry of getUniquePerCardK1s()) {
    const tryEnv = { ...baseEnv, BOLT_CARD_K1: entry.k1 } as Env;
    const tap = extractTapDecodings(pHex, tryEnv);
    if (!tap.success) continue;

    for (const { uidHex, ctr } of tap.decodings) {
      const perCard = getPerCardKeys(uidHex);
      if (!perCard) continue;

      const counterValue = parseInt(ctr, 16);
      if (!Number.isFinite(counterValue)) continue;

      const cardState = await cardStateOf(uidHex);
      const issuerFingerprint = fingerprintHex(entry.k1);
      const cmacValid = validCmacHex
        ? validateCmac(hexToBytes(uidHex), hexToBytes(ctr), cHex, hexToBytes(perCard.k2)).cmac_validated
        : false;

      const result: LegacyIdentifyResult = {
        uidHex,
        counterValue,
        cardState,
        cmacValid,
        version: cmacValid ? 1 : null,
        issuerLabel: perCard.card_name || "per-card import",
        issuerFingerprint,
        isPercard: true,
      };

      if (cmacValid) {
        consider(result, perCard.k2);
        continue;
      }
      if (!firstUnverified) firstUnverified = result;
    }
  }

  if (verified.length === 1) return { kind: "match", result: verified[0]! };

  if (verified.length > 1) {
    logger.warn("Legacy scan refused: two candidate keys both verified the tap (issue #149)", {
      verified: verified.length,
      uids: [...new Set(verified.map((result) => result.uidHex))],
      issuerFingerprints: [...new Set(verified.map((result) => result.issuerFingerprint))],
    });
    return { kind: "ambiguous", verified: verified.length };
  }

  return { kind: "none", result: firstUnverified };
}

/**
 * The old families, as today's fallback: the answer of the one reading of
 * theirs that verified; the refusal when two did (issue #149); the answer
 * without a match for a reading that decoded under an old family and did not
 * verify (as before); or null when the scan has nothing to answer with.
 */
async function legacyFamilyAnswer(pHex: string, cHex: string, env: Env): Promise<Response | null> {
  try {
    const legacy = await identifyLegacyCard(pHex, cHex, env);
    if (legacy.kind === "ambiguous") return ambiguousTapResponse();
    if (legacy.kind === "match") return buildLegacyIdentifyResponse(legacy.result);
    if (legacy.result) return buildLegacyIdentifyResponse(legacy.result);
  } catch (e: unknown) {
    logger.warn("Identify card: legacy issuer scan failed", { error: getErrorMessage(e) });
  }
  return null;
}

function buildLegacyIdentifyResponse(legacy: LegacyIdentifyResult): Response {
  const source = legacy.isPercard ? "legacy_percard" : "legacy_issuer";
  const attempt: Record<string, unknown> = {
    source,
    version: legacy.version,
    cmac_validated: legacy.cmacValid,
    issuer_label: legacy.issuerLabel,
    issuerKeyFingerprint: legacy.issuerFingerprint,
    is_percard: legacy.isPercard,
    legacy_family: true,
    card_state: legacy.cardState?.state || "unknown",
  };

  return jsonResponse({
    uid: legacy.uidHex,
    counter: legacy.counterValue,
    card_state: legacy.cardState?.state || "unknown",
    active_version: legacy.cardState?.active_version || null,
    latest_issued_version: legacy.cardState?.latest_issued_version || null,
    matched: legacy.cmacValid ? attempt : null,
    all_attempts: [attempt],
    legacy_family: true,
    issuer_label: legacy.issuerLabel,
    issuer_fingerprint: legacy.issuerFingerprint,
    is_percard: legacy.isPercard,
  });
}

/**
 * The diagnostic for one reading of the block, as it runs for a single reading
 * today: card state, the configured K2, and the deterministic versions. A
 * reading with a verified attempt is the match (issue #149). Without one, the
 * refusal is today's answer for that reading: the old families, else its
 * attempts. It is built only if it is the reading that gets answered.
 */
async function identifyReading(pHex: string, cHex: string, env: Env, reading: TapDecoding): Promise<TapProbe<Response, () => Promise<Response>>> {
  const { uidHex, ctr } = reading;
  const uidBytes = hexToBytes(uidHex);
  const ctrBytes = hexToBytes(ctr);
  const counterValue = parseInt(ctr, 16);
  if (!Number.isFinite(counterValue)) return { verified: false, refusal: async () => errorResponse("Invalid counter value", 400) };

  const cardState = await safeReadCardState(env, uidHex);

  const results: Array<Record<string, unknown>> = [];

  if (cardState && cardState.state !== CARD_STATE.TERMINATED) {
    const activeVersion = resolveActiveVersion(cardState);
    let config: CardConfig | null | undefined;
    try {
      config = await getUidConfig(uidHex, env, activeVersion);
    } catch (e: unknown) {
      logger.warn("Identify card: getUidConfig failed", { uidHex, error: getErrorMessage(e) });
    }

    if (config && config.K2) {
      const cmac = validateCmac(uidBytes, ctrBytes, cHex, hexToBytes(config.K2 as string));
      results.push({
        source: "config",
        version: activeVersion,
        cmac_validated: cmac.cmac_validated,
        payment_method: config.payment_method,
        card_state: cardState.state,
        active_version: activeVersion,
      });
    }
  }

  const keyCache = new Map<number, { k0: string; k1: string; k2: string; k3: string; k4: string; cardKey: string; id: string }>();
  let detAttempts: Array<{ version: number; cmac_validated: boolean }> = [];
  try {
    const scanResult: { matchedVersion: number | null; attempts: Array<{ version: number; cmac_validated: boolean }> } = await cmacScanVersions(uidBytes, ctrBytes, cHex, {
      k2ForVersion: async (v: number) => {
        try {
          const keys = getDeterministicKeys(uidHex, env, v);
          keyCache.set(v, keys);
          return hexToBytes(keys.k2);
        } catch (e: unknown) {
          logger.warn("Identify card: key derivation failed", { uidHex, version: v, error: getErrorMessage(e) });
          return new Uint8Array(16);
        }
      },
      highVersion: VERSION_SCAN_RANGE,
      lowVersion: 1,
      stopOnFirst: false,
    });
    detAttempts = scanResult.attempts;
  } catch (e: unknown) {
    logger.warn("Identify card: CMAC scan failed", { uidHex, error: getErrorMessage(e) });
  }

  for (const attempt of detAttempts) {
    if (attempt.cmac_validated && keyCache.has(attempt.version)) {
      results.push({
        source: "deterministic",
        version: attempt.version,
        cmac_validated: true,
        id: keyCache.get(attempt.version)!.id,
      });
    }
  }

  const match = results.find((r: Record<string, unknown>) => r.cmac_validated);

  if (match) {
    return {
      verified: true,
      value: jsonResponse({
        uid: uidHex,
        counter: counterValue,
        card_state: cardState?.state || "unknown",
        active_version: cardState?.active_version || null,
        latest_issued_version: cardState?.latest_issued_version || null,
        matched: match,
        all_attempts: results,
      }),
    };
  }

  return {
    verified: false,
    refusal: async () => {
      const legacy = await legacyFamilyAnswer(pHex, cHex, env);
      if (legacy) return legacy;
      return jsonResponse({
        uid: uidHex,
        counter: counterValue,
        card_state: cardState?.state || "unknown",
        active_version: cardState?.active_version || null,
        latest_issued_version: cardState?.latest_issued_version || null,
        matched: null,
        all_attempts: results,
      });
    },
  };
}

export async function handleIdentifyCard(request: Request, env: Env): Promise<Response> {
  const bodyResult = await parseValidatedBody<CardTapBody>(request, cardTapBodySchema);
  let pHex: string;
  let cHex: string;
  if (bodyResult.ok) {
    pHex = bodyResult.data.p;
    cHex = bodyResult.data.c;
  } else {
    const url = new URL(request.url);
    pHex = url.searchParams.get("p") || "";
    cHex = url.searchParams.get("c") || "";
    if (!pHex || !cHex) {
      return errorResponse(MISSING_PARAMS_MSG);
    }
  }

  if (!isEvenHex(cHex)) {
    return errorResponse("Invalid card data", 400);
  }

  const tap = extractTapDecodings(pHex, env);
  if (!tap.success || tap.decodings.length === 0) {
    // Nothing decodes under the configured keys, or the block is malformed:
    // the old families are scanned, as before.
    const legacy = await legacyFamilyAnswer(pHex, cHex, env);
    if (legacy) return legacy;
    return errorResponse(tap.success ? UNDECODABLE_TAP_MSG : tap.error);
  }

  // Issue #149: the block may decode under more than one candidate key. Every
  // reading gets the diagnostic and the one with a verified attempt is the
  // card. No reading verifies: the first reading's answer is returned, as a
  // single reading gets it today. Two verify: nothing is named and the
  // finding is logged; the first of two is never picked.
  const selection = await selectVerifiedTap(tap.decodings, (reading) => identifyReading(pHex, cHex, env, reading));

  if (selection.kind === "none") {
    const first = selection.first;
    if (!first) return errorResponse(UNDECODABLE_TAP_MSG, 400);
    return await first.refusal();
  }

  if (selection.kind === "ambiguous") {
    logAmbiguousTap("identify-card", tap.decodings, selection.verified);
    return ambiguousTapResponse();
  }

  return selection.value;
}
