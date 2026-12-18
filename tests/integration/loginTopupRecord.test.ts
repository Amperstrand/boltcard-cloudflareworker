// A top-up made from the login page (POST /login, action "top-up") reaches the card's balance, and
// it is in the audit log under the operator's shift: in the shift summary and the reconciliation
// figures, which are derived from that log, and with the page it came from (issue #218). Before
// this it reached neither. The real router, the real Durable Object and the real KV API.
//
// Run: npx vitest run --config vitest.integration.config.js tests/integration/loginTopupRecord.test.ts

import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:workers";
import worker from "../../index.js";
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

function loginTopUp(uid: string, amount: number, idempotencyKey?: string): Promise<Response> {
  return post("/login", { uid, action: "top-up", amount, ...(idempotencyKey ? { idempotencyKey } : {}) });
}

async function exportedTransactions(uid: string): Promise<Array<{ amount: number; balance_after: number; idempotency_key: string | null }>> {
  const resp = await apiFetch(`/operator/cards/${encodeURIComponent(uid)}/export`);
  expect(resp.status).toBe(200);
  return ((await resp.json()) as { transactions: Array<{ amount: number; balance_after: number; idempotency_key: string | null }> }).transactions;
}

async function recon(): Promise<ReconResponse> {
  const resp = await apiFetch("/operator/reconciliation/data");
  expect(resp.status).toBe(200);
  return (await resp.json()) as ReconResponse;
}

async function auditEventsFor(uid: string): Promise<AuditExportEvent[]> {
  const resp = await apiFetch("/operator/audit/export?format=json&limit=1000");
  expect(resp.status).toBe(200);
  // The download is an object whose events are under `events` (issue #216).
  const events = ((await resp.json()) as { events: AuditExportEvent[] }).events;
  // The export answers the newest first.
  return events.filter((ev) => ev.uid === uid.toLowerCase());
}

async function cardBalance(uid: string, k1: string, k2: string, counter: number): Promise<number> {
  const resp = await cardInfo(uid, k1, k2, counter);
  expect(resp.status).toBe(200);
  return ((await resp.json()) as CardInfoBody).balance;
}

