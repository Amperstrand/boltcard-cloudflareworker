import { logger, getErrorMessage } from "./logger.js";
import type { Env } from "../types/core.js";
import { SHIFT_SUMMARY_TTL } from "./constants.js";

const SHIFT_OP_PREFIX = "shift_op:";
const LEGACY_SHIFT_PREFIX = "shift:";
const LEGACY_SHIFTS_INDEX_KEY = "shifts:index";
const MAX_SHIFT_SUMMARIES = 200;
const MAX_LIST_PAGES = 100;

export interface ShiftSummary {
  shiftId: string;
  startedAt: number;
  lastActivity: number;
  topupCount: number;
  topupTotal: number;
  chargeCount: number;
  chargeTotal: number;
  refundCount: number;
  refundTotal: number;
  voidCount: number;
  voidTotal: number;
}

type ShiftAction = "topup" | "pos_charge" | "refund" | "void";

interface ShiftOpRecord {
  shiftId: string;
  action: ShiftAction;
  amount: number;
  ts: number;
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
  /** True when the listing stopped at MAX_LIST_PAGES before KV said it was complete. */
  truncated: boolean;
}

async function readShiftOps(kv: KVNamespace, prefix: string): Promise<ShiftOpRead> {
  const records: ShiftOpRecord[] = [];
  const seenKeys = new Set<string>();
  const missingMetaKeys: string[] = [];
  let cursor: string | undefined;
  let truncated = false;

  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const pageResult = await kv.list<ShiftOpRecord>({ prefix, cursor });
    for (const key of pageResult.keys) {
      // One key counts once, whatever the pages return.
      if (seenKeys.has(key.name)) continue;
      seenKeys.add(key.name);
      if (isShiftOpRecord(key.metadata)) {
        records.push(key.metadata);
      } else {
        missingMetaKeys.push(key.name);
      }
    }
    if (pageResult.list_complete) break;
    cursor = pageResult.cursor;
    if (!cursor) break;
    if (page === MAX_LIST_PAGES - 1) truncated = true;
  }

  if (truncated) {
    logger.warn("Shift summary listing stopped at the page bound; the totals are incomplete", {
      pages: MAX_LIST_PAGES,
      records: records.length,
    });
  }

  if (missingMetaKeys.length > 0) {
    const raws = await Promise.all(missingMetaKeys.map((name) => kv.get(name)));
    for (const raw of raws) {
      if (!raw) continue;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isShiftOpRecord(parsed)) records.push(parsed);
      } catch {
        // skip malformed entries
      }
    }
  }

  return { records, truncated };
}

export async function updateShiftSummary(
  env: Env | undefined,
  shiftId: string,
  action: string,
  amount: number,
): Promise<void> {
  if (!env?.UID_CONFIG) return;
  if (!shiftId || !Number.isFinite(amount) || amount <= 0) return;
  if (!isShiftAction(action)) return;

  try {
    const now = Date.now();
    const record: ShiftOpRecord = { shiftId, action, amount, ts: now };
    const key = `${shiftOpPrefix(shiftId)}${String(now).padStart(15, "0")}-${crypto.randomUUID()}`;

    await env.UID_CONFIG.put(key, JSON.stringify(record), {
      expirationTtl: SHIFT_SUMMARY_TTL,
      metadata: record,
    });
  } catch (e: unknown) {
    logger.warn("Failed to update shift summary", { shiftId, action, amount, error: getErrorMessage(e) });
  }
}

export async function getShiftSummary(env: Env | undefined, shiftId: string): Promise<ShiftSummary | null> {
  if (!env?.UID_CONFIG || !shiftId) return null;
  const kv = env.UID_CONFIG;
  try {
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

    return map.get(shiftId) ?? null;
  } catch (e: unknown) {
    logger.warn("Failed to get shift summary", { shiftId, error: getErrorMessage(e) });
    return null;
  }
}

export interface ShiftSummaryListing {
  summaries: ShiftSummary[];
  /** True when the record listing hit its page bound: the totals are incomplete, not zero. */
  truncated: boolean;
}

export async function listShiftSummariesWithStatus(env: Env | undefined): Promise<ShiftSummaryListing> {
  if (!env?.UID_CONFIG) return { summaries: [], truncated: false };
  const kv = env.UID_CONFIG;
  try {
    const [opRead, legacyIndexRaw] = await Promise.all([
      readShiftOps(kv, SHIFT_OP_PREFIX),
      kv.get(LEGACY_SHIFTS_INDEX_KEY),
    ]);

    const map = new Map<string, ShiftSummary>();
    for (const op of opRead.records) {
      applyOp(map, op);
    }

    if (legacyIndexRaw) {
      try {
        const index = JSON.parse(legacyIndexRaw) as LegacyShiftIndexEntry[];
        if (Array.isArray(index) && index.length > 0) {
          const seen = new Map<string, number>();
          for (const entry of index) {
            if (!entry || typeof entry.shiftId !== "string" || entry.shiftId.length === 0) continue;
            const startedAt = typeof entry.startedAt === "number" && Number.isFinite(entry.startedAt) ? entry.startedAt : 0;
            const prev = seen.get(entry.shiftId);
            if (prev === undefined || startedAt > prev) seen.set(entry.shiftId, startedAt);
          }
          const legacyIds = [...seen.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, MAX_SHIFT_SUMMARIES)
            .map(([id]) => id);
          const raws = await Promise.all(legacyIds.map((id) => kv.get(LEGACY_SHIFT_PREFIX + id)));
          for (const raw of raws) {
            const legacy = parseLegacySummary(raw);
            if (legacy) mergeLegacySummary(map, legacy);
          }
        }
      } catch {
        // ignore malformed legacy index
      }
    }

    const summaries = [...map.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, MAX_SHIFT_SUMMARIES);

    logger.info("Shift summaries loaded", {
      opsCount: opRead.records.length,
      returned: summaries.length,
      truncated: opRead.truncated,
    });
    return { summaries, truncated: opRead.truncated };
  } catch (e: unknown) {
    logger.warn("Failed to list shift summaries", { error: getErrorMessage(e) });
    return { summaries: [], truncated: false };
  }
}

/** The summaries alone, for callers that do not surface the truncation flag (health, reports). */
export async function listShiftSummaries(env: Env | undefined): Promise<ShiftSummary[]> {
  return (await listShiftSummariesWithStatus(env)).summaries;
}
