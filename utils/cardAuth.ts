import { extractTapDecodings, selectVerifiedTap, validateCmacWithPercardFallback, buildMacWindowData, isEvenHex, logAmbiguousTap, AMBIGUOUS_TAP_MSG } from "../boltCardHelper.js";
import type { TapDecoding } from "../boltCardHelper.js";
import type { CardStateRow, CardConfig, Env } from "../types/core.js";
import { getErrorMessage } from "../utils/logger.js";
import { hexToBytes } from "../cryptoutils.js";
import { getUidConfig } from "../getUidConfig.js";
import { getCardState, resolveActiveVersion } from "../replayProtection.js";
import { logger } from "./logger.js";
import { CARD_STATE } from "./constants.js";

interface ResolveCardIdentityOptions {
  activeVersion?: number;
  requireState?: boolean;
  skipCmac?: boolean;
  context?: string;
  requestUrl?: string;
  /**
   * The caller's own authenticated stage for a reading the card's configured
   * K2 did not verify. Consulted only with `skipCmac` (issue #149): it says
   * whether the reading is verified all the same, by the same check the caller
   * would run on a single reading. Without it such a reading is unverified.
   */
  verify?: (candidate: ResolveSuccess) => Promise<boolean>;
}

interface ResolveSuccess {
  ok: true;
  uidHex: string;
  ctr: string;
  counterValue: number;
  config: CardConfig;
  cmac_validated: boolean;
  cardState?: CardStateRow;
  activeVersion?: number;
}

interface ResolveFailure {
  ok: false;
  status: number;
  error: string;
}

export type ResolveResult = ResolveSuccess | ResolveFailure;

/** Today's pipeline for one reading of the block, from the identifier to the card's K2. */
async function resolveReading(
  reading: TapDecoding,
  cHex: string,
  env: Env,
  forcedVersion: number | undefined,
  requireState: boolean,
  skipCmac: boolean,
  context: string,
  requestUrl: string | undefined,
): Promise<ResolveResult> {
  const { uidHex, ctr } = reading;
  const counterValue = parseInt(ctr, 16);
  if (!Number.isFinite(counterValue)) return { ok: false, status: 400, error: "Invalid counter value" };

  let cardState: CardStateRow | null = null;
  if (requireState) {
    try {
      cardState = await getCardState(env, uidHex);
    } catch (error: unknown) {
      logger.error(`${context}: card state check failed`, { uidHex, error: getErrorMessage(error) });
      return { ok: false, status: 503, error: "Card state unavailable" };
    }
  }

  const activeVersion = forcedVersion || (cardState ? resolveActiveVersion(cardState) : undefined);

  let config: CardConfig | null;
  try {
    config = await getUidConfig(uidHex, env, activeVersion) as CardConfig | null;
  } catch (e: unknown) {
    logger.error(`${context}: getUidConfig failed`, { uidHex, error: getErrorMessage(e) });
    return { ok: false, status: 503, error: "Card configuration unavailable" };
  }

  if (!config || !config.K2) {
    return { ok: false, status: 404, error: "Card configuration not found" };
  }

  const windowData = requestUrl ? buildMacWindowData(requestUrl, cHex) : null;
  const { cmac_validated, cmac_error } = validateCmacWithPercardFallback(
    hexToBytes(uidHex),
    hexToBytes(ctr),
    cHex,
    hexToBytes(config.K2),
    env,
    windowData,
  );

  if (!skipCmac && !cmac_validated) {
    logger.warn(`${context}: CMAC validation failed`, { uidHex, error: cmac_error });
    return { ok: false, status: 403, error: cmac_error || "CMAC validation failed" };
  }

  const result: ResolveSuccess = { ok: true, uidHex, ctr, counterValue, config, cmac_validated };
  if (cardState) result.cardState = cardState;
  if (activeVersion !== undefined) result.activeVersion = activeVersion;
  return result;
}

export async function resolveCardIdentity(
  pHex: string | undefined,
  cHex: string | undefined,
  env: Env,
  { activeVersion: forcedVersion, requireState = false, skipCmac = false, context = "card-auth", requestUrl, verify }: ResolveCardIdentityOptions = {}
): Promise<ResolveResult> {
  if (!pHex || !cHex) {
    return { ok: false, status: 400, error: "Missing card parameters (p and c required)" };
  }

  // Hex gate BEFORE any crypto: a well-formed-length but non-hex c= used to
  // throw inside verifyCmac's hexToBytes and surface as an "Internal error"
  // 500 (audit finding #9) — the p= path already answered 400 for the same
  // input class. Same bucket, no new failure taxonomy.
  if (!isEvenHex(pHex) || !isEvenHex(cHex)) {
    return { ok: false, status: 400, error: "Invalid card data" };
  }

  const tap = extractTapDecodings(pHex, env);
  if (!tap.success) {
    return { ok: false, status: 400, error: "Invalid card data" };
  }

  // Issue #149: every reading of the block is put to the card's K2 and the
  // authenticated stage selects. A reading is verified when its MAC verifies.
  // With `skipCmac` the caller waived the MAC and runs its own check on what
  // comes back; among several readings that check cannot select here, so the
  // caller may hand it over as `verify`. When no reading verifies, the first
  // reading's answer is returned, which is what a single reading gets today:
  // a caller that skips the MAC keeps today's behaviour, and its own check
  // still decides (a reading that is not the card's fails it).
  const ambiguous: ResolveFailure = { ok: false, status: 403, error: AMBIGUOUS_TAP_MSG };
  const selection = await selectVerifiedTap(tap.decodings, async (reading) => {
    const result = await resolveReading(reading, cHex, env, forcedVersion, requireState, skipCmac, context, requestUrl);
    if (result.ok && (result.cmac_validated || (skipCmac && verify && (await verify(result))))) {
      return { verified: true, value: result };
    }
    return { verified: false, refusal: result };
  });

  if (selection.kind === "one") return selection.value;

  if (selection.kind === "ambiguous") {
    logAmbiguousTap(context, tap.decodings, selection.verified);
    return ambiguous;
  }

  if (!selection.first) {
    return { ok: false, status: 400, error: "Invalid card data" };
  }
  return selection.first.refusal;
}
