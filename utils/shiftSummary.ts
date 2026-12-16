import { logger, getErrorMessage } from "./logger.js";
import type { Env } from "../types/core.js";
import { SHIFT_SUMMARY_TTL, AUDIT_LIST_EMPTY_PAGE_STEPS } from "./constants.js";

const SHIFT_OP_PREFIX = "shift_op:";
const LEGACY_SHIFT_PREFIX = "shift:";
const LEGACY_SHIFTS_INDEX_KEY = "shifts:index";
/** The per-shift rows a listing returns (most recent first). The totals are never capped. */
export const MAX_SHIFT_SUMMARIES = 200;
const MAX_LIST_PAGES = 100;
/** A record written under an idempotency key is named `<shift prefix>idem-<hash of the operation>`. */
const IDEMPOTENT_RECORD_MARK = "idem-";
/** Marks the shift that counted an operation protected by an idempotency key. */
const SHIFT_OWNED_PREFIX = "shift_owned:";
const KV_GET_BATCH_SIZE = 100;

export interface ShiftCounters {
  topupCount: number;
  topupTotal: number;
  chargeCount: number;
  chargeTotal: number;
  refundCount: number;
  refundTotal: number;
  voidCount: number;
  voidTotal: number;
}

export interface ShiftSummary extends ShiftCounters {
  shiftId: string;
  startedAt: number;
  lastActivity: number;
}

/** The venue totals every report shows: the counters over a set of shifts plus the two derived figures. */
export interface VenueTotals extends ShiftCounters {
  outstandingBalance: number;
  netCashIn: number;
}

type ShiftAction = "topup" | "pos_charge" | "refund" | "void";

interface ShiftOpRecord {
  shiftId: string;
  action: ShiftAction;
  amount: number;
  ts: number;
  /** Set on read for a record written under an idempotency key: the hash in its key name. */
  opId?: string;
}

interface LegacyShiftIndexEntry {
  shiftId: string;
  startedAt: number;
}

const VALID_ACTIONS: ReadonlySet<string> = new Set<ShiftAction>(["topup", "pos_charge", "refund", "void"]);

function isShiftAction(action: string): action is ShiftAction {
  return VALID_ACTIONS.has(action);
}

function shiftOpPrefix(shiftId: string): string {
  return `${SHIFT_OP_PREFIX}${encodeURIComponent(shiftId)}:`;
}

function emptySummary(shiftId: string, ts: number): ShiftSummary {
  return {
    shiftId,
    startedAt: ts,
    lastActivity: ts,
    topupCount: 0,
    topupTotal: 0,
    chargeCount: 0,
    chargeTotal: 0,
    refundCount: 0,
    refundTotal: 0,
    voidCount: 0,
    voidTotal: 0,
  };
}

function isShiftOpRecord(value: unknown): value is ShiftOpRecord {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.shiftId === "string" &&
    r.shiftId.length > 0 &&
    typeof r.action === "string" &&
    isShiftAction(r.action) &&
    typeof r.amount === "number" &&
    Number.isFinite(r.amount) &&
    r.amount > 0 &&
    typeof r.ts === "number" &&
    Number.isFinite(r.ts)
  );
}

/** The operation a record name was written for, when it was written under an idempotency key. */
function opIdOf(keyName: string): string | undefined {
  // Only the last separator counts: a shift id may contain the letters.
  const lastSeparator = keyName.lastIndexOf(":");
  if (lastSeparator === -1) return undefined;
  const lastPart = keyName.slice(lastSeparator + 1);
  return lastPart.startsWith(IDEMPOTENT_RECORD_MARK) ? lastPart.slice(IDEMPOTENT_RECORD_MARK.length) : undefined;
}

function parseLegacySummary(raw: string | null): ShiftSummary | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof parsed.shiftId !== "string" ||
      parsed.shiftId.length === 0
    ) {
      return null;
    }
    const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    return {
      shiftId: parsed.shiftId,
      startedAt: num(parsed.startedAt),
      lastActivity: num(parsed.lastActivity),
      topupCount: num(parsed.topupCount),
      topupTotal: num(parsed.topupTotal),
      chargeCount: num(parsed.chargeCount),
      chargeTotal: num(parsed.chargeTotal),
      refundCount: num(parsed.refundCount),
      refundTotal: num(parsed.refundTotal),
      voidCount: num(parsed.voidCount),
      voidTotal: num(parsed.voidTotal),
    };
  } catch {
    return null;
  }
}

