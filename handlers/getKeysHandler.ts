import { getDeterministicKeys, deriveKeysFromHex } from "../keygenerator.js";
import type { CardStateRow, Env, KeyCandidate } from "../types/core.js";
import { getErrorMessage } from "../utils/logger.js";
import { getPerCardKeys, getAllIssuerKeyCandidates } from "../utils/keyLookup.js";
import { jsonResponse, buildBoltCardResponse, errorResponse } from "../utils/responses.js";
import { parseValidatedBody, getKeysBodySchema } from "../utils/schemas.js";
import { getCardState } from "../replayProtection.js";
import { validateUid, getRequestOrigin } from "../utils/validation.js";
import { UID_VALIDATION_MSG } from "../utils/constants.js";
import { logger } from "../utils/logger.js";

type DerivedKeys = ReturnType<typeof getDeterministicKeys>;

export interface KeysetResult {
  k0: string;
  k1: string;
  k2: string;
  k3: string;
  k4: string;
  source: string;
  label: string;
  version?: number;
}

export interface PerCardRecord {
  k0?: string;
  k1: string;
  k2: string;
  k3?: string;
  k4?: string;
  card_name?: string;
}

type FirstKeysetOutcome =
  | { ok: true; keys: KeysetResult }
  | { ok: false; status: number; reason: string };

const PERCARD_DERIVATION_VERSIONS = [1, 0, 2, 3];

export function resolvePerCardKeyset(
  normalizedUid: string,
  perCard: PerCardRecord,
  issuerCandidates: KeyCandidate[],
  versions: number[] = PERCARD_DERIVATION_VERSIONS,
): KeysetResult | null {
  if (!perCard.k0 || !perCard.k1 || !perCard.k2) {
    return null;
  }

  if (perCard.k3 && perCard.k4) {
    return {
      k0: perCard.k0,
      k1: perCard.k1,
      k2: perCard.k2,
      k3: perCard.k3,
      k4: perCard.k4,
      source: "percard",
      label: perCard.card_name || "per-card import",
    };
  }

  const targetK0 = perCard.k0.toLowerCase();
  const targetK1 = perCard.k1.toLowerCase();
  const targetK2 = perCard.k2.toLowerCase();

  for (const candidate of issuerCandidates) {
    for (const version of versions) {
      try {
        const derived = deriveKeysFromHex(normalizedUid, candidate.hex, version);
        if (
          derived.k0.toLowerCase() === targetK0 &&
          derived.k1.toLowerCase() === targetK1 &&
          derived.k2.toLowerCase() === targetK2
        ) {
          return {
            k0: perCard.k0,
            k1: perCard.k1,
            k2: perCard.k2,
            k3: perCard.k3 || derived.k3,
            k4: perCard.k4 || derived.k4,
            source: "percard",
            label: perCard.card_name || candidate.label || "per-card import",
            version,
          };
        }
      } catch (e: unknown) {
        logger.warn("Key derivation failed while resolving per-card K3/K4", { error: getErrorMessage(e) });
        continue;
      }
    }
  }

  return null;
}

async function findFirstKeyset(normalizedUid: string, env: Env): Promise<FirstKeysetOutcome> {
  const issuerCandidates = getAllIssuerKeyCandidates(env);

  const perCard = getPerCardKeys(normalizedUid);
  if (perCard && perCard.k0 && perCard.k1 && perCard.k2) {
    const resolved = resolvePerCardKeyset(normalizedUid, perCard, issuerCandidates);
    if (!resolved) {
      return {
        ok: false,
        status: 422,
        reason: "Incomplete per-card keyset: K3 and K4 cannot be derived from any known issuer key",
      };
    }
    return { ok: true, keys: resolved };
  }

  let cardState: CardStateRow | undefined;
  try {
    cardState = await getCardState(env, normalizedUid);
  } catch (e: unknown) {
    logger.warn("getCardState failed in findFirstKeyset", { uid: normalizedUid, error: getErrorMessage(e) });
  }
  const activeVersion = cardState?.active_version || cardState?.latest_issued_version;
  const versions = activeVersion && activeVersion > 1
    ? [activeVersion, activeVersion - 1, 1, 0]
    : [1, 0];
  const seenVersions = new Set<number>();
  const uniqueVersions = versions.filter((v: number) => { if (seenVersions.has(v)) return false; seenVersions.add(v); return true; });

  for (const candidate of issuerCandidates) {
    for (const version of uniqueVersions) {
      try {
        const tempEnv = { ...env, ISSUER_KEY: candidate.hex };
        const keys: DerivedKeys = getDeterministicKeys(normalizedUid, tempEnv, version);
        if (keys.k0 && keys.k1 && keys.k2 && keys.k3 && keys.k4) {
          return {
            ok: true,
            keys: {
              k0: keys.k0, k1: keys.k1, k2: keys.k2,
              k3: keys.k3, k4: keys.k4,
              source: "deterministic", label: candidate.label ?? "unknown", version,
            },
          };
        }
      } catch (e: unknown) {
        logger.warn("Key derivation failed for candidate", { error: getErrorMessage(e) });
        continue;
      }
    }
  }
  return { ok: false, status: 404, reason: "No keys found for UID" };
}

