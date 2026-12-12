import { extractUIDAndCounter, validateCmac, validateCmacWithPercardFallback, buildMacWindowData } from "../boltCardHelper.js";
import type { CardStateRow, CardConfig, Env, CounterCheckResult } from "../types/core.js";
import { getErrorMessage } from "../utils/logger.js";
import { hexToBytes } from "../cryptoutils.js";
import { getUidConfig } from "../getUidConfig.js";
import { getDeterministicKeys } from "../keygenerator.js";
import { getCardState, checkAndAdvanceCounter, recordTapRead, authenticatingKeyVersion } from "../replayProtection.js";
import { doStateTransition, doPost, getCardStub, legacyCardState } from "../card/doFacade.js";
import type { DoRequestBody } from "../durableObjects/cardReplay/routes.js";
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

/**
 * Activate a key-delivered card at the version its tap proved. Shared by
 * step 1 and the operator taps, so the two cannot diverge.
 *
 * The proven K2 is stored first. Once it is, data signed with the previous
 * keys fails authentication. Claims and counter marks are filed per key
 * version and are never deleted (C3e,
 * docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md): a tap of the
 * previous keys is refused by its own version's claims even if it does
 * authenticate, and a re-programmed card is not blocked by them.
 */
export async function activateCardProvingKeys(env: Env, uidHex: string, activeVersion: number, provenK2: string): Promise<void> {
  let k2Stored = false;
  try {
    k2Stored = (await doPost(getCardStub(env, uidHex), "/set-k2", { K2: provenK2 })).ok;
  } catch (error: unknown) {
    logger.warn("Failed to store the proven K2 before activation", { uidHex, version: activeVersion, error: getErrorMessage(error) });
  }
  const body: DoRequestBody<"/activate"> & { proves_new_keys?: boolean } = { active_version: activeVersion };
  if (k2Stored) body.proves_new_keys = true;
  await doStateTransition(env, uidHex, "/activate", body, "Card activation failed", {
    legacyFallback: { ...legacyCardState, state: CARD_STATE.ACTIVE, active_version: activeVersion },
    indexMetadata: { state: CARD_STATE.ACTIVE },
  });
}

export async function validateCardTap(request: Request, env: Env, { pHex, cHex, context = "tap" }: ValidateCardTapOptions): Promise<ValidateCardTapResult> {
  if (!pHex || !cHex) {
    return { ok: false, status: 400, error: "Missing card parameters (p and c required)" };
  }

  const decryption = extractUIDAndCounter(pHex, env);
  if (!decryption.success) {
    logger.warn(`${context}: failed to decrypt card`, { error: decryption.error });
    return { ok: false, status: 400, error: "Could not read card — decryption failed" };
  }

  const { uidHex, ctr } = decryption;
  const counterValue = parseInt(ctr, 16);

  let cardState: CardStateRow;
  try {
    cardState = await getCardState(env, uidHex);
  } catch (error: unknown) {
    logger.error(`${context}: card state check failed`, { uidHex, error: getErrorMessage(error) });
    return { ok: false, status: 503, error: "Card state unavailable" };
  }

  if (cardState.state === CARD_STATE.TERMINATED) {
    return { ok: false, status: 403, error: "Card has been terminated" };
  }

  if (cardState.state === CARD_STATE.WIPE_REQUESTED) {
    return { ok: false, status: 403, error: "Card is pending wipe — re-program before use" };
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
        return { ok: false, status: 403, error: "Card version mismatch — try again or re-program card" };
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
    return { ok: false, status: 503, error: "Card configuration unavailable" };
  }
  if (!config) {
    logger.warn(`${context}: UID not found in config`, { uidHex });
    return { ok: false, status: 404, error: "Card not registered" };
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
      return { ok: false, status: 403, error: "Card authentication failed" };
    }
  }

  // The counter mark and the read row belong to the key version that
  // authenticated this tap (C3e): the K2 that just validated it.
  const keyVersion: number = config.K2 ? authenticatingKeyVersion(uidHex, config.K2, env, cardState) : activeVersion;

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
