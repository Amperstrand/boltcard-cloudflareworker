import { getDeterministicKeys } from "../keygenerator.js";
import { getErrorMessage } from "../utils/logger.js";
import type { CardConfig, CardStateRow, Env } from "../types/core.js";
import { getCardState, setCardConfig } from "../replayProtection.js";
import { doGet, getCardStub } from "../card/doFacade.js";
import { renderActivateCardPage } from "../templates/activatePage.js";
import { logger } from "../utils/logger.js";
import { htmlResponse, jsonResponse, errorResponse } from "../utils/responses.js";
import { validateUid } from "../utils/validation.js";
import { PAYMENT_METHOD, UID_VALIDATION_MSG } from "../utils/constants.js";
import { parseValidatedBody, activateCardBodySchema, type ActivateCardBody } from "../utils/schemas.js";

/**
 * The key version the form registers. `getDeterministicKeys(uid, env)` derives
 * the same version by default; the name is here so the rule below reads as one.
 */
const FORM_KEY_VERSION = 1;

/** Static reasons of a refused submission: nothing a stored row carries is echoed back. */
export const ACTIVATE_FORM_NEWER_KEYS_MSG =
  "Card was issued keys of a newer version; the activation form only registers version-1 cards. Tap the card to activate it.";
export const ACTIVATE_FORM_OTHER_KEYS_MSG =
  "Card is registered with different keys; the activation form does not replace a card's keys.";
export const ACTIVATE_FORM_OTHER_METHOD_MSG =
  "Card uses another payment method; the activation form only registers fake-wallet cards.";

export function handleActivateCardPage(): Response {
  return htmlResponse(renderActivateCardPage());
}

/**
 * The stored config, or null when the card has none. Unlike `getCardConfig`
 * (which answers null when the read fails) a failed read is reported, so the
 * form never writes over a config it could not see.
 */
async function readStoredConfig(env: Env, uid: string): Promise<CardConfig | null> {
  const response = await doGet(getCardStub(env, uid), "/get-config");
  if (!response.ok) {
    throw new Error(`Card config read failed with HTTP ${response.status}`);
  }
  const parsed: unknown = await response.json();
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as CardConfig) : null;
}

export async function handleActivateCardSubmit(request: Request, env: Env): Promise<Response> {
  const result = await parseValidatedBody<ActivateCardBody>(request, activateCardBodySchema);
  if (!result.ok) return errorResponse(result.error, 400);
  const rawUid = result.data.uid;

  const uid: string | null = validateUid(rawUid);
  if (!uid) {
    return errorResponse(UID_VALIDATION_MSG, 400);
  }
  
  const keys: ReturnType<typeof getDeterministicKeys> = getDeterministicKeys(uid, env, FORM_KEY_VERSION);
  if (!keys || !keys.k2) {
    return errorResponse("Failed to generate keys for the UID.", 500);
  }
  
  logger.debug("Generated deterministic keys for activation", { uid });

  // No replay-protection reset here: the form registers a config and
  // changes neither the key version nor the lifecycle (ledger FINDING-9).
  // Fail closed instead — the config write is optional-transport.
  if (!env?.CARD_REPLAY) {
    logger.error("Replay protection Durable Object binding is not configured", { uid });
    return errorResponse("Internal error", 500);
  }

  // C2R-4: the form registers one thing — the version-1 deterministic keys
  // with the fake wallet — and may not change what the card already holds.
  // A card issued or activated with a newer version keeps its keys: writing
  // the version-1 keys here made an old, lost or stolen card valid again.
  let cardState: CardStateRow;
  try {
    cardState = await getCardState(env, uid);
  } catch (error: unknown) {
    logger.error("Error reading card state during activation", { uid, error: getErrorMessage(error) });
    return errorResponse("Failed to read card state", 500);
  }
  const issuedVersion = Number(cardState.latest_issued_version) || 0;
  const activeVersion = Number(cardState.active_version) || 0;
  if (issuedVersion > FORM_KEY_VERSION || activeVersion > FORM_KEY_VERSION) {
    logger.warn("Activation form refused: card was issued keys of a newer version", { uid, issuedVersion, activeVersion });
    return errorResponse(ACTIVATE_FORM_NEWER_KEYS_MSG, 409);
  }

  let stored: CardConfig | null;
  try {
    stored = await readStoredConfig(env, uid);
  } catch (error: unknown) {
    logger.error("Error reading card config during activation", { uid, error: getErrorMessage(error) });
    return errorResponse("Failed to read card config", 500);
  }
  const storedK2 = typeof stored?.K2 === "string" && stored.K2 ? stored.K2 : null;
  const storedMethod = typeof stored?.payment_method === "string" ? stored.payment_method : null;
  if (storedK2 && storedK2.toLowerCase() !== keys.k2.toLowerCase()) {
    logger.warn("Activation form refused: card is registered with different keys", { uid });
    return errorResponse(ACTIVATE_FORM_OTHER_KEYS_MSG, 409);
  }
  if (storedMethod && storedMethod !== PAYMENT_METHOD.FAKEWALLET) {
    logger.warn("Activation form refused: card uses another payment method", { uid });
    return errorResponse(ACTIVATE_FORM_OTHER_METHOD_MSG, 409);
  }

  // Merge, never replace: everything the card already carries (its pull
  // payment, its extra config) survives the registration. The stored K2
  // string is kept as it is, so the keys do not change by a letter case.
  const registered: { K2: string; payment_method: string } = {
    K2: storedK2 ?? keys.k2,
    payment_method: PAYMENT_METHOD.FAKEWALLET
  };
  const config: Record<string, unknown> = { ...(stored ?? {}), ...registered };
  
  try {
    await setCardConfig(env, uid, config);
  } catch (error: unknown) {
    logger.error("Error writing card config during activation", { uid, error: getErrorMessage(error) });
    return errorResponse("Failed to save card config", 500);
  }
  logger.debug("Activated card config written to DO", { uid });

  return jsonResponse(
    {
      status: "SUCCESS", 
      message: `Card with UID ${uid} has been activated with fakewallet payment method.`,
      uid: uid,
      config: registered
    },
    201
  );
}
