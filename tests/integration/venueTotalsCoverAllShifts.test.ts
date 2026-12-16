// The venue totals of /operator/reconciliation/data and /operator/shift/report
// cover every shift; only the per-shift table is capped at the most recent rows.
// Before this the totals were the 200 listed rows added up, so a venue with more
// than 200 shifts in a retention period lost the older ones from its totals
// without a signal.
//
// Run: npx vitest run --config vitest.integration.config.js tests/integration/venueTotalsCoverAllShifts.test.ts

import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:workers";
import type { Env } from "../../types/core.js";
import { apiFetch, operatorLogin, resetAll } from "./helpers.js";

const SEEDED_SHIFTS = 205;

interface ReconResponse {
  summaries: unknown[];
  totalShifts: number;
  shiftsOmitted: number;
  truncated: boolean;
  unread: number;
  venueTotals: { topupCount: number; topupTotal: number; outstandingBalance: number; netCashIn: number };
}

async function recon(): Promise<ReconResponse> {
  const resp = await apiFetch("/operator/reconciliation/data");
  expect(resp.status).toBe(200);
  return (await resp.json()) as ReconResponse;
}

describe("venue totals cover every shift", () => {
  const seededTopupTotal = SEEDED_SHIFTS * 100;
  let before: ReconResponse;

  beforeAll(async () => {
    resetAll();
    await operatorLogin();
    before = await recon();

    const kv = (env as unknown as Env).UID_CONFIG!;
    const nonce = crypto.randomUUID().slice(0, 8);
    for (let i = 0; i < SEEDED_SHIFTS; i += 50) {
      await Promise.all(
        Array.from({ length: Math.min(50, SEEDED_SHIFTS - i) }, async (_, k) => {
          const n = i + k;
          const shiftId = `vt-${nonce}-${String(n).padStart(4, "0")}`;
          const record = { shiftId, action: "topup", amount: 100, ts: 1_700_000_000_000 + n };
          await kv.put(`shift_op:${shiftId}:000000000001000-${n}`, JSON.stringify(record), {
            expirationTtl: 3600,
            metadata: record,
          });
        }),
      );
    }
  });

  it("reconciliation data: totals over all shifts, the table capped and the omission reported, no truncation", async () => {
    const after = await recon();

    // Every seeded shift is counted: 205 x 100. Before this the handlers added
    // up the 200 listed rows, so five shifts were missing.
    expect(after.venueTotals.topupTotal - before.venueTotals.topupTotal).toBe(seededTopupTotal);
    expect(after.venueTotals.topupCount - before.venueTotals.topupCount).toBe(SEEDED_SHIFTS);
    expect(after.venueTotals.outstandingBalance - before.venueTotals.outstandingBalance).toBe(seededTopupTotal);
    expect(after.totalShifts - before.totalShifts).toBe(SEEDED_SHIFTS);
    // The table is capped at the most recent rows, and says so.
    expect(after.summaries).toHaveLength(200);
    expect(after.shiftsOmitted).toBe(after.totalShifts - after.summaries.length);
    expect(after.shiftsOmitted).toBe(before.totalShifts + SEEDED_SHIFTS - 200);
    // Every listed shift record was read (issue #204).
    expect(after.unread).toBe(0);
    expect(after.truncated).toBe(false);
  });

  it("shift report: the same complete totals, a note on the omitted rows, no truncation warning", async () => {
    const reconNow = await recon();
    const resp = await apiFetch("/operator/shift/report");
    expect(resp.status).toBe(200);
    expect(resp.headers.get("X-Shift-Report-Truncated")).toBe("false");
    expect(resp.headers.get("X-Shift-Report-Unread")).toBe("0");
    const html = await resp.text();

    const topups = html.match(/<div class="total-label">Top-ups<\/div>\s*<div class="total-value[^"]*"[^>]*>([^<]+)<\/div>/)?.[1]?.trim();
    expect(topups).toBe(reconNow.venueTotals.topupTotal.toLocaleString());
    expect(html).toContain(
      `Table: the ${reconNow.summaries.length.toLocaleString()} most recent of the ${reconNow.totalShifts.toLocaleString()} shifts found. Totals: every shift found.`,
    );
    expect(html).not.toContain('id="truncation-warning"');
    expect(html).not.toContain('id="unread-warning"');
    expect((html.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i)?.[1]?.match(/<tr\b/gi) ?? []).length).toBe(reconNow.summaries.length);
  });
});