export async function handleGetKeys(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const uidParam = url.searchParams.get("uid");
  const baseUrl = getRequestOrigin(request);

  if (request.method === "POST") {
    const result = await parseValidatedBody<{ UID?: string; uid?: string }>(request, getKeysBodySchema);
    if (!result.ok) return errorResponse(result.error, 400);

    let uid: string | null = uidParam;
    if (!uid && result.data.UID) uid = String(result.data.UID);
    if (!uid && result.data.uid) uid = String(result.data.uid);
    const validatedUid = validateUid(uid);

    if (!validatedUid) {
      return errorResponse(UID_VALIDATION_MSG, 400);
    }

    let outcome: FirstKeysetOutcome;
    try {
      outcome = await findFirstKeyset(validatedUid, env);
    } catch (err: unknown) {
      logger.error("Key lookup failed", { uid: validatedUid, error: getErrorMessage(err) });
      return errorResponse("Key lookup failed", 500);
    }
    if (!outcome.ok) {
      return errorResponse(outcome.reason, outcome.status, { uid: validatedUid });
    }

    return jsonResponse(buildBoltCardResponse(outcome.keys, validatedUid, baseUrl, outcome.keys.version ?? 1));
  }

  if (!uidParam) {
    return errorResponse("Missing required parameter: uid", 400);
  }

  const validatedUid = validateUid(uidParam);
  if (!validatedUid) {
    return errorResponse(UID_VALIDATION_MSG, 400);
  }

  if (url.searchParams.get("format") === "boltcard") {
    let outcome: FirstKeysetOutcome;
    try {
      outcome = await findFirstKeyset(validatedUid, env);
    } catch (err: unknown) {
      logger.error("Key lookup failed", { uid: validatedUid, error: getErrorMessage(err) });
      return errorResponse("Key lookup failed", 500);
    }
    if (!outcome.ok) {
      return errorResponse(outcome.reason, outcome.status, { uid: validatedUid });
    }
    return jsonResponse(buildBoltCardResponse(outcome.keys, validatedUid, baseUrl, outcome.keys.version ?? 1));
  }

  const keysets: Record<string, unknown>[] = [];
  const issuerCandidates = getAllIssuerKeyCandidates(env);

  const perCard = getPerCardKeys(validatedUid);
  if (perCard) {
    const resolved = resolvePerCardKeyset(validatedUid, perCard, issuerCandidates);
    keysets.push({
      k0: perCard.k0, k1: perCard.k1, k2: perCard.k2,
      k3: resolved?.k3 ?? perCard.k3 ?? null,
      k4: resolved?.k4 ?? perCard.k4 ?? null,
      version: resolved?.version ?? null,
      source: "percard", label: perCard.card_name || "per-card import",
    });
  }
  let cardStateDetail: CardStateRow | undefined;
  try {
    cardStateDetail = await getCardState(env, validatedUid);
  } catch (e: unknown) {
    logger.warn("getCardState failed in keyset builder", { uid: validatedUid, error: getErrorMessage(e) });
  }
  const activeVersionDetail = cardStateDetail?.active_version || cardStateDetail?.latest_issued_version;
  const detailVersions = activeVersionDetail && activeVersionDetail > 1
    ? [activeVersionDetail, activeVersionDetail - 1, 1, 0]
    : [1, 0];
  const seenDetail = new Set<number>();
  const uniqueDetailVersions = detailVersions.filter((v: number) => { if (seenDetail.has(v)) return false; seenDetail.add(v); return true; });

  for (const candidate of issuerCandidates) {
    for (const version of uniqueDetailVersions) {
      try {
        const tempEnv = { ...env, ISSUER_KEY: candidate.hex };
        const k: DerivedKeys = getDeterministicKeys(validatedUid, tempEnv, version);
        keysets.push({
          k0: k.k0, k1: k.k1, k2: k.k2, k3: k.k3, k4: k.k4,
          version, source: "deterministic", label: candidate.label, card_key: k.cardKey,
        });
      } catch (e: unknown) {
        logger.warn("Key derivation failed for bulk key candidate", { error: getErrorMessage(e) });
        continue;
      }
    }
  }

  if (keysets.length === 0) {
    return errorResponse("No keys found for this UID", 404, { uid: validatedUid });
  }

  return jsonResponse({ uid: validatedUid, keysets });
}
