// A top-up made from the login page (POST /login, action "top-up") reaches the card's balance, and
// it is in the audit log under the operator's shift: in the shift summary and the reconciliation
// figures, which are derived from that log, and with the page it came from (issue #218). Before
// this it reached neither. The real router, the real Durable Object and the real KV API.
//
// Run: npx vitest run --config vitest.integration.config.js tests/integration/loginTopupRecord.test.ts

import { describe, it, expect, beforeEach } from "vitest";
import type { ShiftSummary } from "../../utils/shiftSummary.js";
import { apiFetch, operatorLogin, provisionCard, makeUid, deriveKeys, virtualTap, resetAll, resetSession, cardInfo, cardTap } from "./helpers.js";

interface ReconResponse {
  summaries: ShiftSummary[];
  venueTotals: { topupCount: number; topupTotal: number; chargeCount: number; chargeTotal: number };
}

interface AuditExportEvent {
  action: string;
  uid: string | null;
  operator: string | null;
  details?: Record<string, unknown>;
}

interface CardInfoBody {
  state: string;
  balance: number;
}

function post(path: string, body: Record<string, unknown>): Promise<Response> {
  return apiFetch(path, { method: "POST", contentType: "application/json", body: JSON.stringify(body) });
}

function loginTopUp(uid: string, amount: number): Promise<Response> {
  return post("/login", { uid, action: "top-up", amount });
}

async function recon(): Promise<ReconResponse> {
  const resp = await apiFetch("/operator/reconciliation/data");
  expect(resp.status).toBe(200);
  return (await resp.json()) as ReconResponse;
}

async function auditEventsFor(uid: string): Promise<AuditExportEvent[]> {
  const resp = await apiFetch("/operator/audit/export?format=json&limit=1000");
  expect(resp.status).toBe(200);
  const events = (await resp.json()) as AuditExportEvent[];
  // The export answers the newest first.
  return events.filter((ev) => ev.uid === uid.toLowerCase());
}

async function cardBalance(uid: string, k1: string, k2: string, counter: number): Promise<number> {
  const resp = await cardInfo(uid, k1, k2, counter);
  expect(resp.status).toBe(200);
  return ((await resp.json()) as CardInfoBody).balance;
}

async function shiftReportTopups(shiftId: string): Promise<string | undefined> {
  const resp = await apiFetch(`/operator/shift/report?shift=${encodeURIComponent(shiftId)}`);
  expect(resp.status).toBe(200);
  const html = await resp.text();
  const chunk = html.split('<div class="total-card"').slice(1).find((part) => /<div class="total-label"[^>]*>Top-ups<\/div>/.test(part));
  return chunk?.match(/(\d+)\s+transactions/)?.[1];
}

