import { extractTapDecodings, selectVerifiedTap, validateCmacWithPercardFallback, buildMacWindowData, isEvenHex, logAmbiguousTap, ambiguousTapResponse, UNDECODABLE_TAP_MSG } from "../boltCardHelper.js";
import type { TapDecoding, TapProbe } from "../boltCardHelper.js";
import type { CardStateRow, CardConfig, Env, CounterCheckResult, KeyCandidate } from "../types/core.js";
import { getErrorMessage } from "../utils/logger.js";
import { getUidConfig } from "../getUidConfig.js";
import { handleProxy } from "./proxyHandler.js";
import { constructWithdrawResponse } from "./withdrawHandler.js";
import type { WithdrawResponse } from "./withdrawHandler.js";
import { issueVcJwt, buildCredentialProfile } from "../utils/vc.js";
import { constructPayRequest } from "./lnurlPayHandler.js";
import { hexToBytes } from "../cryptoutils.js";
import { getDeterministicKeys } from "../keygenerator.js";
import { logger } from "../utils/logger.js";
import { jsonResponse, errorResponse } from "../utils/responses.js";
import { recordTapRead, getCardState, checkAndAdvanceCounter, discoverCard, setCardK2, resolveActiveVersion, issueK1Challenge, k1FreshTtlSeconds, authenticatingKeyVersion, activateCardProvingKeys } from "../replayProtection.js";
import { getRequestOrigin } from "../utils/validation.js";
import { cmacScanVersions } from "../utils/cmacScan.js";
import { classifyIssuerKey, getAllIssuerKeyCandidates } from "../utils/keyLookup.js";
import type { ClassifyResult } from "../utils/keyLookup.js";
import { CARD_STATE, PAYMENT_METHOD, VERSION_SCAN_RANGE, MISSING_PARAMS_MSG, TAP_RATE_LIMIT_REQUESTS, TAP_RATE_LIMIT_WINDOW, canWithdraw } from "../utils/constants.js";
import { checkRateLimit } from "../rateLimiter.js";
import { detectCardVersion } from "../utils/versionDetection.js";
import { isFlagOn, refusesWindowedMac } from "../utils/envFlags.js";

async function discoverUnknownCard(uidHex: string, ctr: string, cHex: string, env: Env): Promise<{ version: number; provenance: ClassifyResult } | null> {
  const uidBytes = hexToBytes(uidHex);
  const ctrBytes = hexToBytes(ctr);
  const candidates: KeyCandidate[] = getAllIssuerKeyCandidates(env);

  for (const candidate of candidates) {
    for (let version = 1; version <= VERSION_SCAN_RANGE; version++) {
      try {
        const tempEnv = { ...env, ISSUER_KEY: candidate.hex };
        const k2 = getDeterministicKeys(uidHex, tempEnv, version).k2;
        const { matchedVersion } = await cmacScanVersions(uidBytes, ctrBytes, cHex, {
          k2ForVersion: async () => hexToBytes(k2),
          highVersion: version,
          lowVersion: version,
        });
        if (matchedVersion !== null) {
          const classified: ClassifyResult = classifyIssuerKey(env, candidate.hex);
          logger.info("Discovered unknown card", {
            action: "card_discovery",
            uidHex,
            version: matchedVersion,
            provenance: classified.provenance,
            label: classified.label,
          });
          try {
            await discoverCard(env, uidHex, {
              key_provenance: classified.provenance,
              key_fingerprint: classified.fingerprint ?? undefined,
              key_label: classified.label ?? undefined,
              active_version: matchedVersion,
            });
          } catch (err: unknown) {
            logger.warn("Failed to persist card discovery", { action: "card_discovery", uidHex, error: getErrorMessage(err) });
          }
          try {
            await setCardK2(env, uidHex, k2);
          } catch (err: unknown) {
            logger.warn("Failed to persist discovered card K2", { action: "card_discovery", uidHex, error: getErrorMessage(err) });
          }
          return { version: matchedVersion, provenance: classified };
        }
      } catch (e: unknown) {
        continue;
      }
    }
  }
  return null;
}

