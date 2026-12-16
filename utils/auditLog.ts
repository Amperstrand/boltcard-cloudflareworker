import { logger } from "./logger.js";
import { getErrorMessage } from "../utils/logger.js";
import type { Env } from "../types/core.js";
import {
  AUDIT_LOG_TTL, AUDIT_LIST_DEFAULT_LIMIT, AUDIT_LIST_EMPTY_PAGE_STEPS,
  AUDIT_NEWEST_LIMIT, AUDIT_NEWEST_MAX_LISTINGS, AUDIT_NEWEST_PAGE_SIZE,
} from "./constants.js";
import { updateShiftSummary } from "./shiftSummary.js";
import { newestKeyNames, type KeyShape } from "./kvNewest.js";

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
 * (D-039): the listing and its reads throw, and the caller decides. An entry that is not an event
 * is skipped, as before, and said with one line when others were read.
 *
 * A store page can come back empty with more behind it, for the keys it stepped over are gone
 * (expired or deleted) and are not listed. This reader asks for the first keys of the audit prefix,
 * the oldest ones, so a page that reads no event is followed (`AUDIT_LIST_EMPTY_PAGE_STEPS` pages at
 * most). A listing that then still read no event, whether it listed entries or not, throws: that is
 * a store that could not be read, not an empty history. Only a listing that ends without having
 * listed one entry answers empty (issue #201).
 */
export async function listAuditEventsWithStatus(env: Env | undefined, { limit = AUDIT_LIST_DEFAULT_LIMIT, cursor }: AuditListOptions = {}) {
  if (!env?.UID_CONFIG) throw new Error("The store is not bound");

  const events: Record<string, unknown>[] = [];
  let listed = 0;
  let missing = 0;
  let malformed = 0;
  let next: string | undefined = cursor || undefined;
  for (let step = 0; ; step++) {
    const page: KVNamespaceListResult<unknown> = await env.UID_CONFIG.list({ prefix: AUDIT_PREFIX, limit, cursor: next });
    listed += page.keys.length;
    const values = await Promise.all(page.keys.map((key) => env.UID_CONFIG!.get(key.name)));
    for (const raw of values) {
      if (raw === null) { missing += 1; continue; }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          events.push(parsed as Record<string, unknown>);
        } else {
          malformed += 1;
        }
      } catch {
        malformed += 1;
      }
    }
    next = page.list_complete ? undefined : ((page as { cursor?: string }).cursor || undefined);
    if (events.length > 0 || next === undefined || step >= AUDIT_LIST_EMPTY_PAGE_STEPS) break;
  }

  if (events.length === 0 && (listed > 0 || next !== undefined)) {
    logger.warn("Audit events are listed but none could be read", { listed, missing, malformed, more: next !== undefined });
    throw new Error("Audit events are listed but none could be read");
  }
  if (missing + malformed > 0) {
    logger.warn("Audit events are listed and some could not be read", { listed, missing, malformed });
  }
  events.sort((a, b) => (b.timestamp as number) - (a.timestamp as number));

  return { events, cursor: next ?? null };
}

/** An audit key after its prefix: thirteen digits of milliseconds, a hyphen, eight hex characters. */
const AUDIT_KEY_SHAPE: KeyShape = {
  timestampDigits: 13,
  alphabetAt: (position) => (position < 13 ? "0123456789" : position === 13 ? "-" : "0123456789abcdef"),
  emptyPageSteps: AUDIT_LIST_EMPTY_PAGE_STEPS,
  pageSize: AUDIT_NEWEST_PAGE_SIZE,
};

/**
 * The newest audit events, newest first: what a page shows as its recent activity. The listing reader
 * above starts at the oldest key; this one finds the last keys of the prefix by a bounded search
 * (`newestKeyNames`) and reads them. It answers like that reader when the store cannot be read
 * (D-039): events listed but none readable, a range the store hid, or a search cut short by its
 * budget, throw, and the caller decides. A store that lists nothing and says it is complete is empty.
 */
export async function listNewestAuditEvents(
  env: Env | undefined,
  { limit = AUDIT_NEWEST_LIMIT, maxListings = AUDIT_NEWEST_MAX_LISTINGS }: { limit?: number; maxListings?: number } = {},
) {
  if (!env?.UID_CONFIG) throw new Error("The store is not bound");

  const found = await newestKeyNames(env.UID_CONFIG, AUDIT_PREFIX, limit, maxListings, String(Date.now()), AUDIT_KEY_SHAPE);
  if (found.exhausted) {
    logger.warn("The newest audit events were not found within the listing budget", { found: found.names.length, listings: found.listings });
    throw new Error(`The newest audit events were not found within ${maxListings} listings`);
  }
  if (found.hidden) {
    if (found.names.length === 0) {
      logger.warn("Audit events are listed but none could be read", { listed: 0, missing: 0, malformed: 0, more: true });
      throw new Error("Audit events are listed but none could be read");
    }
    // A range the store did not show may hold the newest: what was found is not the recent activity.
    logger.warn("Audit events are listed but the newest could not be read", { found: found.names.length, listings: found.listings });
    throw new Error("Audit events are listed but the newest could not be read");
  }

  let missing = 0;
  let malformed = 0;
  const events: Record<string, unknown>[] = [];
  const values = await Promise.all(found.names.map((name) => env.UID_CONFIG!.get(name)));
  for (const raw of values) {
    if (raw === null) { missing += 1; continue; }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        events.push(parsed as Record<string, unknown>);
      } else {
        malformed += 1;
      }
    } catch {
      malformed += 1;
    }
  }

  if (events.length === 0 && found.names.length > 0) {
    logger.warn("Audit events are listed but none could be read", { listed: found.names.length, missing, malformed, more: false });
    throw new Error("Audit events are listed but none could be read");
  }
  if (missing + malformed > 0) {
    logger.warn("Audit events are listed and some could not be read", { listed: found.names.length, missing, malformed });
  }
  events.sort((a, b) => (b.timestamp as number) - (a.timestamp as number));

  return { events, listings: found.listings };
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
