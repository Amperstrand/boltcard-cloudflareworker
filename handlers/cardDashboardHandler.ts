import type { CardStateRow, CardConfig, Env, BalanceResult, AnalyticsResult } from "../types/core.js";
import { getErrorMessage } from "../utils/logger.js";
import { hexToBytes } from "../cryptoutils.js";
import { getUidConfig } from "../getUidConfig.js";
import { logger } from "../utils/logger.js";
import { htmlResponse, jsonResponse, errorResponse } from "../utils/responses.js";
import { parseValidatedBody, cardLockBodySchema, cardReactivateBodySchema, type CardTapBody } from "../utils/schemas.js";
import { getCardState, getCardConfig, safeGetBalance, getAnalytics, terminateCard, deliverKeys, resolveActiveVersion, resolveLatestVersion } from "../replayProtection.js";
import { buildMaskedUid } from "../utils/validation.js";
import { renderCardDashboardPage } from "../templates/cardDashboardPage.js";
import { CARD_STATE, KEY_PROVENANCE, PAYMENT_METHOD } from "../utils/constants.js";
import { getCurrencyLabel, getCurrencyDecimals } from "../utils/currency.js";
import { getUnifiedHistory, type HistoryEntry } from "../utils/history.js";
import { resolveCardIdentity, type ResolveResult } from "../utils/cardAuth.js";
import { detectCardVersion } from "../utils/versionDetection.js";
import { cardInfoRequiresCmac } from "../utils/envFlags.js";

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  [PAYMENT_METHOD.FAKEWALLET]: "Internal Wallet",
  [PAYMENT_METHOD.CLNREST]: "Lightning Node",
  [PAYMENT_METHOD.PROXY]: "Proxy Relay",
  [PAYMENT_METHOD.LNURLPAY]: "POS Card",
  [PAYMENT_METHOD.TWOFACTOR]: "2FA Token",
};

async function resolveCardAuth(data: CardTapBody, env: Env, endpoint: string, requestUrl?: string): Promise<{ error?: Response; uidHex?: string; ctr?: string; cardState?: CardStateRow; config?: CardConfig; activeVersion?: number }> {
  const { p: pHex, c: cHex } = data;
  const auth: ResolveResult = await resolveCardIdentity(pHex, cHex, env, { requireState: true, context: endpoint, requestUrl });
  if (!auth.ok) {
    return { error: errorResponse(auth.error, auth.status) };
  }
  return { uidHex: auth.uidHex, ctr: auth.ctr, cardState: auth.cardState, config: auth.config, activeVersion: auth.activeVersion };
}

export async function handleCardPage(request: Request, env: Env): Promise<Response> {
  return htmlResponse(renderCardDashboardPage());
}

