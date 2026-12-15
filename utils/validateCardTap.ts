import { extractTapDecodings, selectVerifiedTap, validateCmac, validateCmacWithPercardFallback, buildMacWindowData, logAmbiguousTap, AMBIGUOUS_TAP_MSG, UNDECODABLE_TAP_MSG } from "../boltCardHelper.js";
import type { TapDecoding, TapProbe } from "../boltCardHelper.js";
import type { CardStateRow, CardConfig, Env, CounterCheckResult } from "../types/core.js";
import { getErrorMessage } from "../utils/logger.js";
import { hexToBytes } from "../cryptoutils.js";
import { getUidConfig } from "../getUidConfig.js";
import { getDeterministicKeys } from "../keygenerator.js";
import { getCardState, checkAndAdvanceCounter, recordTapRead, authenticatingKeyVersion, activateCardProvingKeys } from "../replayProtection.js";
import { logger } from "../utils/logger.js";
import { isFlagOn } from "./envFlags.js";
import { CARD_STATE } from "./constants.js";
import { detectCardVersion } from "./versionDetection.js";

interface ValidateCardTapOptions {
  pHex: string;
  cHex: string;
  context?: string;
}

interface ValidateCardTapSuccess {
  ok: true;
  uidHex: string;
  counterValue: number;
  activeVersion: number;
  config: CardConfig;
  cardState: CardStateRow;
}

interface ValidateCardTapFailure {
  ok: false;
  status: number;
  error: string;
}

export type ValidateCardTapResult = ValidateCardTapSuccess | ValidateCardTapFailure;

/** What the operator tap learned about one reading of the block, up to the card's K2 (issue #149). */
interface AuthenticatedTap {
  uidHex: string;
  counterValue: number;
  activeVersion: number;
  config: CardConfig;
  cardState: CardStateRow;
  keyVersion: number;
}

/**
 * One reading of the block, through the checks a single reading gets today and
 * in the same order: card state, key version (with the activation a proven key
 * triggers, where it happens today: right after that reading's own MAC proof),
 * card configuration and the card's K2. A reading that comes through is
 * verified; any other meets the refusal a single reading gets today.
 */
async function authenticateReading(request: Request, env: Env, cHex: string, context: string, reading: TapDecoding): Promise<TapProbe<AuthenticatedTap, ValidateCardTapResult>> {
  const { uidHex, ctr } = reading;
  const counterValue = parseInt(ctr, 16);

  let cardState: CardStateRow;
  try {
    cardState = await getCardState(env, uidHex);
  } catch (error: unknown) {
    logger.error(`${context}: card state check failed`, { uidHex, error: getErrorMessage(error) });
    return { verified: false, refusal: { ok: false, status: 503, error: "Card state unavailable" } };
  }

  if (cardState.state === CARD_STATE.TERMINATED) {
    return { verified: false, refusal: { ok: false, status: 403, error: "Card has been terminated" } };
  }

  if (cardState.state === CARD_STATE.WIPE_REQUESTED) {
    return { verified: false, refusal: { ok: false, status: 403, error: "Card is pending wipe — re-program before use" } };
  }

  let activeVersion: number;
  if (cardState.state === CARD_STATE.KEYS_DELIVERED) {
    const keys = getDeterministicKeys(uidHex, env, cardState.latest_issued_version);
    const { cmac_validated } = validateCmac(
      hexToBytes(uidHex),
      hexToBytes(ctr),
      cHex,
      hexToBytes(keys.k2),
      buildMacWindowData(request.url, cHex),
    );
    if (cmac_validated) {
      // Activation and K2 persistence in one step: the Durable Object forgets
      // the previous keys' claims in the same write when this is the newest version.
      activeVersion = cardState.latest_issued_version;
      await activateCardProvingKeys(env, uidHex, activeVersion, keys.k2);
    } else {
      // Fallback: scan versions for physical cards that can't change keys
      // after server-side reactivation (e.g., deliverKeys advanced the version
      // but the physical card is still at v1).
      const detectedVersion = /^[0-9a-fA-F]{16}$/.test(cHex)
        ? await detectCardVersion(uidHex, ctr, cHex, env, cardState.latest_issued_version)
        : null;
      if (detectedVersion !== null) {
        activeVersion = detectedVersion;
        const detectedKeys = getDeterministicKeys(uidHex, env, detectedVersion);
        await activateCardProvingKeys(env, uidHex, activeVersion, detectedKeys.k2);
      } else {
        return { verified: false, refusal: { ok: false, status: 403, error: "Card version mismatch — try again or re-program card" } };
      }
    }
  } else if (cardState.state === CARD_STATE.ACTIVE || cardState.state === CARD_STATE.DISCOVERED) {
    activeVersion = cardState.active_version || 1;
  } else {
    activeVersion = 1;
  }

  let config: CardConfig | null;
  try {
    config = (await getUidConfig(uidHex, env, activeVersion)) as CardConfig | null;
  } catch (error: unknown) {
    logger.error(`${context}: card config check failed`, { uidHex, error: getErrorMessage(error) });
    return { verified: false, refusal: { ok: false, status: 503, error: "Card configuration unavailable" } };
  }
  if (!config) {
    logger.warn(`${context}: UID not found in config`, { uidHex });
    return { verified: false, refusal: { ok: false, status: 404, error: "Card not registered" } };
  }

  if (config.K2) {
    const { cmac_validated, cmac_error } = validateCmacWithPercardFallback(
      hexToBytes(uidHex),
      hexToBytes(ctr),
      cHex,
      hexToBytes(config.K2),
      env,
      buildMacWindowData(request.url, cHex),
    );
    if (!cmac_validated) {
      logger.warn(`${context}: CMAC validation failed`, { uidHex, error: cmac_error });
      return { verified: false, refusal: { ok: false, status: 403, error: "Card authentication failed" } };
    }
  }

  // The counter mark and the read row belong to the key version that
  // authenticated this tap (C3e): the K2 that just validated it.
  const keyVersion: number = config.K2 ? authenticatingKeyVersion(uidHex, config.K2, env, cardState) : activeVersion;

  return { verified: true, value: { uidHex, counterValue, activeVersion, config, cardState, keyVersion } };
}

