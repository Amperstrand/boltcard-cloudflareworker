// The shift summary counts an operation that carries an idempotency key once,
// however many times the operator's page sends it again (PAYMENT-INTENTS.md
// section 1). Before this the record was written on every answer, so a retry the
// ledger absorbed was counted again and the reconciliation dashboard exceeded
// the card ledgers by the absorbed retries.
//
// Run: npx vitest run --config vitest.integration.config.js tests/integration/shiftSummaryExactlyOnce.test.ts

import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:workers";
import type { Env } from "../../types/core.js";
import type { ShiftSummary } from "../../utils/shiftSummary.js";
import { apiFetch, operatorLogin, provisionCard, makeUid, virtualTap, resetAll } from "./helpers.js";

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

const TILL = "u1-till";
let counter = 100;
function nextCounter(): number {
  return counter++;
}

function post(path: string, body: Record<string, unknown>): Promise<Response> {
  return apiFetch(path, { method: "POST", contentType: "application/json", body: JSON.stringify(body) });
}

function keyedTap(uid: string, k1: string, k2: string, extra: Record<string, unknown>): Record<string, unknown> {
  const { pHex, cHex } = virtualTap(uid, nextCounter(), k1, k2);
  return { p: pHex, c: cHex, ...extra };
}

async function recon(): Promise<ReconResponse> {
  const resp = await apiFetch("/operator/reconciliation/data");
  expect(resp.status).toBe(200);
  return (await resp.json()) as ReconResponse;
}

async function shiftReport(shiftId: string): Promise<{ header: string | null; cards: Map<string, string> }> {
  const resp = await apiFetch(`/operator/shift/report?shift=${encodeURIComponent(shiftId)}`);
  expect(resp.status).toBe(200);
  const html = await resp.text();
  const cards = new Map<string, string>();
  for (const chunk of html.split('<div class="total-card"').slice(1)) {
    const label = chunk.match(/<div class="total-label"[^>]*>([^<]+)<\/div>/)?.[1]?.trim();
    const count = chunk.match(/(\d+)\s+transactions/)?.[1] ?? "";
    if (label) cards.set(label, count);
  }
  return { header: resp.headers.get("X-Shift-Report-Truncated"), cards };
}