export async function handleCardInfo(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const pHex: string | null = url.searchParams.get("p");
  const cHex: string | null = url.searchParams.get("c");

  if (!pHex || !cHex) {
    return errorResponse("Missing p or c parameters", 400);
  }

  // Default: the CMAC result is advisory here (a terminated card answers on
  // possession of a past p; see THREAT-MODEL.md). CARD_INFO_REQUIRE_CMAC
  // turns the failed CMAC into the 403 every other card endpoint returns.
  const auth: ResolveResult = await resolveCardIdentity(pHex, cHex, env, {
    requireState: true,
    skipCmac: !cardInfoRequiresCmac(env),
    context: "/card/info",
    // Issue #149: this endpoint admits a reading the configured K2 did not
    // verify when a deterministic version's K2 does (below). When the block
    // decodes under several keys, that check has to select, so it runs here
    // too, with the same inputs.
    verify: async (candidate) =>
      (await detectCardVersion(candidate.uidHex, candidate.ctr, cHex, env, resolveLatestVersion(candidate.cardState!))) !== null,
  });
  if (!auth.ok) {
    return errorResponse(auth.error, auth.status);
  }

  const { uidHex, cardState, cmac_validated } = auth;
  const state = cardState!;

  if (state.state === CARD_STATE.TERMINATED) {
    const currentVersion: number = resolveLatestVersion(state);

    const balance: number = (await safeGetBalance(env, uidHex)).balance;

    return jsonResponse({
      uid: uidHex,
      maskedUid: buildMaskedUid(uidHex),
      state: state.state,
      keyProvenance: state.key_provenance || null,
      programmingRecommended: false,
      balance,
      history: [],
      analytics: null,
      paymentMethod: null,
      paymentMethodLabel: null,
      activatedAt: state.activated_at || null,
      terminatedAt: state.terminated_at || null,
      currentVersion,
      reactivationAvailable: cmac_validated,
      currencyLabel: getCurrencyLabel(env),
      currencyDecimals: getCurrencyDecimals(env),
    });
  }

  if (!cmac_validated) {
    // active_version is NULL for keys_delivered → resolveActiveVersion returns N+1,
    // but the physical card has version N keys. Scan to find the real version.
    const detectedVersion = await detectCardVersion(uidHex, auth.ctr, cHex, env, resolveLatestVersion(state));
    if (detectedVersion === null) {
      return errorResponse("CMAC validation failed", 403);
    }
  }

  const balance: number = (await safeGetBalance(env, uidHex)).balance;

  let history: HistoryEntry[] = [];
  try {
    history = await getUnifiedHistory(env, uidHex);
  } catch (e: unknown) {
    logger.warn("History fetch failed in /card/info", { uidHex, error: getErrorMessage(e) });
  }

  let analytics: AnalyticsResult | null = null;
  try {
    analytics = await getAnalytics(env, uidHex);
  } catch (e: unknown) {
    logger.warn("Analytics fetch failed in /card/info", { uidHex, error: getErrorMessage(e) });
  }

  let paymentMethod: string | null = null;
  let paymentMethodLabel: string | null = null;
  let cardConfig: CardConfig | null = null;
  try {
    cardConfig = await getCardConfig(env, uidHex);
    if (cardConfig) {
      paymentMethod = cardConfig.payment_method || null;
      paymentMethodLabel = PAYMENT_METHOD_LABELS[paymentMethod!] || paymentMethod;
    }
  } catch (e: unknown) {
    logger.warn("Config fetch failed in /card/info", { uidHex, error: getErrorMessage(e) });
  }

  const programmingRecommended: boolean = state.key_provenance === KEY_PROVENANCE.PUBLIC_ISSUER;

  const currencyLabel = getCurrencyLabel(env);
  const currencyDecimals = getCurrencyDecimals(env);

  logger.info("Card info requested", { uidHex, state: state.state, provenance: state.key_provenance });

  return jsonResponse({
    uid: uidHex,
    maskedUid: buildMaskedUid(uidHex),
    state: state.state,
    keyProvenance: state.key_provenance || null,
    keyLabel: state.key_label || null,
    keyFingerprint: state.key_fingerprint || null,
    firstSeenAt: state.first_seen_at || null,
    activatedAt: state.activated_at || null,
    activeVersion: auth.activeVersion,
    programmingRecommended,
    balance,
    history,
    analytics,
    paymentMethod,
    paymentMethodLabel,
    currencyLabel,
    currencyDecimals,
  });
}

export async function handleCardLock(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse("Method not allowed", 405);
  }

  const result = await parseValidatedBody<CardTapBody>(request, cardLockBodySchema);
  if (!result.ok) {
    return errorResponse(result.error, 400);
  }

  const auth = await resolveCardAuth(result.data, env, "/api/card/lock", request.url);
  if (auth.error) return auth.error;

  const uidHex = auth.uidHex!;
  const cardState = auth.cardState!;

  if (cardState.state === CARD_STATE.TERMINATED) {
    return errorResponse("Card is already terminated", 400);
  }

  if (cardState.state !== CARD_STATE.ACTIVE && cardState.state !== CARD_STATE.DISCOVERED) {
    return errorResponse(`Card in '${cardState.state}' state cannot be terminated`, 400);
  }

  try {
    await terminateCard(env, uidHex);
    logger.info("Card terminated by cardholder", { uidHex });
    return jsonResponse({ success: true, state: "terminated" });
  } catch (err: unknown) {
    logger.error("Card termination failed", { uidHex, error: getErrorMessage(err) });
    return errorResponse("Failed to terminate card", 500);
  }
}

export async function handleCardReactivate(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse("Method not allowed", 405);
  }

  const result = await parseValidatedBody<CardTapBody>(request, cardReactivateBodySchema);
  if (!result.ok) {
    return errorResponse(result.error, 400);
  }

  const auth = await resolveCardAuth(result.data, env, "/api/card/reactivate", request.url);
  if (auth.error) return auth.error;

  const uidHex = auth.uidHex!;
  const cardState = auth.cardState!;

  if (cardState.state !== CARD_STATE.TERMINATED) {
    return errorResponse(`Card is not terminated (state: ${cardState.state})`, 400);
  }

  const currentVersion: number = resolveLatestVersion(cardState);

  try {
    const delivered: CardStateRow & { version: number } = await deliverKeys(env, uidHex);
    const newVersion: number = delivered.latest_issued_version || delivered.version || currentVersion + 1;
    logger.info("Card re-activated by cardholder", { uidHex, oldVersion: currentVersion, newVersion });
    return jsonResponse({
      success: true,
      state: CARD_STATE.KEYS_DELIVERED,
      uid: uidHex,
      version: newVersion,
    });
  } catch (err: unknown) {
    logger.error("Card re-activation failed", { uidHex, error: getErrorMessage(err) });
    return errorResponse("Failed to re-activate card", 500);
  }
}
