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
  venueTotals: { topupCount: number; topupTotal: number; outstandingBalance: number; netCashIn: number };
}

async function recon(): Promise<ReconResponse> {
  const resp = await apiFetch("/operator/reconciliation/data");
  expect(resp.status).toBe(200);
  return (await resp.json()) as ReconResponse;
}

describe("venue totals cover every shift", () => {
  beforeAll(async () => {
    resetAll();
    await operatorLogin();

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

    expect(after.totalShifts).toBeGreaterThanOrEqual(SEEDED_SHIFTS);
    expect(after.summaries.length).toBeLessThanOrEqual(200);
    // Every seeded shift: 205 x 100.
    expect(after.venueTotals.topupTotal).toBeGreaterThanOrEqual(SEEDED_SHIFTS * 100);
    const seededRows = after.venueTotals.topupCount;
    expect(seededRows).toBeGreaterThanOrEqual(SEEDED_SHIFTS);
    expect(after.shiftsOmitted).toBe(after.totalShifts - after.summaries.length);
    expect(after.shiftsOmitted).toBeGreaterThanOrEqual(SEEDED_SHIFTS - 200);
    expect(after.truncated).toBe(false);
  });

  it("shift report: the same complete totals, a note on the omitted rows, no truncation warning", async () => {
    const reconNow = await recon();
    const resp = await apiFetch("/operator/shift/report");
    expect(resp.status).toBe(200);
    expect(resp.headers.get("X-Shift-Report-Truncated")).toBe("false");
    const html = await resp.text();

    const topups = html.match(/<div class="total-label">Top-ups<\/div>\s*<div class="total-value[^"]*"[^>]*>([^<]+)<\/div>/)?.[1]?.trim();
    expect(topups).toBe(reconNow.venueTotals.topupTotal.toLocaleString());
    expect(html).toContain(`Totals cover all ${reconNow.totalShifts} shifts; the table lists the ${reconNow.summaries.length} most recent.`);
    expect(html).not.toContain('id="truncation-warning"');
    expect((html.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i)?.[1]?.match(/<tr\b/gi) ?? []).length).toBe(reconNow.summaries.length);
  });
});
