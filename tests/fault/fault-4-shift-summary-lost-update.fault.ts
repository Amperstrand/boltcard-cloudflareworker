import { describe, expect } from "vitest";
import { runFaultScenario, type ScenarioContext } from "./scenarioRunner.js";

// FINDING-4 — docs/engineering-campaign/evidence/C/FAULT-FINDING-4.md
//
// updateShiftSummary() (utils/shiftSummary.ts:46-91) is a read-modify-write
// on Cloudflare KV, which is eventually consistent and has no compare-and-
// swap. If the read returns a value older than the previous writer's put
// (a different edge, or a concurrent request), the previous increment is
// overwritten — and because the stale read looks like "no summary yet",
// `shifts:index` gets a second entry for the same shift, so
// /operator/reconciliation/data lists the shift twice and double-counts it.
//
// The Durable Object ledger is NOT affected: it stays whole. Only the
// KV-derived reconciliation totals are wrong.
//
// Related: the ledger lane's F7 ("shift summary loses concurrent increments")
// covers the concurrent-interleaving route to the same lost update. This
// reproduction reaches it through a stale read under fault injection.
//
// Related: DIV-1 in kv-faults.fault.ts is a different, non-financial
// divergence in the same KV index family.

const DOC = "docs/engineering-campaign/evidence/C/FAULT-FINDING-4.md";

interface ShiftSummaryRow {
  shiftId: string;
  topupCount: number;
  topupTotal: number;
}

async function readShift(ctx: ScenarioContext, shiftId: string): Promise<ShiftSummaryRow> {
  const raw = await ctx.fault.realEnv.UID_CONFIG.get(`shift:${shiftId}`);
  if (!raw) throw new Error(`no shift summary for ${shiftId}`);
  return JSON.parse(raw) as ShiftSummaryRow;
}

async function readIndex(ctx: ScenarioContext): Promise<Array<{ shiftId: string; startedAt: number }>> {
  const raw = await ctx.fault.realEnv.UID_CONFIG.get("shifts:index");
  return raw ? (JSON.parse(raw) as Array<{ shiftId: string; startedAt: number }>) : [];
}

describe("fault-4: stale KV read loses shift accounting and double-lists the shift", () => {
  runFaultScenario({
    id: "fault-4",
    title: "second top-up reads a shift summary older than the first top-up's write",
    seed: 4401,
    expectedDurableOutcome:
      "Two top-ups (+1000, +500) in one shift: DO balance 1500 and ledger whole (invariant), shift summary topupTotal 1500 / " +
      "topupCount 2, exactly one shifts:index entry for the shift, reconciliation venueTotals.topupTotal 1500.",
    known: {
      kind: "finding",
      id: "FINDING-4",
      docPath: DOC,
      summary:
        "A stale (pre-previous-write) read of shift:<id> makes the second top-up overwrite the first: topupTotal 500 instead " +
        "of 1500, a duplicate shifts:index entry, and the shift listed twice in reconciliation data.",
      async observedRun(ctx) {
        const { uid, k1, k2, shiftId } = await firstTopUp(ctx);

        const shiftKey = `shift:${shiftId}`;
        ctx.fault.kvCtrl.setStaleKey(shiftKey, null);
        ctx.fault.kvCtrl.addRule({ key: shiftKey, times: 1, mode: { type: "staleRead" } });
        expect((await ctx.topUp(uid, 500, k1, k2, 3)).status).toBe(200);
        ctx.fault.kvCtrl.clearRules();

        const snap = await ctx.assertLedgerWhole(uid);
        expect(snap.balance).toBe(1500);

        expect(await readShift(ctx, shiftId)).toMatchObject({ topupCount: 1, topupTotal: 500 });
        expect((await readIndex(ctx)).filter((e) => e.shiftId === shiftId)).toHaveLength(2);

        const recon = await ctx.fetch("/operator/reconciliation/data");
        expect(recon.status).toBe(200);
        const body = (await recon.json()) as { summaries: ShiftSummaryRow[]; venueTotals: { topupTotal: number; netCashIn: number } };
        expect(body.summaries.filter((s) => s.shiftId === shiftId)).toHaveLength(2);
        expect(body.venueTotals.topupTotal).toBe(1000);
      },
    },
    async run(ctx) {
      const { uid, k1, k2, shiftId } = await firstTopUp(ctx);

      const shiftKey = `shift:${shiftId}`;
      ctx.fault.kvCtrl.setStaleKey(shiftKey, null);
      ctx.fault.kvCtrl.addRule({ key: shiftKey, times: 1, mode: { type: "staleRead" } });
      expect((await ctx.topUp(uid, 500, k1, k2, 3)).status).toBe(200);
      ctx.fault.kvCtrl.clearRules();

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(1500);

      expect(await readShift(ctx, shiftId)).toMatchObject({ topupCount: 2, topupTotal: 1500 });
      expect((await readIndex(ctx)).filter((e) => e.shiftId === shiftId)).toHaveLength(1);

      const recon = await ctx.fetch("/operator/reconciliation/data");
      const body = (await recon.json()) as { venueTotals: { topupTotal: number } };
      expect(body.venueTotals.topupTotal).toBe(1500);
    },
  });
});

async function firstTopUp(ctx: ScenarioContext): Promise<{ uid: string; k1: string; k2: string; shiftId: string }> {
  await ctx.operatorLogin();
  const uid = ctx.makeUid();
  const { k1, k2, status } = await ctx.provisionCard(uid);
  expect(status).toBe(200);
  expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
  expect((await ctx.topUp(uid, 1000, k1, k2, 2)).status).toBe(200);

  const shifts = await ctx.fault.realEnv.UID_CONFIG.list({ prefix: "shift:" });
  expect(shifts.keys).toHaveLength(1);
  const shiftId = shifts.keys[0]!.name.slice("shift:".length);
  expect(await readShift(ctx, shiftId)).toMatchObject({ topupCount: 1, topupTotal: 1000 });
  return { uid, k1, k2, shiftId };
}
