import { logger, getErrorMessage } from "../utils/logger.js";
import type { Env, CounterCheckResult, TapRecordResult, ListTapsResult, ClaimTapResult, CardStateRow } from "../types/core.js";
import { DEFAULT_TAP_LIMIT, VERSION_SCAN_RANGE } from "../utils/constants.js";
import { getDeterministicKeys } from "../keygenerator.js";
import { getCardStub, doPost, requireDo, doCounterPost, doSafeGet, doOptionalPost, doOptionalVoidPost, doRequiredPost } from "./doFacade.js";
import { resolveActiveVersion } from "./lifecycle.js";

/**
 * The key version that authenticated a tap (C3e): the one whose
 * deterministic K2 equals the K2 that validated the tap. It is read from the
 * key itself, not from the card state, so it does not depend on when a
 * request runs — a callback that read the previous keys is a claim of the
 * previous version even if the card has been re-keyed since.
 *
 * A K2 that is not a deterministic key of any version in range (a per-card
 * key) resolves to the card's active version, falling back to 1.
 */
export function authenticatingKeyVersion(
  uidHex: string,
  k2Hex: string | null | undefined,
  env: Env,
  cardState: CardStateRow | null | undefined
): number {
  const assumed = cardState ? resolveActiveVersion(cardState) : 1;
  if (!k2Hex) return assumed;

  const newest = Math.max(cardState?.latest_issued_version ?? 1, cardState?.active_version ?? 1, 1);
  const candidates = new Set<number>([1, assumed]);
  for (let version = Math.max(1, newest - VERSION_SCAN_RANGE); version <= newest; version++) {
    candidates.add(version);
  }

  const wanted = k2Hex.toLowerCase();
  for (const version of candidates) {
    try {
      if (getDeterministicKeys(uidHex.toLowerCase(), env, version).k2.toLowerCase() === wanted) {
        return version;
      }
    } catch (_error: unknown) {
      // A version whose keys cannot be derived is not the one.
    }
  }
  return assumed;
}

export async function checkAndAdvanceCounter(
  env: Env,
  uidHex: string,
  counterValue: number,
  { keyVersion }: { keyVersion?: number } = {}
): Promise<CounterCheckResult> {
  return doCounterPost(env, uidHex, "/check", { counterValue, keyVersion }, "Replay protection check failed");
}

export async function recordTapRead(
  env: Env,
  uidHex: string,
  counterValue: number | null,
  { userAgent, requestUrl, keyVersion }: { userAgent?: string | null; requestUrl?: string; keyVersion?: number } = {}
): Promise<void> {
  if (!env?.CARD_REPLAY) return;
  const stub = getCardStub(env, uidHex);
  await doPost(stub, "/record-read", { counterValue, keyVersion, userAgent, requestUrl })
    .catch((e: unknown) => logger.warn("Failed to record tap read", { uidHex, counterValue, error: getErrorMessage(e) }));
}

export async function recordTap(
  env: Env,
  uidHex: string,
  counterValue: number,
  { bolt11, amountMsat, userAgent, requestUrl, keyVersion }: { bolt11?: string; amountMsat?: number; userAgent?: string | null; requestUrl?: string; keyVersion?: number } = {}
): Promise<TapRecordResult> {
  return doCounterPost(env, uidHex, "/record-tap", { counterValue, keyVersion, bolt11, amountMsat, userAgent, requestUrl }, "Tap recording failed");
}

export async function updateTapStatus(env: Env, uidHex: string, counter: number, status: string, meta: Record<string, unknown> = {}): Promise<void> {
  return doOptionalVoidPost(env, uidHex, "/update-tap-status", { counter, status, ...meta });
}

export async function listTaps(env: Env, uidHex: string, limit: number = DEFAULT_TAP_LIMIT): Promise<ListTapsResult> {
  return doSafeGet(env, uidHex, `/list-taps?limit=${limit}`, { taps: [] });
}

export async function claimTap(
  env: Env,
  uidHex: string,
  counterValue: number,
  { bolt11, amountMsat, keyVersion }: { bolt11?: string; amountMsat?: number; keyVersion?: number } = {}
): Promise<ClaimTapResult> {
  return doOptionalPost(env, uidHex, "/claim-tap", { counter: counterValue, keyVersion, bolt11: bolt11 || null, amountMsat: amountMsat ?? null }, { claimed: false });
}

export async function resetReplayProtection(env: Env, uidHex: string): Promise<void> {
  return doRequiredPost(env, uidHex, "/reset", {}, "Replay protection reset failed");
}
