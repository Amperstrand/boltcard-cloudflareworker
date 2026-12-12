import { describe, expect } from "vitest";
import { runFaultScenario, type ScenarioContext } from "./scenarioRunner.js";

// FINDING-4 — docs/engineering-campaign/evidence/C/FAULT-FINDING-4.md
//
// FIXED in 3706639 (ledger F7, unit C2b). The shift summary used to be a
// read-modify-write on Cloudflare KV: a stale read of `shift:<id>` made the
// second top-up overwrite the first (topupTotal 500 instead of 1500) and added
// a second `shifts:index` entry, so reconciliation double-listed the shift.
//
// Every audited operation now appends its own record under
// `shift_op:<shiftId>:<timestamp>-<uuid>` and the totals are derived on read.
// Nothing reads a summary in order to write one, so a stale read cannot lose
// an increment.
//
// The scenario keeps the original fault (a stale read of the old summary key
// when the second top-up runs) and asserts the fixed behaviour. The Durable
// Object ledger was never affected; only the KV-derived totals were wrong.

const DOC = "docs/engineering-campaign/evidence/C/FAULT-FINDING-4.md";

interface ShiftSummaryRow {
  shiftId: string;
  topupCount: number;
  topupTotal: number;
}

function shiftOpPrefix(shiftId: string): string {
  return `shift_op:${encodeURIComponent(shiftId)}:`;
}

async function firstTopUp(ctx: ScenarioContext): Promise<{ uid: string; k1: string; k2: string; shiftId: string }> {
  await ctx.operatorLogin();
  const uid = ctx.makeUid();
  const { k1, k2, status } = await ctx.provisionCard(uid);
  expect(status).toBe(200);
  expect((await ctx.activateCardByTap(uid, k1, k2, 1)).status).toBe(200);
  expect((await ctx.topUp(uid, 1000, k1, k2, 2)).status).toBe(200);

  const ops = await ctx.fault.realEnv.UID_CONFIG.list({ prefix: "shift_op:" });
  expect(ops.keys).toHaveLength(1);
  const record = JSON.parse((await ctx.fault.realEnv.UID_CONFIG.get(ops.keys[0]!.name)) as string) as { shiftId: string };
  return { uid, k1, k2, shiftId: record.shiftId };
}

describe("fault-4: a stale KV read no longer loses shift accounting", () => {
  runFaultScenario({
    id: "fault-4",
    title: "second top-up meets a stale read of the old summary key and is still counted",
    seed: 4401,
    expectedDurableOutcome:
      "Two top-ups (+1000, +500) in one shift: DO balance 1500 and ledger whole (invariant), two appended shift records, " +
      "exactly one summary row with topupCount 2 / topupTotal 1500, reconciliation venueTotals.topupTotal 1500.",
    async run(ctx) {
      const { uid, k1, k2, shiftId } = await firstTopUp(ctx);

      const shiftKey = `shift:${shiftId}`;
      ctx.fault.kvCtrl.setStaleKey(shiftKey, null);
      ctx.fault.kvCtrl.addRule({ key: shiftKey, times: 1, mode: { type: "staleRead" } });
      expect((await ctx.topUp(uid, 500, k1, k2, 3)).status).toBe(200);
      ctx.fault.kvCtrl.clearRules();

      const snap = await ctx.assertLedgerWhole(uid);
      expect(snap.balance).toBe(1500);

      const ops = await ctx.fault.realEnv.UID_CONFIG.list({ prefix: shiftOpPrefix(shiftId) });
      expect(ops.keys).toHaveLength(2);

      const recon = await ctx.fetch("/operator/reconciliation/data");
      expect(recon.status).toBe(200);
      const body = (await recon.json()) as { summaries: ShiftSummaryRow[]; venueTotals: { topupTotal: number } };
      expect(body.summaries.filter((s) => s.shiftId === shiftId)).toMatchObject([{ topupCount: 2, topupTotal: 1500 }]);
      expect(body.venueTotals.topupTotal).toBe(1500);
    },
  });
});
