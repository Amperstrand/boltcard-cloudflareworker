import { logger } from "../utils/logger.js";
import type { CardStateRow, CardConfig, OpResult, Env, SessionPayload } from "../types/core.js";
import { getErrorMessage } from "../utils/logger.js";
import { jsonResponse, errorResponse } from "../utils/responses.js";
import { deriveKeysFromHex } from "../keygenerator.js";
import { getUidConfig } from "../getUidConfig.js";
import { getCardState, getCardConfig, terminateCard, requestWipe, creditCard, resolveActiveVersion, resolveLatestVersion } from "../replayProtection.js";
import { validateUid, getRequestOrigin } from "../utils/validation.js";
import { DEFAULT_PULL_PAYMENT_ID, CARD_STATE, PAYMENT_METHOD, UID_VALIDATION_MSG, CASHU_OPERATOR_REFUSAL, isCardUsable } from "../utils/constants.js";
import { handleOpFailure, logSuccess, validateAmount } from "../utils/cardHandler.js";
import { recordAuditEvent } from "../utils/auditLog.js";

function resolvePullPaymentId(env: Env, cardConfig: CardConfig | null): string {
  return cardConfig?.pull_payment_id || env.DEFAULT_PULL_PAYMENT_ID || DEFAULT_PULL_PAYMENT_ID;
}

function buildProgrammingEndpoint(requestOrigin: string, pullPaymentId: string): string {
  return `${requestOrigin}/api/v1/pull-payments/${pullPaymentId}/boltcards?onExisting=UpdateVersion`;
}

async function getCardProgrammingEndpoint(env: Env, uidHex: string, requestOrigin: string): Promise<{ cardConfig: CardConfig | null; pullPaymentId: string; programmingEndpoint: string }> {
  const cardConfig: CardConfig | null = await getCardConfig(env, uidHex);
  const pullPaymentId: string = resolvePullPaymentId(env, cardConfig);
  return { cardConfig, pullPaymentId, programmingEndpoint: buildProgrammingEndpoint(requestOrigin, pullPaymentId) };
}

function normalizeSubmittedUid(rawUid: string): string | null {
  return validateUid(typeof rawUid === "string" ? rawUid.replace(/:/g, "") : "");
}

export async function handleTerminateAction(rawUid: string, env: Env, request: Request, session?: SessionPayload): Promise<Response> {
  const requestOrigin = getRequestOrigin(request);
  const uidHex: string | null = normalizeSubmittedUid(rawUid);
  if (!uidHex) {
    return errorResponse(UID_VALIDATION_MSG, 400);
  }

  try {
    const cardState: CardStateRow = await getCardState(env, uidHex);
    // A card that a tap discovered is served like an active one, so the operator stops it the same way (issue #208).
    if (!isCardUsable(cardState.state) && cardState.state !== CARD_STATE.WIPE_REQUESTED) {
      return errorResponse(`Card is in '${cardState.state}' state, cannot terminate. Only active, discovered or wipe_requested cards can be terminated.`, 400);
    }

    await terminateCard(env, uidHex);
    await recordAuditEvent(env, { action: "terminate", uidHex, operatorShiftId: session?.shiftId, details: { via: "login_page", previous_state: cardState.state } });

    const newState: CardStateRow = await getCardState(env, uidHex);
    const { programmingEndpoint }: { programmingEndpoint: string } = await getCardProgrammingEndpoint(env, uidHex, requestOrigin);

    logger.info("Card terminated via wipe confirmation", { uidHex, previousVersion: cardState.active_version, newVersion: newState.latest_issued_version });

    return jsonResponse({
      success: true,
      uidHex,
      cardState: newState.state,
      keyVersion: resolveLatestVersion(newState) || resolveActiveVersion(cardState),
      programmingEndpoint,
    });
  } catch (err: unknown) {
    logger.error("Terminate action failed", { uidHex, error: getErrorMessage(err) });
    return errorResponse("Internal error", 500);
  }
}