function applyOp(map: Map<string, ShiftSummary>, op: ShiftOpRecord): void {
  let summary = map.get(op.shiftId);
  if (!summary) {
    summary = emptySummary(op.shiftId, op.ts);
    map.set(op.shiftId, summary);
  } else {
    if (op.ts < summary.startedAt) summary.startedAt = op.ts;
    if (op.ts > summary.lastActivity) summary.lastActivity = op.ts;
  }

  if (op.action === "topup") {
    summary.topupCount++;
    summary.topupTotal += op.amount;
  } else if (op.action === "pos_charge") {
    summary.chargeCount++;
    summary.chargeTotal += op.amount;
  } else if (op.action === "refund") {
    summary.refundCount++;
    summary.refundTotal += op.amount;
  } else if (op.action === "void") {
    summary.voidCount++;
    summary.voidTotal += op.amount;
  }
}

function mergeLegacySummary(map: Map<string, ShiftSummary>, legacy: ShiftSummary): void {
  const existing = map.get(legacy.shiftId);
  if (!existing) {
    map.set(legacy.shiftId, { ...legacy });
    return;
  }
  existing.startedAt = Math.min(existing.startedAt, legacy.startedAt);
  existing.lastActivity = Math.max(existing.lastActivity, legacy.lastActivity);
  existing.topupCount += legacy.topupCount;
  existing.topupTotal += legacy.topupTotal;
  existing.chargeCount += legacy.chargeCount;
  existing.chargeTotal += legacy.chargeTotal;
  existing.refundCount += legacy.refundCount;
  existing.refundTotal += legacy.refundTotal;
  existing.voidCount += legacy.voidCount;
  existing.voidTotal += legacy.voidTotal;
}

interface ShiftOpRead {
  records: ShiftOpRecord[];
  /** True when the listing stopped before KV said it was complete: at MAX_LIST_PAGES, or when KV said there is more and gave no cursor. */
  truncated: boolean;
  /** The listed records that could not be read: the store answered nothing, or not a record (issue #204). */
  unread: number;
}

/**
 * Every record under `prefix`. A record whose metadata the listing carries is taken from the
 * listing; one without it is read by its name.
 *
 * A record that cannot be read is counted, not dropped as if it were absent: the totals would be
 * those of what was read, and nothing would say so. A listing that read no record although it listed
 * some, or while the store says there is more, throws, and the caller decides: a report answers 500,
 * a figure is absent, never zero.
 *
 * A store page can come back empty with more behind it, for the keys it stepped over are gone. While
 * no record has been read, such a listing is followed `AUDIT_LIST_EMPTY_PAGE_STEPS` pages at the most,
 * as the audit reader does (issue #202); a listing that then still read no record is a store that could
 * not be read, not an empty history.
 */
async function readShiftOps(kv: KVNamespace, prefix: string): Promise<ShiftOpRead> {
  const records: ShiftOpRecord[] = [];
  const seenKeys = new Set<string>();
  let missing = 0;
  let malformed = 0;
  let cursor: string | undefined;
  let truncated = false;
  let cutReason: "page_bound" | "no_cursor" | null = null;
  let more = false;
  let pageListings = 0;

  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const pageResult = await kv.list<ShiftOpRecord>({ prefix, cursor });
    pageListings += 1;
    const unreadKeys: string[] = [];
    for (const key of pageResult.keys) {
      // One key counts once, whatever the pages return.
      if (seenKeys.has(key.name)) continue;
      seenKeys.add(key.name);
      if (isShiftOpRecord(key.metadata)) {
        records.push({ ...key.metadata, opId: opIdOf(key.name) });
      } else {
        unreadKeys.push(key.name);
      }
    }
    const raws = await Promise.all(unreadKeys.map((name) => kv.get(name)));
    for (const [i, raw] of raws.entries()) {
      if (raw === null) {
        missing += 1;
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isShiftOpRecord(parsed)) {
          records.push({ ...parsed, opId: opIdOf(unreadKeys[i]!) });
        } else {
          malformed += 1;
        }
      } catch {
        malformed += 1;
      }
    }

    if (pageResult.list_complete) break;
    cursor = pageResult.cursor;
    if (!cursor) {
      // The store says there is more and gives no way on: what was listed is not all of it.
      truncated = true;
      cutReason = "no_cursor";
      break;
    }
    if (page === MAX_LIST_PAGES - 1) {
      truncated = true;
      cutReason = "page_bound";
    }
    if (records.length === 0 && page >= AUDIT_LIST_EMPTY_PAGE_STEPS) {
      more = true;
      break;
    }
  }

  if (truncated) {
    logger.warn("Shift summary listing stopped before the store said it was complete; the totals are incomplete", {
      pages: pageListings,
      records: records.length,
      reason: cutReason,
    });
  }

  const listed = seenKeys.size;
  if (records.length === 0 && (listed > 0 || more)) {
    logger.warn("Shift records are listed but none could be read", { listed, missing, malformed, more });
    throw new Error("Shift records are listed but none could be read");
  }
  if (missing + malformed > 0) {
    logger.warn("Shift records are listed and some could not be read", { listed, missing, malformed });
  }

  return { records, truncated, unread: missing + malformed };
}

