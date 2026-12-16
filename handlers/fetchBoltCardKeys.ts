import { getDeterministicKeys } from "../keygenerator.js";
import type { CardStateRow, Env, MarkPendingResult } from "../types/core.js";
import { getErrorMessage } from "../utils/logger.js";
import { extractTapDecodings, selectVerifiedTap, validateCmac, isEvenHex, logAmbiguousTap, ambiguousTapResponse, UNDECODABLE_TAP_MSG } from "../boltCardHelper.js";
import { hexToBytes } from "../cryptoutils.js";
import { getUidConfig } from "../getUidConfig.js";
import { getCardState, deliverKeys, setCardConfig, requestWipe, markPending, resolveLatestVersion, resolveActiveVersion } from "../replayProtection.js";
import { jsonResponse, buildBoltCardResponse, errorResponse } from "../utils/responses.js";
import { parseValidatedBody, fetchBoltCardKeysBodySchema } from "../utils/schemas.js";
import { getRequestOrigin, validateUid } from "../utils/validation.js";
import { DEFAULT_PULL_PAYMENT_ID, DEFAULT_FALLBACK_HOST, CARD_STATE, PAYMENT_METHOD, UID_VALIDATION_MSG, isCardUsable } from "../utils/constants.js";
import { classifyIssuerKey } from "../utils/keyLookup.js";
import type { ClassifyResult } from "../utils/keyLookup.js";
import { logger } from "../utils/logger.js";

type DerivedKeys = ReturnType<typeof getDeterministicKeys>;

const UID_OR_LNURLW_REQUIRED = "Must provide UID for programming, or LNURLW for reset";

export async function fetchBoltCardKeys(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  let uid: string | undefined;
  let lnurlw: string | undefined;

  if (request.method === "GET") {
    uid = url.searchParams.get("UID") || url.searchParams.get("uid") || undefined;
    lnurlw = url.searchParams.get("LNURLW") || undefined;
  } else if (request.method !== "POST") {
    return errorResponse("Only GET and POST allowed", 405);
  }

  try {
    const onExisting: string | null = url.searchParams.get("onExisting");
    const cardType: string = url.searchParams.get("card_type") || "withdraw";
    const lightningAddress: string = url.searchParams.get("lightning_address") || "";
    const minSendable: number = parseInt(url.searchParams.get("min_sendable") || "") || 1000;
    const maxSendable: number = parseInt(url.searchParams.get("max_sendable") || "") || 1000;

    if (request.method === "POST") {
      const result = await parseValidatedBody<{ UID?: string; LNURLW?: string }>(request, fetchBoltCardKeysBodySchema);
      if (!result.ok) return errorResponse(result.error, 400);
      uid = result.data.UID;
      lnurlw = result.data.LNURLW;
    }
    const baseUrl: string = getRequestOrigin(request);

    if (!uid && !lnurlw) {
      return errorResponse(UID_OR_LNURLW_REQUIRED, 400);
    }

    if ((onExisting === "UpdateVersion" || (!onExisting && uid && !lnurlw)) && uid) {
      if (!validateUid(uid)) {
        return errorResponse(UID_VALIDATION_MSG, 400);
      }
      if (cardType === "pos" && !lightningAddress) {
        return errorResponse("POS card programming requires lightning_address parameter", 400);
      }
      return handleProgrammingFlow(uid, env, baseUrl, cardType, lightningAddress, minSendable, maxSendable);
    }

    if ((onExisting === "KeepVersion" || (!onExisting && lnurlw)) && lnurlw) {
      return handleResetFlow(lnurlw, env, baseUrl);
    }

    if (onExisting === "KeepVersion" && uid && !lnurlw) {
      return errorResponse("KeepVersion with UID requires card tap (LNURLW)", 400);
    }

    if (onExisting === "UpdateVersion" && !uid) {
      return errorResponse("Programming flow requires UID in request body", 400);
    }

    return errorResponse(UID_OR_LNURLW_REQUIRED, 400);
  } catch (err: unknown) {
    logger.error("fetchBoltCardKeys error", { error: getErrorMessage(err) });
    return errorResponse("Internal error", 500);
  }
}