async function checkReplayAndRecordTap(env: Env, uidHex: string, counterValue: number, request: Request, fireAndForget: boolean = true, keyVersion?: number): Promise<{ ok: boolean; response?: Response }> {
  try {
    const replayResult: CounterCheckResult = await checkAndAdvanceCounter(env, uidHex, counterValue, { keyVersion });
    // DESIGN DECISION: Replay enforcement disabled by default — LNURL Step 1
    // must be idempotent. A wallet may query the LNURL-withdraw response
    // multiple times before sending the callback. Payment protection is at
    // callback level via atomic bolt11 claim in DO.
    //
    // REPLAY_ENFORCE (audit #10, default OFF): reject the replayed counter
    // with 409 instead — SPEC.md:39 "must only accept an increasing counter
    // value" (the Go reference behavior).
    if (!replayResult.accepted) {
      if (isFlagOn(env.REPLAY_ENFORCE)) {
        logger.warn("Counter replay detected — rejecting (REPLAY_ENFORCE)", { action: "card_tap", uidHex, counterValue, reason: replayResult.reason, lastCounter: replayResult.lastCounter });
        return { ok: false, response: errorResponse("Counter replay detected — tap rejected (REPLAY_ENFORCE)", 409) };
      }
      logger.warn("Counter replay detected — continuing (replay enforcement disabled by design, see AGENTS.md)", { action: "card_tap", uidHex, counterValue, reason: replayResult.reason, lastCounter: replayResult.lastCounter });
    }
  } catch (error: unknown) {
    logger.error("Replay protection check failed", { action: "card_tap", uidHex, counterValue, error: getErrorMessage(error) });
    return { ok: false, response: errorResponse("Replay protection unavailable", 500) };
  }

  logger.info("LNURLW request accepted", { action: "card_tap", uidHex, counterValue });
  const tapPromise = recordTapRead(env, uidHex, counterValue, {
    userAgent: request.headers.get("user-agent") || null,
    requestUrl: request.url,
    keyVersion,
  });
  if (fireAndForget) {
    tapPromise.catch((e: unknown) => logger.warn("recordTapRead failed", { action: "card_tap", uidHex, counterValue, error: getErrorMessage(e) }));
  } else {
    await tapPromise;
  }
  return { ok: true };
}

async function resolveCardVersion(uidHex: string, ctr: string, cHex: string, env: Env, cardState: CardStateRow): Promise<{ activeVersion?: number; error?: Response }> {
  if (cardState.state === CARD_STATE.KEYS_DELIVERED) {
    const activeVersion = await detectCardVersion(uidHex, ctr, cHex, env, cardState.latest_issued_version);
    if (activeVersion === null) {
      return { error: errorResponse("Unable to verify card. Version mismatch.", 403) };
    }
    // Activation stores the proven K2. Claims and counter marks are filed
    // per key version (C3e,
    // docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md), so a
    // re-programmed card — whose counter may start again below the old
    // high-water mark — is not blocked by the claims of its previous keys,
    // and those claims stay refused for good.
    try {
      const derivedK2 = getDeterministicKeys(uidHex, env, activeVersion).k2;
      await activateCardProvingKeys(env, uidHex, activeVersion, derivedK2);
    } catch (error: unknown) {
      logger.error("Card activation failed", { action: "card_activation", uidHex, activeVersion, error: getErrorMessage(error) });
      return { error: errorResponse("Card activation failed", 500) };
    }
    return { activeVersion };
  }

  if (cardState.state === CARD_STATE.ACTIVE || cardState.state === CARD_STATE.DISCOVERED) {
    return { activeVersion: resolveActiveVersion(cardState) };
  }

  if (cardState.state === CARD_STATE.PENDING) {
    const discovery = await discoverUnknownCard(uidHex, ctr, cHex, env);
    if (!discovery) {
      return { error: errorResponse("Unable to identify card key", 403) };
    }
    return { activeVersion: discovery.version };
  }

  const isNew = cardState.state === CARD_STATE.NEW || cardState.state === CARD_STATE.LEGACY;
  if (isNew) {
    const discovery = await discoverUnknownCard(uidHex, ctr, cHex, env);
    return { activeVersion: discovery ? discovery.version : 1 };
  }

  return { activeVersion: 1 };
}