describe("a top-up made from the login page is in the audit log and the shift totals (issue #218)", () => {
  beforeEach(() => {
    resetAll();
  });

  it("on a card that a tap discovered: one record under the operator's shift, one top-up counted, one on the shift report", async () => {
    await operatorLogin();
    const before = await recon();
    const knownShifts = new Set(before.summaries.map((s) => s.shiftId));

    const uid = makeUid();
    const { k1, k2 } = deriveKeys(uid);
    expect((await cardTap(uid, k1, k2, 1)).status).toBe(200);
    expect(await cardBalance(uid, k1, k2, 2)).toBe(0);

    const credited = await loginTopUp(uid, 500);
    expect(credited.status).toBe(200);
    expect(await credited.json()).toMatchObject({ success: true, balance: 500, message: "Credited 500 units" });
    expect(await cardBalance(uid, k1, k2, 3)).toBe(500);

    const events = await auditEventsFor(uid);
    expect(events.map((ev) => [ev.action, ev.operator, ev.details])).toEqual([
      ["topup", expect.any(String), { amount: 500, balance: 500, via: "login_page" }],
    ]);
    const shiftId = events[0]!.operator as string;
    expect(shiftId).toBeTruthy();

    const after = await recon();
    expect(after.venueTotals.topupCount - before.venueTotals.topupCount).toBe(1);
    expect(after.venueTotals.topupTotal - before.venueTotals.topupTotal).toBe(500);
    expect(after.summaries.find((s) => s.shiftId === shiftId)).toMatchObject({ topupCount: 1, topupTotal: 500 });
    // No second shift row appeared for it.
    expect(after.summaries.filter((s) => !knownShifts.has(s.shiftId)).map((s) => s.shiftId)).toEqual([shiftId]);
    expect(await shiftReportTopups(shiftId)).toBe("1");
  });

  it("counts beside a top-up from the operator page in the same shift, and the two records can be told apart", async () => {
    await operatorLogin();
    const before = await recon();
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    expect(k1).toBeTruthy();

    expect((await loginTopUp(uid, 300)).status).toBe(200);
    const { pHex, cHex } = virtualTap(uid, 1, k1, k2);
    const fromPage = await post("/operator/topup/apply", { p: pHex, c: cHex, amount: 700, idempotencyKey: `page-${crypto.randomUUID()}` });
    expect(fromPage.status).toBe(200);
    expect(await fromPage.json()).toMatchObject({ amount: 700, balance: 1000 });

    const events = await auditEventsFor(uid);
    expect(events.filter((ev) => ev.action === "topup").map((ev) => [ev.operator, ev.details])).toEqual([
      [expect.any(String), { amount: 700, balance: 1000 }],
      [expect.any(String), { amount: 300, balance: 300, via: "login_page" }],
    ]);
    // One operator, one shift: both records name it.
    expect(new Set(events.map((ev) => ev.operator)).size).toBe(1);

    const after = await recon();
    expect(after.venueTotals.topupCount - before.venueTotals.topupCount).toBe(2);
    expect(after.venueTotals.topupTotal - before.venueTotals.topupTotal).toBe(1000);
    const shiftId = events[0]!.operator as string;
    expect(after.summaries.find((s) => s.shiftId === shiftId)).toMatchObject({ topupCount: 2, topupTotal: 1000 });
  });

  it("two top-ups from the login page are two operations", async () => {
    await operatorLogin();
    const before = await recon();
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    expect(k1).toBeTruthy();

    expect((await loginTopUp(uid, 100)).status).toBe(200);
    expect(await (await loginTopUp(uid, 100)).json()).toMatchObject({ success: true, balance: 200 });

    const after = await recon();
    expect(after.venueTotals.topupCount - before.venueTotals.topupCount).toBe(2);
    expect(after.venueTotals.topupTotal - before.venueTotals.topupTotal).toBe(200);
    const events = await auditEventsFor(uid);
    expect(events.map((ev) => ev.details)).toEqual([
      { amount: 100, balance: 200, via: "login_page" },
      { amount: 100, balance: 100, via: "login_page" },
    ]);
  });

  it("a refused top-up moves no total and leaves no record", async () => {
    await operatorLogin();
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    expect(k1).toBeTruthy();
    expect((await cardTap(uid, k1, k2, 1)).status).toBe(200);
    expect((await post("/login", { uid, action: "terminate" })).status).toBe(200);
    const before = await recon();

    const refused = await loginTopUp(uid, 100);
    expect(refused.status).toBe(403);
    expect((await loginTopUp(uid, 0)).status).toBe(400);

    const after = await recon();
    expect(after.venueTotals.topupCount).toBe(before.venueTotals.topupCount);
    expect(after.venueTotals.topupTotal).toBe(before.venueTotals.topupTotal);
    expect((await auditEventsFor(uid)).filter((ev) => ev.action === "topup")).toEqual([]);
  });

  it("without an operator session it is refused with 401, credits nothing and records nothing", async () => {
    await operatorLogin();
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    expect(k1).toBeTruthy();
    const before = await recon();

    resetSession();
    const refused = await loginTopUp(uid, 100);
    expect(refused.status).toBe(401);
    await operatorLogin();

    expect(await cardBalance(uid, k1, k2, 1)).toBe(0);
    const after = await recon();
    expect(after.venueTotals.topupCount).toBe(before.venueTotals.topupCount);
    expect((await auditEventsFor(uid)).filter((ev) => ev.action === "topup")).toEqual([]);
  });
});