async function auditEventsFor(uid: string): Promise<AuditExportEvent[]> {
  const resp = await apiFetch("/operator/audit/export?format=json&limit=1000");
  expect(resp.status).toBe(200);
  // The download is an object whose events are under `events` (issue #216).
  const events = ((await resp.json()) as { events: AuditExportEvent[] }).events;
  return events.filter((ev) => ev.uid === uid.toLowerCase());
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

describe("shift summary: an operation with an idempotency key is counted once", () => {
  beforeEach(() => {
    resetAll();
  });

  it("absorbed retries of a top-up and a charge do not raise the shift row, the venue totals or the shift report", async () => {
    await operatorLogin();
    const shiftIdsBefore = new Set((await recon()).summaries.map((s) => s.shiftId));

    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    expect(k1).toBeTruthy();
    const topupKey = `u1-topup-${crypto.randomUUID()}`;
    const chargeKey = `u1-charge-${crypto.randomUUID()}`;

    const first = await post("/operator/topup/apply", keyedTap(uid, k1, k2, { amount: 1000, idempotencyKey: topupKey }));
    expect(first.status).toBe(200);
    expect(await first.json()).not.toHaveProperty("idempotentReplay");

    // The operator's shift is the row this top-up created.
    const afterFirst = await recon();
    const own = afterFirst.summaries.find((s) => !shiftIdsBefore.has(s.shiftId) && s.topupTotal === 1000);
    expect(own).toBeDefined();
    const shiftId = own!.shiftId;

    for (let i = 0; i < 2; i++) {
      const retry = await post("/operator/topup/apply", keyedTap(uid, k1, k2, { amount: 1000, idempotencyKey: topupKey }));
      expect(retry.status).toBe(200);
      expect(await retry.json()).toMatchObject({ idempotentReplay: true, amount: 1000, balance: 1000 });
    }

    const charge = await post("/operator/pos/charge", keyedTap(uid, k1, k2, { amount: 300, terminalId: TILL, idempotencyKey: chargeKey }));
    expect(charge.status).toBe(200);
    for (let i = 0; i < 2; i++) {
      const retry = await post("/operator/pos/charge", keyedTap(uid, k1, k2, { amount: 300, terminalId: TILL, idempotencyKey: chargeKey }));
      expect(retry.status).toBe(200);
      expect(await retry.json()).toMatchObject({ idempotentReplay: true, amount: 300, balance: 700 });
    }

    const after = await recon();
    const row = after.summaries.find((s) => s.shiftId === shiftId)!;
    expect(row).toMatchObject({ topupCount: 1, topupTotal: 1000, chargeCount: 1, chargeTotal: 300 });

    expect(after.venueTotals.topupCount - afterFirst.venueTotals.topupCount).toBe(0);
    expect(after.venueTotals.topupTotal - afterFirst.venueTotals.topupTotal).toBe(0);
    expect(after.venueTotals.chargeCount - afterFirst.venueTotals.chargeCount).toBe(1);
    expect(after.venueTotals.chargeTotal - afterFirst.venueTotals.chargeTotal).toBe(300);

    const report = await shiftReport(shiftId);
    expect(report.header).toBe("false");
    expect(report.cards.get("Top-ups")).toBe("1");
    expect(report.cards.get("Charges")).toBe("1");

    // The audit trail keeps every answer, the absorbed retries marked as such.
    const events = await auditEventsFor(uid);
    const topups = events.filter((ev) => ev.action === "topup");
    expect(topups).toHaveLength(3);
    expect(topups.filter((ev) => ev.details?.idempotentReplay === true)).toHaveLength(2);
    const charges = events.filter((ev) => ev.action === "pos_charge");
    expect(charges).toHaveLength(3);
    expect(charges.filter((ev) => ev.details?.idempotentReplay === true)).toHaveLength(2);
  });

  it("a retry whose first attempt never reached the summary is recorded at the retry (exactly once)", async () => {
    await operatorLogin();
    const shiftIdsBefore = new Set((await recon()).summaries.map((s) => s.shiftId));
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    const topupKey = `u1-lost-${crypto.randomUUID()}`;

    expect((await post("/operator/topup/apply", keyedTap(uid, k1, k2, { amount: 700, idempotencyKey: topupKey }))).status).toBe(200);
    const shiftId = (await recon()).summaries.find((s) => !shiftIdsBefore.has(s.shiftId) && s.topupTotal === 700)!.shiftId;

    // The first attempt committed in the ledger but its handler died before the
    // summary was written: neither the record of that operation nor its mark is there.
    const kv = (env as unknown as Env).UID_CONFIG!;
    const opId = await sha256Hex(`${uid.toLowerCase()}:topup:${topupKey}`);
    const recordKey = `shift_op:${encodeURIComponent(shiftId)}:idem-${opId}`;
    const keys = (await kv.list({ prefix: `shift_op:${encodeURIComponent(shiftId)}:` })).keys.map((k) => k.name);
    expect(keys).toContain(recordKey);
    expect(await kv.get(`shift_owned:${opId}`)).toBe(shiftId);
    await kv.delete(recordKey);
    await kv.delete(`shift_owned:${opId}`);
    expect((await recon()).summaries.find((s) => s.shiftId === shiftId)).toBeUndefined();

    const retry = await post("/operator/topup/apply", keyedTap(uid, k1, k2, { amount: 700, idempotencyKey: topupKey }));
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ idempotentReplay: true, balance: 700 });

    expect((await recon()).summaries.find((s) => s.shiftId === shiftId)).toMatchObject({ topupCount: 1, topupTotal: 700 });
    const again = await post("/operator/topup/apply", keyedTap(uid, k1, k2, { amount: 700, idempotencyKey: topupKey }));
    expect(await again.json()).toMatchObject({ idempotentReplay: true });
    expect((await recon()).summaries.find((s) => s.shiftId === shiftId)).toMatchObject({ topupCount: 1, topupTotal: 700 });
  });

  it("a retry answered in another operator session (a new shift) does not count the operation again", async () => {
    await operatorLogin();
    const before = await recon();
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    const topupKey = `u1-cross-${crypto.randomUUID()}`;

    expect((await post("/operator/topup/apply", keyedTap(uid, k1, k2, { amount: 900, idempotencyKey: topupKey }))).status).toBe(200);
    const shiftIds = new Set((await recon()).summaries.map((s) => s.shiftId));

    // The operator logs in again (a new shift) and the page resubmits its key.
    await operatorLogin();
    const retry = await post("/operator/topup/apply", keyedTap(uid, k1, k2, { amount: 900, idempotencyKey: topupKey }));
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ idempotentReplay: true, balance: 900 });

    const after = await recon();
    expect(after.venueTotals.topupTotal - before.venueTotals.topupTotal).toBe(900);
    expect(after.venueTotals.topupCount - before.venueTotals.topupCount).toBe(1);
    // No second shift row appeared for it.
    const newRows = after.summaries.filter((s) => !shiftIds.has(s.shiftId));
    expect(newRows).toEqual([]);
  });

  it("a key reused with a different amount is refused (409) and moves no total", async () => {
    await operatorLogin();
    const before = await recon();
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    const topupKey = `u1-conflict-${crypto.randomUUID()}`;

    expect((await post("/operator/topup/apply", keyedTap(uid, k1, k2, { amount: 400, idempotencyKey: topupKey }))).status).toBe(200);
    const conflict = await post("/operator/topup/apply", keyedTap(uid, k1, k2, { amount: 500, idempotencyKey: topupKey }));

    expect(conflict.status).toBe(409);
    const after = await recon();
    expect(after.venueTotals.topupTotal - before.venueTotals.topupTotal).toBe(400);
    expect(after.venueTotals.topupCount - before.venueTotals.topupCount).toBe(1);
    const events = await auditEventsFor(uid);
    expect(events.filter((e) => e.action === "topup")).toHaveLength(1);
  });

  it("a request without a key keeps its behaviour: two identical top-ups are two operations", async () => {
    await operatorLogin();
    const shiftIdsBefore = new Set((await recon()).summaries.map((s) => s.shiftId));
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);

    expect((await post("/operator/topup/apply", keyedTap(uid, k1, k2, { amount: 400 }))).status).toBe(200);
    const shiftId = (await recon()).summaries.find((s) => !shiftIdsBefore.has(s.shiftId) && s.topupTotal === 400)!.shiftId;
    expect((await post("/operator/topup/apply", keyedTap(uid, k1, k2, { amount: 400 }))).status).toBe(200);

    expect((await recon()).summaries.find((s) => s.shiftId === shiftId)).toMatchObject({ topupCount: 2, topupTotal: 800 });
  });
});