export interface UpdateShiftSummaryOptions {
  dedupeKey?: string;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function updateShiftSummary(
  env: Env | undefined,
  shiftId: string,
  action: string,
  amount: number,
  options?: UpdateShiftSummaryOptions,
): Promise<void> {
  if (!env?.UID_CONFIG) return;
  if (!shiftId || !Number.isFinite(amount) || amount <= 0) return;
  if (!isShiftAction(action)) return;

  try {
    const now = Date.now();
    const record: ShiftOpRecord = { shiftId, action, amount, ts: now };
    const kv = env.UID_CONFIG;
    const write = (key: string) =>
      kv.put(key, JSON.stringify(record), {
        expirationTtl: SHIFT_SUMMARY_TTL,
        metadata: record,
      });

    if (options?.dedupeKey) {
      // The record's name is fixed by the operation, so every answer writes the
      // same key: the shift counts the operation once. A retry that reaches the
      // Worker in another operator session must not count it a second time
      // there, so the first shift to count it also leaves a mark.
      const opId = await sha256Hex(options.dedupeKey);
      const ownerKey = `${SHIFT_OWNED_PREFIX}${opId}`;
      if ((await kv.get(ownerKey)) !== null) return;
      await write(`${shiftOpPrefix(shiftId)}${IDEMPOTENT_RECORD_MARK}${opId}`);
      await kv.put(ownerKey, shiftId, { expirationTtl: SHIFT_SUMMARY_TTL });
      return;
    }

    await write(`${shiftOpPrefix(shiftId)}${String(now).padStart(15, "0")}-${crypto.randomUUID()}`);
  } catch (e: unknown) {
    logger.warn("Failed to update shift summary", { shiftId, action, amount, error: getErrorMessage(e) });
  }
}

export interface SingleShiftSummaryResult {
  summary: ShiftSummary | null;
  truncated: boolean;
  /** The shift's listed records that could not be read: its totals are short by them. */
  unread: number;
}

/**
 * One shift's summary. A failed store read throws: a report must answer 500, not
 * "unknown shift" for a shift that exists.
 */
export async function getShiftSummaryWithStatus(env: Env | undefined, shiftId: string): Promise<SingleShiftSummaryResult> {
  if (!env?.UID_CONFIG || !shiftId) return { summary: null, truncated: false, unread: 0 };
  const kv = env.UID_CONFIG;
  const [opRead, legacyRaw] = await Promise.all([
    readShiftOps(kv, shiftOpPrefix(shiftId)),
    kv.get(LEGACY_SHIFT_PREFIX + shiftId),
  ]);

  const map = new Map<string, ShiftSummary>();
  const legacy = parseLegacySummary(legacyRaw);
  if (legacy && legacy.shiftId === shiftId) {
    mergeLegacySummary(map, legacy);
  }
  for (const op of opRead.records) {
    if (op.shiftId === shiftId) applyOp(map, op);
  }

  return { summary: map.get(shiftId) ?? null, truncated: opRead.truncated, unread: opRead.unread };
}

/** `getShiftSummaryWithStatus` for a caller that shows a hint, not a report: empty when the store cannot be read. */
export async function getShiftSummary(env: Env | undefined, shiftId: string): Promise<ShiftSummary | null> {
  try {
    return (await getShiftSummaryWithStatus(env, shiftId)).summary;
  } catch (e: unknown) {
    logger.warn("Failed to get shift summary", { shiftId, error: getErrorMessage(e) });
    return null;
  }
}

export interface ShiftSummaryListing {
  /** The `MAX_SHIFT_SUMMARIES` most recent shifts. */
  summaries: ShiftSummary[];
  /** Over every shift found, listed or not. */
  totals: VenueTotals;
  /** The number of distinct shifts the records name. */
  totalShifts: number;
  /** True when the record listing hit its page bound: the totals are incomplete, not zero. */
  truncated: boolean;
  /** The listed records that could not be read: the totals are short by them, not zero. */
  unread: number;
}

/** The counters of `summaries` added up, plus the two figures every report derives from them. */
export function aggregateVenueTotals(summaries: Iterable<ShiftSummary>): VenueTotals {
  const t: VenueTotals = {
    topupCount: 0,
    topupTotal: 0,
    chargeCount: 0,
    chargeTotal: 0,
    refundCount: 0,
    refundTotal: 0,
    voidCount: 0,
    voidTotal: 0,
    outstandingBalance: 0,
    netCashIn: 0,
  };
  for (const s of summaries) {
    t.topupCount += s.topupCount;
    t.topupTotal += s.topupTotal;
    t.chargeCount += s.chargeCount;
    t.chargeTotal += s.chargeTotal;
    t.refundCount += s.refundCount;
    t.refundTotal += s.refundTotal;
    t.voidCount += s.voidCount;
    t.voidTotal += s.voidTotal;
  }
  // A refund is booked as money the venue paid out, a void as money it kept.
  t.outstandingBalance = t.topupTotal - t.chargeTotal - t.refundTotal + t.voidTotal;
  t.netCashIn = t.topupTotal - t.refundTotal;
  return t;
}

/**
 * Every shift's totals and the most recent rows. A failed store read throws: a
 * report must answer 500, not zero totals that look like a quiet day. A record
 * that is listed but cannot be read is counted (`unread`), and a listing that
 * could read none of them throws like a failed read (issue #204).
 */
export async function listShiftSummariesWithStatus(env: Env | undefined): Promise<ShiftSummaryListing> {
  if (!env?.UID_CONFIG) {
    return { summaries: [], totals: aggregateVenueTotals([]), totalShifts: 0, truncated: false, unread: 0 };
  }
  const kv = env.UID_CONFIG;
  const [opRead, legacyIndexRaw] = await Promise.all([
    readShiftOps(kv, SHIFT_OP_PREFIX),
    kv.get(LEGACY_SHIFTS_INDEX_KEY),
  ]);

  const map = new Map<string, ShiftSummary>();
  const countedOps = new Set<string>();
  for (const op of opRead.records) {
    // One operation protected by an idempotency key counts once, whichever
    // shifts hold a record for it.
    if (op.opId) {
      if (countedOps.has(op.opId)) continue;
      countedOps.add(op.opId);
    }
    applyOp(map, op);
  }

  // The legacy index names the pre-upgrade `shift:<id>` summaries. Only its
  // parsing is forgiving: a store read that fails below is a failed report.
  let legacyIndex: unknown = null;
  if (legacyIndexRaw) {
    try {
      legacyIndex = JSON.parse(legacyIndexRaw);
    } catch {
      logger.warn("Legacy shift index is malformed; its shifts are not in the totals");
    }
  }
  if (Array.isArray(legacyIndex) && legacyIndex.length > 0) {
    const seen = new Set<string>();
    const legacyIds: string[] = [];
    for (const entry of legacyIndex) {
      const id = (entry as LegacyShiftIndexEntry | null)?.shiftId;
      if (typeof id !== "string" || id.length === 0 || seen.has(id)) continue;
      seen.add(id);
      legacyIds.push(id);
    }
    for (let i = 0; i < legacyIds.length; i += KV_GET_BATCH_SIZE) {
      const raws = await Promise.all(legacyIds.slice(i, i + KV_GET_BATCH_SIZE).map((id) => kv.get(LEGACY_SHIFT_PREFIX + id)));
      for (const raw of raws) {
        const legacy = parseLegacySummary(raw);
        if (legacy) mergeLegacySummary(map, legacy);
      }
    }
  }

  // The totals are taken before the listing is capped: a cap on what is
  // shown must not change what is counted.
  const totals = aggregateVenueTotals(map.values());
  const summaries = [...map.values()]
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, MAX_SHIFT_SUMMARIES);

  logger.info("Shift summaries loaded", {
    opsCount: opRead.records.length,
    totalShifts: map.size,
    returned: summaries.length,
    truncated: opRead.truncated,
    unread: opRead.unread,
  });
  return { summaries, totals, totalShifts: map.size, truncated: opRead.truncated, unread: opRead.unread };
}

/** The most recent summaries for a caller that shows a hint, not a report: empty when the store cannot be read. */
export async function listShiftSummaries(env: Env | undefined): Promise<ShiftSummary[]> {
  try {
    return (await listShiftSummariesWithStatus(env)).summaries;
  } catch (e: unknown) {
    logger.warn("Failed to list shift summaries", { error: getErrorMessage(e) });
    return [];
  }
}
