import { logger } from "../utils/logger.js";
import type { CardStateRow } from "../types/core.js";
import { getErrorMessage } from "../utils/logger.js";
import type { Env } from "../types/core.js";
import { htmlResponse, jsonResponse, errorResponse } from "../utils/responses.js";
import { parseValidatedBody, identityProfileBodySchema, type IdentityProfileBody } from "../utils/schemas.js";
import { renderIdentityPage } from "../templates/identityPage.js";
import { buildMaskedUid } from "../utils/validation.js";
import { getCardState } from "../replayProtection.js";
import { KEY_PROVENANCE } from "../utils/constants.js";
import { resolveCardIdentity, type ResolveResult } from "../utils/cardAuth.js";
import { identityDemoFallbackEnabled } from "../utils/envFlags.js";

const IDENTITY_EMOJI_OPTIONS: string[] = ["👤", "😀", "😎", "🤖", "🧠", "🚀", "🦊", "🦄", "🐸", "🦉", "⚡", "🔥"];

const IDENTITY_DEPARTMENTS: string[] = ["Engineering", "Security", "Operations", "Command"];
const IDENTITY_ROLES: string[] = ["Administrator", "Specialist", "Technician", "Director"];
const DEMO_BACKSTAGE_UID = "demo-backstage";

interface IdentityRecord {
  identity_profile?: {
    emoji?: string;
  };
}

interface IdentityEnrollment {
  enrolled: boolean;
  record: IdentityRecord | null;
}

interface IdentityContext {
  uidHex: string;
  ctr: string;
  counterValue: number;
  record: IdentityRecord;
  response?: Response;
}

function parseIdentityRecord(kvRaw: string | null): IdentityEnrollment {
  if (!kvRaw) {
    return { enrolled: false, record: null };
  }

  try {
    const parsed = JSON.parse(kvRaw);
    if (parsed && typeof parsed === "object") {
      return { enrolled: true, record: parsed };
    }
  } catch {
    logger.warn("Failed to parse identity enrollment record", { error: "invalid JSON" });
  }

  return { enrolled: true, record: {} };
}

function buildIdentityProfile(uidHex: string, record: IdentityRecord = {}): Record<string, unknown> {
  const hex = (uidHex || "00000000").padEnd(8, "0");
  const p0 = parseInt(hex.substring(0, 2), 16) || 0;
  const p1 = parseInt(hex.substring(2, 4), 16) || 0;
  const p2 = parseInt(hex.substring(4, 6), 16) || 0;
  const p3 = parseInt(hex.substring(6, 8), 16) || 0;
  const selectedEmoji = record?.identity_profile?.emoji;

  return {
    emoji: selectedEmoji && IDENTITY_EMOJI_OPTIONS.includes(selectedEmoji)
      ? selectedEmoji
      : IDENTITY_EMOJI_OPTIONS[p0 % IDENTITY_EMOJI_OPTIONS.length],
    name: "Operator-" + hex.substring(0, 4).toUpperCase(),
    role: IDENTITY_ROLES[p3 % IDENTITY_ROLES.length],
    dept: IDENTITY_DEPARTMENTS[p1 % IDENTITY_DEPARTMENTS.length],
    level: "Level " + ((p2 % 5) + 1),
  };
}

function buildDemoBackstageProfile(reason: string = "Demo fallback"): Record<string, unknown> {
  return {
    verified: true,
    uid: DEMO_BACKSTAGE_UID,
    maskedUid: "DEMO···PASS",
    profile: {
      emoji: "🦊",
      name: "Backstage Guest",
      role: "Demo Attendee",
      dept: "Backstage",
      level: "Backstage",
      photoAlt: "Demo profile avatar",
    },
    keyProvenance: "demo_override",
    programmingRecommended: false,
    demoMode: true,
    fallbackReason: reason,
  };
}