function validateCmac(uidHex: string, ctr: string, cHex: string, config: CardConfig, env: Env, requestUrl?: string): { error?: Response; cmac_validated?: boolean; proxyRelayMode?: boolean; cashuRelayMode?: boolean } {
  const proxyRelayMode = config.payment_method === PAYMENT_METHOD.PROXY && !!config.proxy?.baseurl;
  const cashuRelayMode = config.payment_method === PAYMENT_METHOD.CASHU && !!config.cashu?.backend_url;
  const hasK2 = typeof config.K2 === "string" && config.K2.length > 0;

  let cmac_validated = false;
  let cmac_error: string | null = null;
  let windowData: Uint8Array | null = null;
  if (requestUrl) windowData = buildMacWindowData(requestUrl, cHex);

  if (hasK2) {
    ({ cmac_validated, cmac_error } = validateCmacWithPercardFallback(
      hexToBytes(uidHex),
      hexToBytes(ctr),
      cHex,
      hexToBytes(config.K2!),
      env,
      windowData,
    ));
  } else if (proxyRelayMode || cashuRelayMode) {
    cmac_error = "CMAC validation deferred to downstream backend";
    logger.info("Relay mode: CMAC deferred", { action: "card_tap", uidHex, method: config.payment_method });
  } else {
    logger.error("K2 missing for payment method requiring local verification", {
      action: "card_tap",
      uidHex,
      paymentMethod: config.payment_method,
    });
    return { error: errorResponse("K2 key not available for local CMAC validation", 500) };
  }

  if (hasK2 && !cmac_validated) {
    logger.warn(`CMAC validation failed: ${cmac_error || "CMAC validation failed."}`, { action: "card_tap" });
    return { error: errorResponse(cmac_error || "CMAC validation failed", 403) };
  }

  return { cmac_validated, proxyRelayMode, cashuRelayMode };
}

// Issue #132. Shown on the card holder's screen by the wallet: it names the
// card property and its remedy.
const WINDOWED_MAC_REFUSAL_MSG =
  "Card MAC covers the URL body (non-empty SDM MAC window) and cannot be verified for withdrawal. Re-program the card with an empty MAC window.";

/**
 * Whether this tap's CMAC verifies only with its URL MAC window. It asks
 * exactly what the k1 = c callback asks: the same check, with the callback's
 * inputs, where no window exists because the callback address carries the
 * CMAC as `k1` (see buildMacWindowData). The two steps therefore cannot
 * disagree about a tap. The check runs quiet: the first one already logged
 * how the tap authenticated, and the refusal below is logged on its own.
 */
function needsMacWindow(uidHex: string, ctr: string, cHex: string, config: CardConfig, env: Env): boolean {
  if (typeof config.K2 !== "string" || config.K2.length === 0) return false;
  return !validateCmacWithPercardFallback(hexToBytes(uidHex), hexToBytes(ctr), cHex, hexToBytes(config.K2), env, null, true).cmac_validated;
}