async function handleProgrammingFlow(uid: string, env: Env, baseUrl: string, cardType: string, lightningAddress: string, minSendable: number, maxSendable: number): Promise<Response> {
  const normalizedUid: string = uid.toLowerCase();
  const defaultPullPaymentId: string = env.DEFAULT_PULL_PAYMENT_ID || DEFAULT_PULL_PAYMENT_ID;

  let cardState: CardStateRow;
  try {
    cardState = await getCardState(env, normalizedUid);
  } catch (err: unknown) {
    logger.error("Failed to get card state during programming", { uid: normalizedUid, error: getErrorMessage(err) });
    return errorResponse("Internal error", 500);
  }

  if (cardState.state === CARD_STATE.ACTIVE) {
    return errorResponse("Card is active. Terminate (wipe) the card before reprogramming.", 409);
  }
  if (cardState.state === CARD_STATE.KEYS_DELIVERED) {
    const version: number = resolveLatestVersion(cardState);
    return generateKeyResponse(normalizedUid, env, baseUrl, cardType, version);
  }

  if (cardState.state === CARD_STATE.NEW || cardState.state === CARD_STATE.LEGACY || cardState.state === CARD_STATE.PENDING || cardState.state === CARD_STATE.DISCOVERED) {
    const classified: ClassifyResult = classifyIssuerKey(env, env.ISSUER_KEY);
    try {
      await markPending(env, normalizedUid, {
        key_provenance: classified.provenance,
        key_fingerprint: classified.fingerprint ?? undefined,
        key_label: classified.label ?? undefined,
      });
    } catch (err: unknown) {
      logger.warn("Failed to mark pending during programming", { uid: normalizedUid, error: getErrorMessage(err) });
    }
  }

  let version: number;
  try {
    const delivered: CardStateRow & { version?: number } = await deliverKeys(env, normalizedUid) as CardStateRow & { version?: number };
    version = delivered.version ?? delivered.latest_issued_version ?? (delivered.active_version as number | null) ?? 0;

    if (!Number.isInteger(version) || version < 1) {
      throw new Error("Invalid version returned from key delivery");
    }

    await setCardConfig(env, normalizedUid, {
      pull_payment_id: defaultPullPaymentId,
    });

    // No replay-protection reset here (C2c review, MEDIUM): issuing keys is no
    // proof that the card holds them. A card that was not re-written keeps its
    // previous keys, and erasing its claims here let a recorded withdrawal
    // settle again. The claims are cleared by the tap that proves the newest
    // issued keys (step 1 and the operator-tap activation own that clear).
  } catch (err: unknown) {
    logger.error("Programming flow: key delivery or config failed", { uid: normalizedUid, error: getErrorMessage(err) });
    return errorResponse("Internal error", 500);
  }

  const keys: DerivedKeys = getDeterministicKeys(normalizedUid, env, version);

  let config: Record<string, unknown>;
  if (cardType === "pos") {
    config = {
      K2: keys.k2,
      payment_method: PAYMENT_METHOD.LNURLPAY,
      lnurlpay: {
        lightning_address: lightningAddress,
        min_sendable: minSendable,
        max_sendable: maxSendable,
      },
    };
  } else if (cardType === "2fa") {
    config = {
      K2: keys.k2,
      payment_method: PAYMENT_METHOD.TWOFACTOR,
    };
  } else {
    config = {
      K2: keys.k2,
      payment_method: PAYMENT_METHOD.FAKEWALLET,
    };
  }

  config.pull_payment_id = defaultPullPaymentId;

  try {
    await setCardConfig(env, normalizedUid, config);
  } catch (err: unknown) {
    logger.error("Programming flow: final config set failed", { uid: normalizedUid, error: getErrorMessage(err) });
    return errorResponse("Internal error", 500);
  }

  return generateKeyResponse(normalizedUid, env, baseUrl, cardType, version);
}

