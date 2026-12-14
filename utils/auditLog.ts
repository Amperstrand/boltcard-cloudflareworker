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

export async function _listAuditEvents(env: Env | undefined, { limit = AUDIT_LIST_DEFAULT_LIMIT, cursor }: { limit?: number; cursor?: string } = {}) {
  if (!env?.UID_CONFIG) return { events: [], cursor: null as string | null };

  try {
    const listResult = await env.UID_CONFIG.list({
      prefix: AUDIT_PREFIX,
      limit,
      cursor: cursor || undefined,
    });

    const events: Record<string, unknown>[] = [];
    const values = await Promise.all(
      listResult.keys.map((key) =>
        env.UID_CONFIG!.get(key.name).then((raw) => {
          if (!raw) return null;
          try { return JSON.parse(raw); } catch { return null; }
        }).catch(() => null)
      )
    );

    for (const entry of values) {
      if (entry) events.push(entry);
    }

    events.sort((a, b) => (b.timestamp as number) - (a.timestamp as number));

    return {
      events,
      cursor: listResult.list_complete ? null : (listResult as { cursor?: string }).cursor,
    };
  } catch (e: unknown) {
    logger.warn("Failed to list audit events", { error: getErrorMessage(e) });
    return { events: [], cursor: null as string | null };
  }
}
