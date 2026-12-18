import { logger, getErrorMessage } from "../utils/logger.js";
import type { Env } from "../types/core.js";
import { errorResponse } from "../utils/responses.js";
import { requireOperator } from "../middleware/operatorAuth.js";
import {
  aggregateVenueTotals,
  listShiftSummariesWithStatus,
  getShiftSummaryWithStatus,
  type ShiftSummary,
  type VenueTotals,
} from "../utils/shiftSummary.js";
import { getCurrencyLabel } from "../utils/currency.js";
import { parsePositiveInt } from "../utils/validation.js";
import { newestKeyPager } from "../utils/kvNewest.js";
import { AUDIT_KEY_SHAPE } from "../utils/auditLog.js";
import { staticScript } from "../utils/rawTemplate.js";
import { BUILD_REVISION } from "../utils/buildInfo.js";

const AUDIT_PREFIX = "audit_log:";
const KV_LIST_PAGE_MAX = 1000;
const KV_GET_BATCH_SIZE = 100;
export const AUDIT_EXPORT_MAX_PAGES = 20;
export const AUDIT_EXPORT_TIME_BUDGET_MS = 25_000;

export interface AuditExportOptions {
  pageSize?: number;
  maxPages?: number;
  timeBudgetMs?: number;
  /** The export's clock, in milliseconds: the time the walk back starts from, and the time the budget is measured by. */
  now?: () => number;
}

export type AuditExportTruncatedReason = "page_limit" | "time_budget";

/** What the JSON download is: an object, so that it can say of itself whether it is whole (issue #216). */
export interface AuditExportJson {
  events: Record<string, unknown>[];
  truncated: boolean;
  reason: AuditExportTruncatedReason | null;
  pages: number;
}

/** A cut always names its reason: it cannot be missing from a cut. The end a cut leaves out is fixed: the oldest. */
interface AuditExportCut {
  truncated: true;
  truncatedReason: AuditExportTruncatedReason;
}

interface WholeAuditExport {
  truncated: false;
  truncatedReason: null;
}

type CollectedAuditEvents = {
  events: Record<string, unknown>[];
  pagesRead: number;
  /** The listed entries that could not be read: the store answered nothing, or not an event (issue #204). */
  unread: number;
} & (AuditExportCut | WholeAuditExport);

/** What a cut download says of itself: the reason, the pages read, and the end that is missing (issue #216). */
function auditExportCutNotice(reason: AuditExportTruncatedReason, pages: number): string {
  return `truncated: ${reason} after ${pages} pages; the oldest events are not in this file`;
}

function csvEscape(value: unknown): string {
  const s = String(value ?? "");
  if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

function formatEpochMs(ms: unknown): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  return new Date(ms).toISOString();
}

/**
 * Every audit event, newest first, so that a bound ends the read at its oldest end (issue #216).
 *
 * The store lists a prefix from its oldest key and has no way back from the end, so the read walks
 * the key space back from the clock (`newestKeyPager`): the widest range of the clock that one page
 * holds whole first, then the ranges before it. Each step answers one whole range, and the read
 * stops between steps, at a listing it is not allowed or with its time spent: what it holds then
 * is the newest events, and what it lacks the oldest. A bound that ends the read before one range
 * is answered is a failed export, not an empty download that says it is cut.
 *
 * What is listed but cannot be read is counted and said once (issue #204). Events listed but none
 * read, and a range the store does not show, are a store that could not be read: the read throws.
 */