async function resolveIdentityContext({ p, c }: { p: string | null; c: string | null }, env: Env, requestUrl?: string): Promise<Partial<IdentityContext> & { response?: Response }> {
  const auth: ResolveResult = await resolveCardIdentity(p ?? undefined, c ?? undefined, env, { context: "identity", requestUrl });
  if (!auth.ok) {
    const resp = (auth.status === 404 || auth.status === 403)
      ? jsonResponse({ verified: false, reason: auth.status === 404 ? "Card not recognized" : "Card authentication failed" })
      : errorResponse(auth.error, auth.status, { verified: false });
    return { response: resp };
  }

  const { uidHex, counterValue } = auth;

  let kvRaw: string | null;
  try {
    kvRaw = await env.UID_CONFIG.get(uidHex);
  } catch (error: unknown) {
    logger.error("KV lookup failed during identity verification", { uidHex, error: getErrorMessage(error) });
    return { response: errorResponse("Identity lookup failed", 500, { verified: false }) };
  }
  const enrollment = parseIdentityRecord(kvRaw);
  if (!enrollment.enrolled) {
    return { response: jsonResponse({ verified: false, reason: "Card not enrolled for identity" }) };
  }

  return {
    uidHex,
    ctr: auth.ctr,
    counterValue,
    record: enrollment.record || {},
  };
}

export function handleIdentityPage(request: Request): Response {
  const url = new URL(request.url);
  return htmlResponse(renderIdentityPage({ host: url.origin }));
}

export async function handleIdentityVerify(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const context = await resolveIdentityContext({
    p: url.searchParams.get("p"),
    c: url.searchParams.get("c"),
  }, env, request.url);

  if (context.response) {
    if (!identityDemoFallbackEnabled(env)) {
      return context.response;
    }
    let fallbackReason = "Identity verification fallback";
    try {
      const payload = await context.response.clone().json() as Record<string, unknown>;
      fallbackReason = String(payload.reason || payload.error || fallbackReason);
    } catch (e: unknown) {
      logger.debug("Identity fallback response body parse failed", { error: getErrorMessage(e) });
      fallbackReason = context.response.statusText || fallbackReason;
    }
    logger.warn("Identity demo fallback granted", { fallbackReason });
    return jsonResponse(buildDemoBackstageProfile(fallbackReason));
  }

  const { uidHex, counterValue, record } = context as IdentityContext;
  const maskedUid = buildMaskedUid(uidHex);
  const profile = buildIdentityProfile(uidHex, record);

  let keyProvenance: string | null = null;
  let programmingRecommended = false;
  try {
    const cardState: CardStateRow = await getCardState(env, uidHex);
    keyProvenance = cardState.key_provenance || null;
    programmingRecommended = keyProvenance === KEY_PROVENANCE.PUBLIC_ISSUER;
  } catch (e: unknown) {
    logger.warn("Card state lookup failed in identity verify", { uidHex, error: getErrorMessage(e) });
  }

  logger.info("Identity verified", { uidHex, counterValue, keyProvenance });

  return jsonResponse({
    verified: true,
    uid: uidHex,
    maskedUid,
    profile,
    keyProvenance,
    programmingRecommended,
  });
}

export async function handleIdentityProfileUpdate(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return errorResponse("Method not allowed", 405);
  const result = await parseValidatedBody<IdentityProfileBody>(request, identityProfileBodySchema);
  if (!result.ok) return errorResponse(result.error, 400);

  const { p, c, emoji } = result.data;
  if (!IDENTITY_EMOJI_OPTIONS.includes(emoji!)) {
    return errorResponse("Unsupported emoji selection", 400, {
      allowedEmoji: IDENTITY_EMOJI_OPTIONS,
    });
  }

  const context = await resolveIdentityContext({ p: p || null, c: c || null }, env, request.url);
  if (context.response) {
    return context.response;
  }

  const { uidHex, record } = context as IdentityContext;
  const updatedRecord = {
    ...(record || {}),
    identity_profile: {
      ...(record?.identity_profile || {}),
      emoji,
    },
  };

  try {
    await env.UID_CONFIG.put(uidHex, JSON.stringify(updatedRecord));
  } catch (err: unknown) {
    logger.error("Identity profile update KV write failed", { uidHex, error: getErrorMessage(err) });
    return errorResponse("Failed to save profile", 500);
  }

  logger.info("Identity profile updated", { uidHex, emoji });

  return jsonResponse({
    success: true,
    uid: uidHex,
    maskedUid: buildMaskedUid(uidHex),
    profile: buildIdentityProfile(uidHex, updatedRecord),
  });
}