/** Sets a card's payment method the way the Durable Object's own route does. */
async function setCardPaymentMethod(uid: string, config: Record<string, unknown>): Promise<void> {
  const stub = env.CARD_REPLAY.get(env.CARD_REPLAY.idFromName(uid.toLowerCase()));
  const set = await stub.fetch(new Request("https://card-replay.internal/set-config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  }));
  expect(set.status).toBe(200);
}

/** One request through the real router, with the top-up limit added to the tier's bindings. */
async function fetchWithLimit(path: string, limit: string, init: { method?: string; headers?: Record<string, string>; body?: string }): Promise<Response> {
  const request = new Request(`http://localhost${path}`, { ...init, redirect: "manual" });
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  return worker.fetch(request, { ...env, MAX_TOPUP_AMOUNT: limit }, ctx);
}

/** A top-up from the login page while the top-up limit is bound, under a session issued with that binding. */
async function loginTopUpUnderLimit(uid: string, amount: number, limit: string): Promise<Response> {
  const login = await fetchWithLimit("/operator/login", limit, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "pin=1234",
  });
  expect(login.status).toBe(302);
  const cookie = (login.headers as unknown as { getSetCookie: () => string[] }).getSetCookie().map((value) => value.split(";")[0]).join("; ");
  expect(cookie).toContain("op_session=");
  return fetchWithLimit("/login", limit, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ uid, action: "top-up", amount }),
  });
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
    const byBalance = [...events].sort((a, b) => Number(a.details?.balance) - Number(b.details?.balance));
    expect(byBalance.map((ev) => [ev.operator, ev.details])).toEqual([
      [expect.any(String), { amount: 300, balance: 300, via: "login_page" }],
      [expect.any(String), { amount: 700, balance: 1000 }],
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
    expect([...events].sort((a, b) => Number(a.details?.balance) - Number(b.details?.balance)).map((ev) => ev.details)).toEqual([
      { amount: 100, balance: 100, via: "login_page" },
      { amount: 100, balance: 200, via: "login_page" },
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

  it("refuses a Cashu card with the operator page's message, and nothing is credited, recorded or counted", async () => {
    await operatorLogin();
    const before = await recon();
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    expect(k1).toBeTruthy();
    expect((await cardTap(uid, k1, k2, 1)).status).toBe(200);
    await setCardPaymentMethod(uid, { payment_method: "cashu", cashu: { backend_url: "https://cashu.example.com/boltcard" } });
    const refusal = "This card uses Cashu settlement. Use the card tap withdraw flow instead of operator-initiated charges.";

    const refused = await loginTopUp(uid, 100);
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error?: string }).error).toBe(refusal);
    // The operator page refuses the same card in the same words.
    const { pHex, cHex } = virtualTap(uid, 2, k1, k2);
    const fromPage = await post("/operator/topup/apply", { p: pHex, c: cHex, amount: 100 });
    expect(fromPage.status).toBe(400);
    expect(((await fromPage.json()) as { error?: string }).error).toBe(refusal);

    const after = await recon();
    expect(after.venueTotals.topupCount).toBe(before.venueTotals.topupCount);
    expect(after.venueTotals.topupTotal).toBe(before.venueTotals.topupTotal);
    expect((await auditEventsFor(uid)).filter((ev) => ev.action === "topup")).toEqual([]);
  });

  it("applies the top-up limit, as the operator page does", async () => {
    const uid = makeUid();
    await operatorLogin();
    const { k1, k2 } = await provisionCard(uid);
    expect(k1).toBeTruthy();
    const before = await recon();

    const refused = await loginTopUpUnderLimit(uid, 1001, "1000");
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error?: string }).error).toBe("Amount exceeds maximum of 1000");
    expect(await cardBalance(uid, k1, k2, 1)).toBe(0);
    expect((await recon()).venueTotals).toEqual(before.venueTotals);
    expect((await auditEventsFor(uid)).filter((ev) => ev.action === "topup")).toEqual([]);

    const accepted = await loginTopUpUnderLimit(uid, 1000, "1000");
    expect(accepted.status).toBe(200);
    expect(await cardBalance(uid, k1, k2, 2)).toBe(1000);
  });

  it("sent again with the same idempotency key: credited once, answered with the original result, recorded and counted once (issue #238)", async () => {
    await operatorLogin();
    const before = await recon();
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    expect(k1).toBeTruthy();
    const key = `retry-${crypto.randomUUID()}`;

    const first = await loginTopUp(uid, 300, key);
    const again = await loginTopUp(uid, 300, key);

    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ success: true, balance: 300, message: "Credited 300 units" });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({
      success: true,
      balance: 300,
      message: "This top-up was already applied; showing its result",
      idempotentReplay: true,
    });
    expect(await cardBalance(uid, k1, k2, 1)).toBe(300);
    expect((await exportedTransactions(uid)).map((txn) => [txn.amount, txn.balance_after, txn.idempotency_key])).toEqual([[300, 300, key]]);

    const topups = (await auditEventsFor(uid)).filter((ev) => ev.action === "topup");
    expect(topups.map((ev) => ev.details?.idempotentReplay === true).sort()).toEqual([false, true]);
    const after = await recon();
    expect(after.venueTotals.topupCount - before.venueTotals.topupCount).toBe(1);
    expect(after.venueTotals.topupTotal - before.venueTotals.topupTotal).toBe(300);
  });

  it("the same key for another amount is refused with 409; a different key is another top-up (issue #238)", async () => {
    await operatorLogin();
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    expect(k1).toBeTruthy();

    expect((await loginTopUp(uid, 300, "key-a")).status).toBe(200);
    const conflict = await loginTopUp(uid, 400, "key-a");
    expect(conflict.status).toBe(409);
    expect(await cardBalance(uid, k1, k2, 1)).toBe(300);

    expect((await loginTopUp(uid, 50, "key-b")).status).toBe(200);
    expect(await cardBalance(uid, k1, k2, 2)).toBe(350);
    expect((await exportedTransactions(uid)).map((txn) => txn.idempotency_key)).toEqual(["key-a", "key-b"]);
  });

  it("two top-ups with the same amount under two keys are two operations: credited and counted twice (issue #238)", async () => {
    await operatorLogin();
    const before = await recon();
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    expect(k1).toBeTruthy();

    expect((await loginTopUp(uid, 300, "key-a")).status).toBe(200);
    expect((await loginTopUp(uid, 300, "key-b")).status).toBe(200);

    expect(await cardBalance(uid, k1, k2, 1)).toBe(600);
    const after = await recon();
    expect(after.venueTotals.topupCount - before.venueTotals.topupCount).toBe(2);
    expect(after.venueTotals.topupTotal - before.venueTotals.topupTotal).toBe(600);
  });
});