async function collectAuditEvents(env: Env, options: AuditExportOptions = {}): Promise<CollectedAuditEvents> {
  if (!env?.UID_CONFIG) {
    throw new Error("Audit storage is not configured");
  }

  const kv = env.UID_CONFIG;
  const pageSize = Math.min(Math.max(1, options.pageSize ?? AUDIT_KEY_SHAPE.pageSize), KV_LIST_PAGE_MAX);
  const maxPages = Math.max(1, options.maxPages ?? AUDIT_EXPORT_MAX_PAGES);
  const timeBudgetMs = Math.max(1, options.timeBudgetMs ?? AUDIT_EXPORT_TIME_BUDGET_MS);
  const now = options.now ?? Date.now;
  const startedAt = now();
  const outOfTime = (): boolean => now() - startedAt >= timeBudgetMs;

  const seenKeys = new Set<string>();
  const events: Record<string, unknown>[] = [];
  let cut: AuditExportCut | null = null;
  let batches = 0;
  // What could not be read is counted and said once: it used to be dropped without a trace (issue #204).
  let missing = 0;
  let malformed = 0;

  const pager = newestKeyPager(kv, AUDIT_PREFIX, String(startedAt), { ...AUDIT_KEY_SHAPE, pageSize });
  while (cut === null) {
    const step = await pager.next(() => {
      // The first listing is made whatever the clock says: an export that reads nothing answers nothing.
      if (pager.listings > 0 && outOfTime()) {
        cut = { truncated: true, truncatedReason: "time_budget" };
        return false;
      }
      if (pager.listings >= maxPages) {
        cut = { truncated: true, truncatedReason: "page_limit" };
        return false;
      }
      return true;
    });
    if (step.done) break;

    // A key the store repeats across the range's pages is read once.
    const names: string[] = [];
    for (const name of step.names) {
      if (!seenKeys.has(name)) {
        seenKeys.add(name);
        names.push(name);
      }
    }
    // The range's newest keys first, a hundred at a time: a budget that ends inside the range leaves out its oldest.
    for (let end = names.length; end > 0; end -= KV_GET_BATCH_SIZE) {
      if (batches > 0 && outOfTime()) {
        cut = { truncated: true, truncatedReason: "time_budget" };
        break;
      }
      batches += 1;
      const raws = await Promise.all(names.slice(Math.max(0, end - KV_GET_BATCH_SIZE), end).map((name) => kv.get(name)));
      for (const raw of raws) {
        if (raw === null) {
          missing += 1;
          continue;
        }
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
    }
  }

  const pagesRead = pager.listings;
  // Events listed but none read, or a bound that ended the read before one range was answered: a store
  // that could not be read, not an empty audit log and not a download that says it is cut.
  const listed = seenKeys.size;
  if (events.length === 0 && listed > 0) {
    logger.warn("Audit export: events are listed but none could be read", {
      pages: pagesRead,
      listed,
      missing,
      malformed,
    });
    throw new Error("Audit events are listed but none could be read");
  }
  if (events.length === 0 && cut !== null) {
    logger.warn("Audit export: stopped at a bound before any event was read", {
      pages: pagesRead,
      reason: cut.truncatedReason,
    });
    throw new Error("Audit export stopped at a bound before any event was read");
  }
  if (missing + malformed > 0) {
    logger.warn("Audit export: some listed events could not be read", { pages: pagesRead, listed, missing, malformed });
  }

  events.sort((a, b) => {
    const ta = typeof a.timestamp === "number" && Number.isFinite(a.timestamp) ? a.timestamp : 0;
    const tb = typeof b.timestamp === "number" && Number.isFinite(b.timestamp) ? b.timestamp : 0;
    if (tb !== ta) return tb - ta;
    return String(b.id ?? "").localeCompare(String(a.id ?? ""));
  });

  if (cut) {
    logger.warn("Audit export stopped at work bound", {
      pagesRead,
      events: events.length,
      reason: cut.truncatedReason,
    });
  }

  return cut
    ? { events, pagesRead, unread: missing + malformed, ...cut }
    : { events, pagesRead, unread: missing + malformed, truncated: false, truncatedReason: null };
}

export async function handleAuditExport(
  request: Request,
  env: Env,
  options?: AuditExportOptions,
): Promise<Response> {
  const auth = requireOperator(request, env);
  if (!auth.authorized) return auth.response;

  const url = new URL(request.url);
  const format = url.searchParams.get("format") || "csv";
  const rawLimit = url.searchParams.get("limit");
  let requestedLimit: number | null = null;
  if (rawLimit !== null && rawLimit !== "") {
    requestedLimit = parsePositiveInt(rawLimit);
    if (requestedLimit === null) {
      return errorResponse("Invalid limit: must be a positive integer", 400);
    }
  }

  try {
    const collected = await collectAuditEvents(env, options);
    const events = requestedLimit !== null ? collected.events.slice(0, requestedLimit) : collected.events;
    const commonHeaders: Record<string, string> = {
      "X-Audit-Export-Truncated": collected.truncated ? "true" : "false",
      "X-Audit-Export-Pages": String(collected.pagesRead),
      "X-Audit-Export-Count": String(events.length),
      "X-Audit-Export-Unread": String(collected.unread),
    };
    if (collected.truncated) {
      commonHeaders["X-Audit-Export-Truncated-Reason"] = collected.truncatedReason;
    }

    if (format === "json") {
      const body: AuditExportJson = {
        events,
        truncated: collected.truncated,
        reason: collected.truncated ? collected.truncatedReason : null,
        pages: collected.pagesRead,
      };
      return new Response(JSON.stringify(body, null, 2), {
        headers: {
          "Content-Type": "application/json",
          "Content-Disposition": `attachment; filename="audit-export-${Date.now()}.json"`,
          ...commonHeaders,
        },
      });
    }

    const headers = ["timestamp", "iso_time", "action", "uid", "operator_shift", "amount", "details"];
    const rows: string[] = [headers.join(",")];

    for (const ev of events) {
      const ts = ev.timestamp;
      const details = ev.details as Record<string, unknown> | undefined;
      const amount = details?.amount ?? "";
      const detailStr = details ? JSON.stringify(details) : "";
      rows.push([
        csvEscape(ts),
        csvEscape(formatEpochMs(ts)),
        csvEscape(ev.action),
        csvEscape(ev.uid),
        csvEscape(ev.operator),
        csvEscape(amount),
        csvEscape(detailStr),
      ].join(","));
    }

    if (collected.truncated) {
      rows.push(`# ${auditExportCutNotice(collected.truncatedReason, collected.pagesRead)}`);
    }

    const csv = rows.join("\n");
    return new Response(csv, {
      headers: {
        "Content-Type": "text/csv",
        "Content-Disposition": `attachment; filename="audit-export-${Date.now()}.csv"`,
        ...commonHeaders,
      },
    });
  } catch (e: unknown) {
    logger.error("Audit export failed", { error: getErrorMessage(e) });
    return errorResponse("Failed to export audit data", 500);
  }
}

export async function handleShiftReportPage(request: Request, env: Env): Promise<Response> {
  const auth = requireOperator(request, env);
  if (!auth.authorized) return auth.response;

  const url = new URL(request.url);
  const hasShiftParam = url.searchParams.has("shift");
  const requestedShiftId = url.searchParams.get("shift")?.trim() ?? "";

  try {
    let summaries: ShiftSummary[];
    let totals: VenueTotals;
    let scopeLabel: string;
    let truncated = false;
    let unread = 0;
    let omittedShifts = 0;

    if (hasShiftParam) {
      if (!requestedShiftId) {
        return errorResponse("Shift not found", 404);
      }
      const single = await getShiftSummaryWithStatus(env, requestedShiftId);
      if (!single.summary) {
        return errorResponse("Shift not found", 404);
      }
      summaries = [single.summary];
      totals = aggregateVenueTotals(summaries);
      truncated = single.truncated;
      unread = single.unread;
      scopeLabel = `Shift ${single.summary.shiftId}`;
    } else {
      const listing = await listShiftSummariesWithStatus(env);
      summaries = listing.summaries;
      totals = listing.totals;
      truncated = listing.truncated;
      unread = listing.unread;
      omittedShifts = listing.totalShifts - listing.summaries.length;
      scopeLabel = "All shifts";
    }
    const currency = getCurrencyLabel(env);
    const now = new Date().toISOString();

    const summaryRows = summaries.map((s) => {
      const balance = s.topupTotal - s.chargeTotal - s.refundTotal + s.voidTotal;
      return `<tr class="border-b border-gray-700">
      <td class="px-3 py-2 font-mono text-gray-500 text-xs">${escapeHtml(s.shiftId.slice(0, 8))}</td>
      <td class="px-3 py-2 text-gray-400 text-xs">${new Date(s.startedAt).toLocaleString()}</td>
      <td class="px-3 py-2 text-right text-emerald-400">${s.topupTotal.toLocaleString()}</td>
      <td class="px-3 py-2 text-right text-blue-400">${s.chargeTotal.toLocaleString()}</td>
      <td class="px-3 py-2 text-right text-amber-400">${s.refundTotal.toLocaleString()}</td>
      <td class="px-3 py-2 text-right text-red-400">${s.voidTotal.toLocaleString()}</td>
      <td class="px-3 py-2 text-right text-white font-bold">${balance.toLocaleString()}</td>
    </tr>`;
    }).join("\n");

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Shift Report — ${now}</title>
  ${staticScript("shift-report.js").html}
  <style>
    body { background: #111827; color: #f3f4f6; font-family: system-ui, sans-serif; padding: 2rem; }
    h1 { color: #10b981; font-size: 1.5rem; margin-bottom: 0.5rem; }
    table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
    th { text-align: left; padding: 0.5rem; color: #6b7280; font-size: 0.75rem; text-transform: uppercase; }
    td { padding: 0.5rem; font-size: 0.875rem; }
    .totals { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1rem; margin: 1.5rem 0; }
    .total-card { background: #1f2937; border: 1px solid #374151; border-radius: 0.75rem; padding: 1rem; }
    .total-label { color: #6b7280; font-size: 0.75rem; text-transform: uppercase; }
    .total-value { font-size: 1.5rem; font-weight: bold; margin-top: 0.25rem; }
    .meta { color: #6b7280; font-size: 0.75rem; margin-bottom: 1rem; }
    @media print { .no-print { display: none; } }
  </style>
</head>
<body>
  <h1>Shift Report</h1>
  <p class="meta">Generated ${now} · Scope: ${escapeHtml(scopeLabel)} · Version ${BUILD_REVISION} · Currency: ${escapeHtml(currency)}</p>
  ${truncated ? `<div id="truncation-warning" role="alert" style="background:#78350f;border:1px solid #f59e0b;color:#fef3c7;padding:0.75rem 1rem;border-radius:0.5rem;margin-bottom:1rem;font-size:0.875rem">Warning: shift records were truncated at the listing limit. Displayed totals are incomplete.</div>` : ""}
  ${unread > 0 ? `<div id="unread-warning" role="alert" style="background:#7f1d1d;border:1px solid #ef4444;color:#fee2e2;padding:0.75rem 1rem;border-radius:0.5rem;margin-bottom:1rem;font-size:0.875rem">Warning: ${unread.toLocaleString()} shift record${unread === 1 ? "" : "s"} could not be read. Displayed totals are incomplete.</div>` : ""}
  ${omittedShifts > 0 ? `<div id="listing-note" role="status" style="color:#9ca3af;padding:0.5rem 0;margin-bottom:1rem;font-size:0.8125rem">Table: the ${summaries.length.toLocaleString()} most recent of the ${(summaries.length + omittedShifts).toLocaleString()} shifts found. Totals: every shift found.</div>` : ""}
  <button id="print-report-btn" type="button" class="no-print" style="background:#10b981;color:white;border:none;padding:0.5rem 1rem;border-radius:0.5rem;cursor:pointer;margin-bottom:1rem">Print / Save PDF</button>

  <div class="totals">
    <div class="total-card">
      <div class="total-label">Top-ups</div>
      <div class="total-value text-emerald-400" style="color:#34d399">${totals.topupTotal.toLocaleString()}</div>
      <div style="color:#6b7280;font-size:0.75rem">${totals.topupCount} transactions</div>
    </div>
    <div class="total-card">
      <div class="total-label">Charges</div>
      <div class="total-value" style="color:#60a5fa">${totals.chargeTotal.toLocaleString()}</div>
      <div style="color:#6b7280;font-size:0.75rem">${totals.chargeCount} transactions</div>
    </div>
    <div class="total-card">
      <div class="total-label">Refunds</div>
      <div class="total-value" style="color:#fbbf24">${totals.refundTotal.toLocaleString()}</div>
      <div style="color:#6b7280;font-size:0.75rem">${totals.refundCount} transactions</div>
    </div>
    <div class="total-card">
      <div class="total-label">Voids</div>
      <div class="total-value" style="color:#f87171">${totals.voidTotal.toLocaleString()}</div>
      <div style="color:#6b7280;font-size:0.75rem">${totals.voidCount} transactions</div>
    </div>
    <div class="total-card">
      <div class="total-label">Outstanding Balance</div>
      <div class="total-value" style="color:#f3f4f6">${totals.outstandingBalance.toLocaleString()}</div>
    </div>
    <div class="total-card">
      <div class="total-label">Net Cash In</div>
      <div class="total-value" style="color:#34d399">${totals.netCashIn.toLocaleString()}</div>
    </div>
  </div>

  <table>
    <thead>
      <tr>
        <th>Shift</th>
        <th>Started</th>
        <th class="text-right">Top-ups</th>
        <th class="text-right">Charges</th>
        <th class="text-right">Refunds</th>
        <th class="text-right">Voids</th>
        <th class="text-right">Balance</th>
      </tr>
    </thead>
    <tbody>
      ${summaryRows}
    </tbody>
  </table>
</body>
</html>`;

    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "X-Shift-Report-Truncated": truncated ? "true" : "false",
        "X-Shift-Report-Unread": String(unread),
      },
    });
  } catch (e: unknown) {
    logger.error("Shift report failed", { error: getErrorMessage(e) });
    return errorResponse("Failed to load shift report", 500);
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