export async function validateCardTap(request: Request, env: Env, { pHex, cHex, context = "tap" }: ValidateCardTapOptions): Promise<ValidateCardTapResult> {
  if (!pHex || !cHex) {
    return { ok: false, status: 400, error: "Missing card parameters (p and c required)" };
  }

  const tap = extractTapDecodings(pHex, env);
  if (!tap.success) {
    logger.warn(`${context}: failed to decrypt card`, { error: tap.error });
    return { ok: false, status: 400, error: "Could not read card — decryption failed" };
  }

  // Issue #149: the block may decode under more than one candidate key. Every
  // reading is put to the card's second key and the one that verifies is the
  // card. No reading verifies: the first reading's refusal is the answer, as
  // a single reading gets it today. Two verify: the tap is refused and the
  // finding is logged; the first of two is never picked.
  const selection = await selectVerifiedTap(tap.decodings, (reading) => authenticateReading(request, env, cHex, context, reading));

  if (selection.kind === "none") {
    if (!selection.first) {
      logger.warn(`${context}: failed to decrypt card`, { error: UNDECODABLE_TAP_MSG });
      return { ok: false, status: 400, error: "Could not read card — decryption failed" };
    }
    return selection.first.refusal;
  }

  if (selection.kind === "ambiguous") {
    logAmbiguousTap(context, tap.decodings, selection.verified);
    return { ok: false, status: 403, error: AMBIGUOUS_TAP_MSG };
  }

  const { uidHex, counterValue, activeVersion, config, cardState, keyVersion } = selection.value;

  let replayResult: CounterCheckResult;
  try {
    replayResult = await checkAndAdvanceCounter(env, uidHex, counterValue, { keyVersion });
  } catch (error: unknown) {
    logger.error(`${context}: replay protection check failed`, { uidHex, counterValue, error: getErrorMessage(error) });
    return { ok: false, status: 503, error: "Replay protection unavailable" };
  }
  // DESIGN DECISION: Replay enforcement is intentionally disabled by default for
  // operator handlers. The same physical NFC tap (same counter) must be usable across
  // multiple operations — e.g., top-up then POS charge. Operators may also need
  // to retry a tap if a network error occurred mid-operation.
  //
  // Security is NOT weakened because:
  // - Financial operations (topup/charge/refund) are individually authorized
  //   via operator session + CSRF token
  // - Balance updates are atomic per-DO (single-threaded)
  // - The replay counter is still advanced and logged for audit
  //
  // REPLAY_ENFORCE (audit #10, default OFF): when the flag is on, a rejected
  // counter is a hard 409 instead of log-and-continue — SPEC.md:39 "must only
  // accept an increasing counter value" (the Go reference behavior).
  if (!replayResult.accepted) {
    if (isFlagOn(env.REPLAY_ENFORCE)) {
      logger.warn(`${context}: replay detected — rejecting (REPLAY_ENFORCE)`, { uidHex, counterValue, reason: replayResult.reason, lastCounter: replayResult.lastCounter });
      return { ok: false, status: 409, error: "Tap replay detected — counter must increase" };
    }
    logger.warn(`${context}: replay detected — continuing (replay enforcement disabled by design, see AGENTS.md)`, { uidHex, counterValue, reason: replayResult.reason, lastCounter: replayResult.lastCounter });
  }

  recordTapRead(env, uidHex, counterValue, {
    userAgent: request.headers.get("user-agent"),
    requestUrl: request.url,
    keyVersion,
  }).catch((e: unknown) => logger.warn(`Failed to record ${context} tap`, { uidHex, counterValue, error: getErrorMessage(e) }));

  return {
    ok: true,
    uidHex,
    counterValue,
    activeVersion,
    config,
    cardState,
  };
}
