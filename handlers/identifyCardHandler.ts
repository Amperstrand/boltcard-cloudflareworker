import { extractUIDAndCounter, validateCmac, type ExtractResult } from "../boltCardHelper.js";
import type { CardConfig, CardStateRow } from "../types/core.js";
import { getErrorMessage } from "../utils/logger.js";
import type { Env } from "../types/core.js";
import { getUidConfig } from "../getUidConfig.js";
import { getDeterministicKeys } from "../keygenerator.js";
import { hexToBytes } from "../cryptoutils.js";
import { getCardState, resolveActiveVersion } from "../replayProtection.js";
import { jsonResponse, errorResponse } from "../utils/responses.js";
import { parseValidatedBody, cardTapBodySchema, type CardTapBody } from "../utils/schemas.js";
import { cmacScanVersions } from "../utils/cmacScan.js";
import { logger } from "../utils/logger.js";
import { CARD_STATE, MISSING_PARAMS_MSG, VERSION_SCAN_RANGE } from "../utils/constants.js";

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

  if (!/^[0-9a-fA-F]+$/.test(cHex)) {
    return errorResponse("Invalid card data", 400);
  }

  const decryption: ExtractResult = extractUIDAndCounter(pHex, env);
  if (!decryption.success) {
    return errorResponse(decryption.error);
  }

  const { uidHex, ctr } = decryption as { uidHex: string; ctr: string };
  const uidBytes = hexToBytes(uidHex);
  const ctrBytes = hexToBytes(ctr);
  const counterValue = parseInt(ctr, 16);
  if (!Number.isFinite(counterValue)) return errorResponse("Invalid counter value", 400);

  let cardState: CardStateRow | null = null;
  try {
    cardState = await getCardState(env, uidHex);
  } catch (e: unknown) {
    logger.warn("Identify card: getCardState failed", { uidHex, error: getErrorMessage(e) });
  }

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

  return jsonResponse({
    uid: uidHex,
    counter: counterValue,
    card_state: cardState?.state || "unknown",
    active_version: cardState?.active_version || null,
    latest_issued_version: cardState?.latest_issued_version || null,
    matched: match || null,
    all_attempts: results,
  });
}
