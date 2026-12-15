import { logger } from "./logger.js";
import { getErrorMessage } from "../utils/logger.js";
import type { Env } from "../types/core.js";
import { AUDIT_LOG_TTL, AUDIT_LIST_DEFAULT_LIMIT } from "./constants.js";
import { updateShiftSummary } from "./shiftSummary.js";

const AUDIT_PREFIX = "audit_log:";

interface AuditEventParams {
  action: string;
  uidHex?: string | null;
  operatorShiftId?: string | null;
  details?: Record<string, unknown>;
  shiftDedupeKey?: string;
}


export async function recordAuditEvent(env: Env | undefined, { action, uidHex, operatorShiftId, details = {}, shiftDedupeKey }: AuditEventParams) {
  if (!env?.UID_CONFIG) return;

  try {
    const timestamp = Date.now();
    const id = `${timestamp}-${crypto.randomUUID().slice(0, 8)}`;
    const entry = {
      id,
      timestamp,
      action,
      uid: uidHex || null,
      operator: operatorShiftId || null,
      details,
    };

    await env.UID_CONFIG.put(
      AUDIT_PREFIX + id,
      JSON.stringify(entry),
      { expirationTtl: AUDIT_LOG_TTL }
    );

    const amount = typeof details.amount === 'number' ? details.amount : 0;
    if (amount > 0 && operatorShiftId) {
      await updateShiftSummary(env, operatorShiftId, action, amount, shiftDedupeKey ? { dedupeKey: shiftDedupeKey } : undefined);
    }
  } catch (e: unknown) {
    logger.warn("Failed to record audit event", { action, uidHex, error: getErrorMessage(e) });
  }
}

type AuditListOptions = { limit?: number; cursor?: string };

/**
 * The audit listing for a report that must not answer "nothing happened" on a failed store read
 * (D-039): the listing and its reads throw, and the caller decides. An entry that does not parse
 * is skipped, as before.
 */
export async function listAuditEventsWithStatus(env: Env | undefined, { limit = AUDIT_LIST_DEFAULT_LIMIT, cursor }: AuditListOptions = {}) {
  if (!env?.UID_CONFIG) throw new Error("The store is not bound");

  const listResult = await env.UID_CONFIG.list({
    prefix: AUDIT_PREFIX,
    limit,
    cursor: cursor || undefined,
  });

  const values = await Promise.all(listResult.keys.map((key) => env.UID_CONFIG!.get(key.name)));

  const events: Record<string, unknown>[] = [];
  for (const raw of values) {
    if (!raw) continue;
    try { events.push(JSON.parse(raw) as Record<string, unknown>); } catch { /* not an event */ }
  }
  events.sort((a, b) => (b.timestamp as number) - (a.timestamp as number));

  return {
    events,
    cursor: listResult.list_complete ? null : (listResult as { cursor?: string }).cursor,
  };
}

/**
 * The best-effort listing: a failed read answers empty, and is logged. (A single entry whose read
 * fails empties the whole answer, where it used to drop that entry.)
 */
export async function _listAuditEvents(env: Env | undefined, options: AuditListOptions = {}) {
  if (!env?.UID_CONFIG) return { events: [], cursor: null as string | null };
  try {
    return await listAuditEventsWithStatus(env, options);
  } catch (e: unknown) {
    logger.warn("Failed to list audit events", { error: getErrorMessage(e) });
    return { events: [], cursor: null as string | null };
  }
}