async function routeByPaymentMethod(request: Request, env: Env, uidHex: string, pHex: string, cHex: string, ctr: string, counterValue: number, config: CardConfig, cmac_validated: boolean, proxyRelayMode: boolean, cashuRelayMode: boolean, keyVersion?: number): Promise<Response> {
  if (proxyRelayMode) {
    const replay = await checkReplayAndRecordTap(env, uidHex, counterValue, request, true, keyVersion);
    if (!replay.ok) return replay.response!;
    return handleProxy(request, uidHex, pHex, cHex, config.proxy!.baseurl, {
      cmacValidated: cmac_validated,
      validationDeferred: !config.K2,
    });
  }

  if (cashuRelayMode) {
    const replay = await checkReplayAndRecordTap(env, uidHex, counterValue, request, true, keyVersion);
    if (!replay.ok) return replay.response!;
    return handleProxy(request, uidHex, pHex, cHex, config.cashu!.backend_url, {
      cmacValidated: cmac_validated,
      validationDeferred: !config.K2,
    });
  }

  if (config.payment_method === PAYMENT_METHOD.LNURLPAY) {
    const baseUrl = getRequestOrigin(request);
    recordTapRead(env, uidHex, counterValue, {
      userAgent: request.headers.get("user-agent") || null,
      requestUrl: request.url,
      keyVersion,
    }).catch((e: unknown) => logger.warn("recordTapRead failed", { action: "card_tap", uidHex, counterValue, error: getErrorMessage(e) }));
    return jsonResponse(constructPayRequest(uidHex, pHex, cHex, counterValue, baseUrl, config, env));
  }

  if (config.payment_method === PAYMENT_METHOD.CLNREST || config.payment_method === PAYMENT_METHOD.FAKEWALLET) {
    const k1Fresh = isFlagOn(env.K1_FRESH);
    // REFUSE_WINDOWED_MAC (issue #132, default OFF). Under k1 = c the callback
    // verifies this CMAC again without the URL MAC window, so a tap that needs
    // the window is refused there after the wallet has fetched an invoice.
    // With the flag on, step 1 refuses it the same way and first.
    if (!k1Fresh && refusesWindowedMac(env) && needsMacWindow(uidHex, ctr, cHex, config, env)) {
      logger.warn("Windowed-MAC card refused at step 1", { action: "card_tap", uidHex, counterValue, keyVersion });
      return errorResponse(WINDOWED_MAC_REFUSAL_MSG, 403);
    }
    const replay = await checkReplayAndRecordTap(env, uidHex, counterValue, request, true, keyVersion);
    if (!replay.ok) return replay.response!;
    const baseUrl = getRequestOrigin(request);
    // K1_FRESH (audit #13, default OFF): issue a random server-stored
    // challenge for this (uid, counter) instead of k1=c — Go parity.
    let k1Override: string | undefined;
    if (k1Fresh) {
      try {
        const challenge = await issueK1Challenge(env, uidHex, counterValue, k1FreshTtlSeconds(env));
        k1Override = challenge.k1;
      } catch (error: unknown) {
        logger.error("k1 challenge issue failed", { action: "card_tap", uidHex, counterValue, error: getErrorMessage(error) });
        return errorResponse("Internal error", 500);
      }
    }
    const responsePayload: WithdrawResponse = constructWithdrawResponse(uidHex, pHex, cHex, ctr, cmac_validated, baseUrl, config.payment_method, k1Override);
    if (responsePayload.status === "ERROR") return errorResponse(responsePayload.reason, 403);
    try {
      responsePayload.verifiableCredential = await issueVcJwt(env, uidHex, buildCredentialProfile(uidHex));
    } catch (vcErr: unknown) {
      logger.warn("VC issuance failed in LNURL flow", { uidHex, error: getErrorMessage(vcErr) });
    }
    return jsonResponse(responsePayload);
  }

  logger.error("Unsupported payment method", { action: "card_tap", uidHex, paymentMethod: config.payment_method });
  return errorResponse(`Unsupported payment method: ${config.payment_method}`, 400);
}

/** What the authenticated stage learned about one reading of a tap, up to the card's K2. */
interface AuthenticatedTap {
  uidHex: string;
  ctr: string;
  counterValue: number;
  config: CardConfig;
  cmac_validated: boolean;
  proxyRelayMode: boolean;
  cashuRelayMode: boolean;
  keyVersion: number | undefined;
}

/**
 * One reading of the block, through the checks a single reading gets today and
 * in the same order: tap rate limit, card state, key version, card
 * configuration and the card's K2 (issue #149). A reading that comes through
 * is verified; any other meets the refusal a single reading gets today.
 *
 * The persistence inside (activation, discovery) stays where it is today:
 * right after that reading's own MAC proof, the version detection or the
 * discovery scan, and before the configuration is read from it. It fires only
 * for a reading whose (identifier, counter) verified under a K2.
 */