async function handleResetFlow(lnurlw: string, env: Env, baseUrl: string): Promise<Response> {
  try {
    const lnurl = new URL(lnurlw);
    const pHex: string | null = lnurl.searchParams.get("p");
    const cHex: string | null = lnurl.searchParams.get("c");

    if (!pHex || !cHex) {
      return errorResponse("Invalid LNURLW format: missing 'p' or 'c'", 400);
    }

    if (!isEvenHex(cHex)) {
      return errorResponse("Invalid card data", 400);
    }

    const tap = extractTapDecodings(pHex, env);
    if (!tap.success) return errorResponse(tap.error, 400);

    // Issue #149: the block may decode under more than one candidate key. Each
    // reading is checked against its own card's key version and K2, as a
    // single reading is today, and the one that verifies is the card. No
    // reading verifies: the first reading's refusal is the answer. Two verify:
    // no wipe key is released and the finding is logged; the first of two is
    // never picked.
    const selection = await selectVerifiedTap(tap.decodings, async (reading) => {
      const cardState: CardStateRow = await getCardState(env, reading.uidHex);

      // A card that a tap discovered is served like an active one, and this flow asks for the card's own tap (issue #208).
      if (!isCardUsable(cardState.state) && cardState.state !== CARD_STATE.TERMINATED && cardState.state !== CARD_STATE.NEW && cardState.state !== CARD_STATE.WIPE_REQUESTED) {
        return { verified: false, refusal: errorResponse("Card must be active, discovered or terminated to retrieve wipe keys", 409) };
      }

      const wipeVersion: number = resolveActiveVersion(cardState);
      const config: Record<string, unknown> | null = await getUidConfig(reading.uidHex, env, wipeVersion) as Record<string, unknown> | null;

      if (!config) {
        return { verified: false, refusal: errorResponse("UID not found in config", 404) };
      }

      if (!config.K2) {
        return { verified: false, refusal: errorResponse("K2 key not available for CMAC validation during reset flow", 500) };
      }

      const k2Bytes: Uint8Array = hexToBytes(config.K2 as string);
      const { cmac_validated, cmac_error } = validateCmac(hexToBytes(reading.uidHex), hexToBytes(reading.ctr), cHex, k2Bytes);
      if (!cmac_validated) {
        return { verified: false, refusal: errorResponse(cmac_error || "CMAC validation failed", 403) };
      }

      return { verified: true, value: { cardState, wipeVersion } };
    });

    if (selection.kind === "none") {
      if (!selection.first) return errorResponse(UNDECODABLE_TAP_MSG, 400);
      return selection.first.refusal;
    }

    if (selection.kind === "ambiguous") {
      logAmbiguousTap("reset-flow", tap.decodings, selection.verified);
      return ambiguousTapResponse();
    }

    const { uidHex } = selection.decoding;
    const { cardState, wipeVersion } = selection.value;

    // A card that a tap discovered is served like an active one: it is marked for wiping the same way (issue #208).
    if (isCardUsable(cardState.state)) {
      await requestWipe(env, uidHex);
    }

    return generateKeyResponse(uidHex, env, baseUrl, "withdraw", wipeVersion);
  } catch (err: unknown) {
    logger.error("fetchBoltCardKeys reset flow error", { error: getErrorMessage(err) });
    return errorResponse("Internal error", 500);
  }
}

async function generateKeyResponse(uid: string, env: Env, baseUrl: string, cardType: string = "withdraw", version: number = 1): Promise<Response> {
  const keys: DerivedKeys = getDeterministicKeys(uid, env, version);
  const host: string = baseUrl || DEFAULT_FALLBACK_HOST;
  const hostPart: string = host.replace(/^https?:\/\//, "");

  const response: Record<string, unknown> = buildBoltCardResponse(keys, uid, host, version);

  if (cardType === "2fa") {
    response.LNURLW_BASE = `https://${hostPart}/2fa`;
    response.LNURLW = `https://${hostPart}/2fa`;
  } else if (cardType === "pos") {
    response.LNURLW_BASE = `lnurlp://${hostPart}/`;
    response.LNURLW = `lnurlp://${hostPart}/`;
  }

  return jsonResponse(response);
}
