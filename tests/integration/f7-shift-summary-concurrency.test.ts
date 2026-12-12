import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:workers";
import type { Env } from "../../types/core.js";
import {
  operatorLogin,
  provisionCard,
  topUp,
  posCharge,
  refund,
  apiFetch,
  cardInfo,
  makeUid,
  virtualTap,
  resetAll,
} from "./helpers.js";
import {
  updateShiftSummary,
  getShiftSummary,
  listShiftSummaries,
  type ShiftSummary,
} from "../../utils/shiftSummary.js";

interface ReconResponse {
  summaries: ShiftSummary[];
  venueTotals: {
    topupCount: number;
    topupTotal: number;
    chargeCount: number;
    chargeTotal: number;
    refundCount: number;
    refundTotal: number;
    voidCount: number;
    voidTotal: number;
  };
}

describe("FINDING-7: conflict-free shift summaries under concurrency", () => {
  beforeEach(() => {
    resetAll();
  });

  it("counts every concurrent updateShiftSummary call without lost updates or duplicate shift listings", async () => {
    const workerEnv = env as unknown as Env;
    const shiftId = `f7-direct-${crypto.randomUUID()}`;

    await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => updateShiftSummary(workerEnv, shiftId, "topup", 100 + i)),
      ...Array.from({ length: 8 }, (_, i) => updateShiftSummary(workerEnv, shiftId, "pos_charge", 50 + i)),
      ...Array.from({ length: 4 }, (_, i) => updateShiftSummary(workerEnv, shiftId, "refund", 20 + i)),
      ...Array.from({ length: 3 }, (_, i) => updateShiftSummary(workerEnv, shiftId, "void", 10 + i)),
    ]);

    const summary = await getShiftSummary(workerEnv, shiftId);
    expect(summary).not.toBeNull();
    expect(summary!.shiftId).toBe(shiftId);
    expect(summary!.topupCount).toBe(10);
    expect(summary!.topupTotal).toBe(1045);
    expect(summary!.chargeCount).toBe(8);
    expect(summary!.chargeTotal).toBe(428);
    expect(summary!.refundCount).toBe(4);
    expect(summary!.refundTotal).toBe(86);
    expect(summary!.voidCount).toBe(3);
    expect(summary!.voidTotal).toBe(33);

    const all = await listShiftSummaries(workerEnv);
    const matching = all.filter((s) => s.shiftId === shiftId);
    expect(matching).toHaveLength(1);
    expect(matching[0]).toMatchObject({
      shiftId,
      topupCount: 10,
      topupTotal: 1045,
      chargeCount: 8,
      chargeTotal: 428,
      refundCount: 4,
      refundTotal: 86,
      voidCount: 3,
      voidTotal: 33,
    });
  });

  it("matches reconciliation totals exactly after N concurrent mixed HTTP operations across multiple cards", async () => {
    await operatorLogin();

    const uids = [makeUid(), makeUid(), makeUid()];
    const cards = await Promise.all(
      uids.map(async (uid) => {
        const res = await provisionCard(uid);
        expect(res.status).toBe(200);
        return { uid, k1: res.k1, k2: res.k2 };
      }),
    );

    // Seed balances + one POS charge on card[2] to void concurrently below
    for (const c of cards) {
      expect((await topUp(c.uid, 5000, c.k1, c.k2, 1)).status).toBe(200);
    }
    const seedCharge = await posCharge(cards[2]!.uid, 300, cards[2]!.k1, cards[2]!.k2, 2);
    expect(seedCharge.status).toBe(200);
    const seedChargeBody = (await seedCharge.json()) as { txnId?: number | null };
    const voidTargetId = seedChargeBody.txnId;
    expect(voidTargetId, "the charge answers its transaction id").toBe(2);

    const beforeResp = await apiFetch("/operator/reconciliation/data");
    expect(beforeResp.status).toBe(200);
    const before = (await beforeResp.json()) as ReconResponse;

    const voidTap = virtualTap(cards[2]!.uid, 20, cards[2]!.k1, cards[2]!.k2);
    const responses = await Promise.all([
      // 6 concurrent top-ups across cards 0 & 1 (total 630)
      ...[100, 105, 110].map((amt, i) => topUp(cards[0]!.uid, amt, cards[0]!.k1, cards[0]!.k2, 10 + i)),
      ...[100, 105, 110].map((amt, i) => topUp(cards[1]!.uid, amt, cards[1]!.k1, cards[1]!.k2, 10 + i)),
      // 6 concurrent POS charges across cards 0 & 1 (total 270)
      ...[40, 45, 50].map((amt, i) => posCharge(cards[0]!.uid, amt, cards[0]!.k1, cards[0]!.k2, 30 + i)),
      ...[40, 45, 50].map((amt, i) => posCharge(cards[1]!.uid, amt, cards[1]!.k1, cards[1]!.k2, 30 + i)),
      // 2 concurrent refunds on card 2 (total 150)
      refund(cards[2]!.uid, 70, cards[2]!.k1, cards[2]!.k2, 10),
      refund(cards[2]!.uid, 80, cards[2]!.k1, cards[2]!.k2, 11),
      // 1 concurrent void on card 2 (amount 300)
      apiFetch("/operator/void/apply", {
        method: "POST",
        body: JSON.stringify({ p: voidTap.pHex, c: voidTap.cHex, transactionId: voidTargetId }),
      }),
    ]);

    for (const r of responses) {
      expect(r.status).toBe(200);
    }

    const afterResp = await apiFetch("/operator/reconciliation/data");
    expect(afterResp.status).toBe(200);
    const after = (await afterResp.json()) as ReconResponse;

    const delta = {
      topupCount: after.venueTotals.topupCount - before.venueTotals.topupCount,
      topupTotal: after.venueTotals.topupTotal - before.venueTotals.topupTotal,
      chargeCount: after.venueTotals.chargeCount - before.venueTotals.chargeCount,
      chargeTotal: after.venueTotals.chargeTotal - before.venueTotals.chargeTotal,
      refundCount: after.venueTotals.refundCount - before.venueTotals.refundCount,
      refundTotal: after.venueTotals.refundTotal - before.venueTotals.refundTotal,
      voidCount: after.venueTotals.voidCount - before.venueTotals.voidCount,
      voidTotal: after.venueTotals.voidTotal - before.venueTotals.voidTotal,
    };

    expect(delta).toEqual({
      topupCount: 6,
      topupTotal: 630,
      chargeCount: 6,
      chargeTotal: 270,
      refundCount: 2,
      refundTotal: 150,
      voidCount: 1,
      voidTotal: 300,
    });

    // Each shift appears at most once in the reconciliation list
    const shiftIds = after.summaries.map((s) => s.shiftId);
    expect(new Set(shiftIds).size).toBe(shiftIds.length);

    // Per-card DO balances remain authoritative and exact
    const info0 = (await (await cardInfo(cards[0]!.uid, cards[0]!.k1, cards[0]!.k2, 50)).json()) as { balance: number };
    const info1 = (await (await cardInfo(cards[1]!.uid, cards[1]!.k1, cards[1]!.k2, 50)).json()) as { balance: number };
    expect(info0.balance).toBe(5000 + 315 - 135);
    expect(info1.balance).toBe(5000 + 315 - 135);
  });

  it("merges legacy shift:<id> summaries with post-upgrade append-only records and deduplicates legacy shifts:index", async () => {
    const workerEnv = env as unknown as Env;
    const kv = workerEnv.UID_CONFIG!;
    const shiftId = `f7-legacy-${crypto.randomUUID()}`;

    // Simulate pre-upgrade KV state: legacy shift:<id> plus duplicated shifts:index entries
    const legacy: ShiftSummary = {
      shiftId,
      startedAt: 1_700_000_000_000,
      lastActivity: 1_700_000_010_000,
      topupCount: 2,
      topupTotal: 1000,
      chargeCount: 1,
      chargeTotal: 250,
      refundCount: 0,
      refundTotal: 0,
      voidCount: 0,
      voidTotal: 0,
    };
    await kv.put(`shift:${shiftId}`, JSON.stringify(legacy));
    const existingRaw = await kv.get("shifts:index");
    const existing = existingRaw ? (JSON.parse(existingRaw) as Array<{ shiftId: string; startedAt: number }>) : [];
    existing.push({ shiftId, startedAt: legacy.startedAt }, { shiftId, startedAt: legacy.startedAt + 1 });
    await kv.put("shifts:index", JSON.stringify(existing));

    // Post-upgrade concurrent writes on the same shift
    await Promise.all([
      updateShiftSummary(workerEnv, shiftId, "topup", 500),
      updateShiftSummary(workerEnv, shiftId, "topup", 300),
      updateShiftSummary(workerEnv, shiftId, "pos_charge", 150),
    ]);

    const merged = await getShiftSummary(workerEnv, shiftId);
    expect(merged).not.toBeNull();
    expect(merged!.startedAt).toBe(legacy.startedAt);
    expect(merged!.topupCount).toBe(4);
    expect(merged!.topupTotal).toBe(1800);
    expect(merged!.chargeCount).toBe(2);
    expect(merged!.chargeTotal).toBe(400);

    const listed = (await listShiftSummaries(workerEnv)).filter((s) => s.shiftId === shiftId);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.topupCount).toBe(4);
    expect(listed[0]!.topupTotal).toBe(1800);
    expect(listed[0]!.chargeCount).toBe(2);
    expect(listed[0]!.chargeTotal).toBe(400);
  });
});