async function authenticateReading(request: Request, env: Env, cHex: string, reading: TapDecoding): Promise<TapProbe<AuthenticatedTap, Response>> {
  const uidHex: string = reading.uidHex.toLowerCase();
  const { ctr } = reading;

  const tapRateLimit = await checkRateLimit(request, env, {
    maxRequests: TAP_RATE_LIMIT_REQUESTS,
    windowSeconds: TAP_RATE_LIMIT_WINDOW,
    customKey: `tap:${uidHex}`,
  });
  if (!tapRateLimit.allowed) {
    logger.warn("Card tap rate limited", { action: "card_tap", uidHex });
    return { verified: false, refusal: errorResponse("Rate limited — try again later", 429) };
  }

  const rawCounter = parseInt(ctr, 16);
  if (!Number.isFinite(rawCounter)) return { verified: false, refusal: errorResponse("Invalid counter value", 400) };
  const counterValue = rawCounter;

  logger.info("LNURLW decrypted", { action: "card_tap", uidHex, counterValue });

  let cardState: CardStateRow;
  try {
    cardState = await getCardState(env, uidHex);
  } catch (error: unknown) {
    logger.error("Card state check failed", { action: "card_tap", uidHex, error: getErrorMessage(error) });
    return { verified: false, refusal: errorResponse("Card state unavailable", 503) };
  }

  if (!canWithdraw(cardState.state)) {
    if (cardState.state === CARD_STATE.TERMINATED) {
      return { verified: false, refusal: errorResponse("Card has been terminated. Re-activate to use.", 403) };
    }
    if (cardState.state === CARD_STATE.WIPE_REQUESTED) {
      return { verified: false, refusal: errorResponse("Card is pending wipe. Complete wipe and re-activate to use.", 403) };
    }
    return { verified: false, refusal: errorResponse("Card is not available for withdrawal.", 403) };
  }

  const versionResult = await resolveCardVersion(uidHex, ctr, cHex, env, cardState);
  if (versionResult.error) return { verified: false, refusal: versionResult.error };
  const { activeVersion } = versionResult;

  let config: CardConfig | null;
  try {
    config = (await getUidConfig(uidHex, env, activeVersion!)) as CardConfig | null;
  } catch (error: unknown) {
    logger.error("Card config check failed", { action: "card_tap", uidHex, error: getErrorMessage(error) });
    return { verified: false, refusal: errorResponse("Card configuration unavailable", 503) };
  }
  logger.info("Card config loaded", {
    action: "card_tap",
    uidHex,
    paymentMethod: config?.payment_method,
    cardState: cardState.state,
    activeVersion,
  });

  if (!config) {
    logger.error("UID not found in configuration", { action: "card_tap", uidHex });
    return { verified: false, refusal: errorResponse("UID not found in config", 404) };
  }

  const cmacResult = validateCmac(uidHex, ctr, cHex, config, env, request.url);
  if (cmacResult.error) return { verified: false, refusal: cmacResult.error };

  // The counter mark and the read row belong to the key version that
  // authenticated this tap (C3e). Relay modes carry no K2 of their own.
  const keyVersion: number | undefined = config.K2
    ? authenticatingKeyVersion(uidHex, config.K2, env, cardState)
    : activeVersion;

  return {
    verified: true,
    value: {
      uidHex,
      ctr,
      counterValue,
      config,
      cmac_validated: cmacResult.cmac_validated!,
      proxyRelayMode: cmacResult.proxyRelayMode!,
      cashuRelayMode: cmacResult.cashuRelayMode!,
      keyVersion,
    },
  };
}

export async function handleLnurlw(request: Request, env: Env): Promise<Response> {
  try {
  const url = new URL(request.url);
  const { searchParams } = url;
  const pHex = searchParams.get("p");
  const cHex = searchParams.get("c");

  if (!pHex || !cHex) {
    logger.error("Missing required parameters", { action: "card_tap", pHex: !!pHex, cHex: !!cHex });
    return errorResponse(MISSING_PARAMS_MSG);
  }

  if (!isEvenHex(cHex)) {
    logger.warn("Invalid malformed c parameter", { action: "card_tap" });
    return errorResponse("Invalid card data", 400);
  }

  const tap = extractTapDecodings(pHex, env);
  if (!tap.success) {
    logger.error("Failed to extract UID and counter", { action: "card_tap", error: tap.error });
    return errorResponse(tap.error);
  }

  // Issue #149: the block may decode under more than one candidate key. Every
  // reading is put to the card's second key and the one that verifies is the
  // card. No reading verifies: the first reading's refusal is the answer, as
  // a single reading gets it today. Two verify: the tap is refused and the
  // finding is logged; the first of two is never picked.
  const selection = await selectVerifiedTap(tap.decodings, (reading) => authenticateReading(request, env, cHex, reading));

  if (selection.kind === "none") {
    if (!selection.first) {
      logger.error("Failed to extract UID and counter", { action: "card_tap", error: UNDECODABLE_TAP_MSG });
      return errorResponse(UNDECODABLE_TAP_MSG);
    }
    return selection.first.refusal;
  }

  if (selection.kind === "ambiguous") {
    logAmbiguousTap("lnurlw", tap.decodings, selection.verified);
    return ambiguousTapResponse();
  }

  const authenticated = selection.value;
  return await routeByPaymentMethod(
    request, env,
    authenticated.uidHex, pHex, cHex, authenticated.ctr, authenticated.counterValue,
    authenticated.config, authenticated.cmac_validated, authenticated.proxyRelayMode, authenticated.cashuRelayMode,
    authenticated.keyVersion,
  );

  } catch (err: unknown) {
    logger.error("Unhandled error in handleLnurlw", { action: "card_tap", error: getErrorMessage(err) });
    return errorResponse("Internal error", 500);
  }
}
