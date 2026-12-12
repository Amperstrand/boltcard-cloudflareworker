import { logger, getErrorMessage } from "../utils/logger.js";
import type { Env, CardStateRow, MarkPendingResult, DiscoverResult } from "../types/core.js";
import { CARD_STATE } from "../utils/constants.js";
import { getDeterministicKeys } from "../keygenerator.js";
import { doStateTransition, doPost, getCardStub, legacyCardState } from "./doFacade.js";
import { setCardK2 } from "./config.js";
import type { DoRequestBody } from "../durableObjects/cardReplay/routes.js";

export function resolveActiveVersion(cardState: CardStateRow): number {
  return cardState.active_version || cardState.latest_issued_version || 1;
}

export function resolveLatestVersion(cardState: CardStateRow): number {
  return cardState.latest_issued_version || cardState.active_version || 1;
}

export async function markPending(env: Env, uidHex: string, { key_provenance, key_fingerprint, key_label }: { key_provenance?: string; key_fingerprint?: string; key_label?: string } = {}): Promise<MarkPendingResult> {
  return doStateTransition(env, uidHex, "/mark-pending", {
    key_provenance: key_provenance || null,
    key_fingerprint: key_fingerprint || null,
    key_label: key_label || null,
  }, "Mark pending failed", {
    indexMetadata: {
      state: CARD_STATE.PENDING,
      keyProvenance: key_provenance,
      keyLabel: key_label,
      keyFingerprint: key_fingerprint,
    },
  });
}

export async function discoverCard(env: Env, uidHex: string, { key_provenance, key_fingerprint, key_label, active_version }: { key_provenance?: string; key_fingerprint?: string; key_label?: string; active_version?: number } = {}): Promise<DiscoverResult> {
  return doStateTransition(env, uidHex, "/discover", {
    key_provenance: key_provenance || null,
    key_fingerprint: key_fingerprint || null,
    key_label: key_label || null,
    active_version: active_version || null,
  }, "Discover card failed", {
    indexMetadata: {
      state: CARD_STATE.DISCOVERED,
      keyProvenance: key_provenance,
      keyLabel: key_label,
      keyFingerprint: key_fingerprint,
    },
  });
}

export async function deliverKeys(env: Env, uidHex: string): Promise<CardStateRow & { version: number }> {
  const result = await doStateTransition(env, uidHex, "/deliver-keys", {}, "Key delivery failed", {
    legacyFallback: { ...legacyCardState, state: CARD_STATE.KEYS_DELIVERED, latest_issued_version: 1, version: 1 },
    indexMetadata: { state: CARD_STATE.KEYS_DELIVERED },
  });
  try {
    const keys = getDeterministicKeys(uidHex, env, result.version);
    await setCardK2(env, uidHex, keys.k2);
  } catch (e: unknown) {
    logger.warn("Failed to persist K2 after deliverKeys", { uidHex, version: result.version, error: getErrorMessage(e) });
  }
  return result;
}

export async function activateCard(env: Env, uidHex: string, activeVersion: number): Promise<CardStateRow> {
  return doStateTransition(env, uidHex, "/activate", { active_version: activeVersion }, "Card activation failed", {
    legacyFallback: { ...legacyCardState, state: CARD_STATE.ACTIVE, active_version: activeVersion },
    indexMetadata: { state: CARD_STATE.ACTIVE },
  });
}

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
  const body: DoRequestBody<"/activate"> = { active_version: activeVersion };
  if (k2Stored) body.proves_new_keys = true;
  await doStateTransition(env, uidHex, "/activate", body, "Card activation failed", {
    legacyFallback: { ...legacyCardState, state: CARD_STATE.ACTIVE, active_version: activeVersion },
    indexMetadata: { state: CARD_STATE.ACTIVE },
  });
}

export async function terminateCard(env: Env, uidHex: string): Promise<CardStateRow> {
  return doStateTransition(env, uidHex, "/terminate", {}, "Card termination failed", {
    legacyFallback: { ...legacyCardState, state: CARD_STATE.TERMINATED },
    indexMetadata: { state: CARD_STATE.TERMINATED },
  });
}

export async function requestWipe(env: Env, uidHex: string): Promise<CardStateRow> {
  return doStateTransition(env, uidHex, "/request-wipe", {}, "Wipe request failed", {
    legacyFallback: { ...legacyCardState, state: CARD_STATE.NEW },
    indexMetadata: { state: CARD_STATE.WIPE_REQUESTED },
  });
}