export async function handleRequestWipeAction(rawUid: string, env: Env, request: Request, session?: SessionPayload): Promise<Response> {
  const requestOrigin = getRequestOrigin(request);
  const uidHex: string | null = normalizeSubmittedUid(rawUid);
  if (!uidHex) {
    return errorResponse(UID_VALIDATION_MSG, 400);
  }

  try {
    const cardState: CardStateRow = await getCardState(env, uidHex);
    // A card that a tap discovered is served like an active one, with the keys of the version it is served with (issue #208).
    if (!isCardUsable(cardState.state)) {
      return errorResponse(`Card is in '${cardState.state}' state. Only active or discovered cards can request wipe keys.`, 400);
    }

    const version: number = resolveActiveVersion(cardState);
    if (!env.ISSUER_KEY) {
      return errorResponse("Not configured: missing issuer key", 500);
    }
    const keys: { k0: string; k1: string; k2: string; k3: string; k4: string; cardKey: string } = deriveKeysFromHex(uidHex, env.ISSUER_KEY, version);

    await requestWipe(env, uidHex);
    await recordAuditEvent(env, { action: "request_wipe", uidHex, operatorShiftId: session?.shiftId, details: { via: "login_page", previous_state: cardState.state, version } });

    const endpointUrl: string = `${requestOrigin}/api/keys?uid=${uidHex}&format=boltcard`;
    const { programmingEndpoint }: { programmingEndpoint: string } = await getCardProgrammingEndpoint(env, uidHex, requestOrigin);

    logger.info("Wipe keys fetched", { uidHex, version });

    return jsonResponse({
      success: true,
      uidHex,
      cardState: CARD_STATE.WIPE_REQUESTED,
      keyVersion: version,
      k0: keys.k0,
      k1: keys.k1,
      k2: keys.k2,
      k3: keys.k3,
      k4: keys.k4,
      programmingEndpoint,
      wipeDeeplink: `boltcard://reset?url=${encodeURIComponent(endpointUrl)}`,
      wipeJson: JSON.stringify({
        version: version,
        action: "wipe",
        k0: keys.k0.toLowerCase(),
        k1: keys.k1.toLowerCase(),
        k2: keys.k2.toLowerCase(),
        k3: keys.k3.toLowerCase(),
        k4: keys.k4.toLowerCase(),
      }, null, 2),
    });
  } catch (err: unknown) {
    logger.error("Wipe action failed", { uidHex, error: getErrorMessage(err) });
    return errorResponse("Internal error", 500);
  }
}

export async function handleTopUpAction(rawUid: string, rawAmount: unknown, env: Env, session?: SessionPayload, idempotencyKey?: string): Promise<Response> {
  const uidHex: string | null = normalizeSubmittedUid(rawUid);
  if (!uidHex) return errorResponse(UID_VALIDATION_MSG, 400);

  const amount: number | Response = validateAmount(rawAmount, env);
  if (amount instanceof Response) return amount;

  let config: CardConfig | null;
  try {
    config = await getUidConfig(uidHex, env);
  } catch (err: unknown) {
    logger.error("Login top-up: card config check failed", { uidHex, error: getErrorMessage(err) });
    return errorResponse("Card configuration unavailable", 503);
  }
  if (config?.payment_method === PAYMENT_METHOD.CASHU) {
    return errorResponse(CASHU_OPERATOR_REFUSAL, 400);
  }

  const shiftId = session?.shiftId || "unknown";
  try {
    const result = await creditCard(env, uidHex, amount, "Manual top-up via login page", idempotencyKey);
    const failure = handleOpFailure(result, "topup", uidHex, amount, "Login top-up", "Top-up failed");
    if (failure) return failure;

    const newBalance = result.balance ?? 0;
    const replayed = result.idempotentReplay === true;
    if (replayed) {
      logger.warn("Login top-up retry absorbed: the operation was already applied", { action: "topup", uidHex, amount, shiftId });
    }
    const replayDetail = replayed ? { idempotentReplay: true } : {};
    const shiftDedupeKey = idempotencyKey ? `${uidHex}:topup:${idempotencyKey}` : undefined;
    await logSuccess(env, "topup", uidHex, shiftId, { amount, balance: newBalance, via: "login_page", ...replayDetail }, shiftDedupeKey);

    return jsonResponse({
      success: true,
      balance: newBalance,
      message: replayed ? "This top-up was already applied; showing its result" : `Credited ${amount} units`,
      ...replayDetail,
    });
  } catch (e: unknown) {
    logger.error("Top-up failed", { uidHex, amountMsat: amount, error: getErrorMessage(e) });
    return errorResponse("Top-up failed", 500);
  }
}

export { resolvePullPaymentId, buildProgrammingEndpoint, normalizeSubmittedUid, getCardProgrammingEndpoint };
