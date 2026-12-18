import { env } from "cloudflare:workers";
import {
  apiFetch,
  operatorLogin,
  provisionCard,
  topUp,
  posCharge,
  refund,
  cardTap,
  nextCounter,
  virtualTap,
  resetAll,
  resetSession,
} from "./helpers.js";
import { handleAuditExport, type AuditExportJson } from "../../handlers/reportsHandler.js";
import { TEST_OPERATOR_AUTH } from "../testHelpers.js";
import { NOW } from "../orderedKv.js";
import type { Env } from "../../types/core.js";

interface AuditExportEvent {
  id: string;
  timestamp: number;
  action: string;
  uid: string | null;
  operator: string | null;
  details?: Record<string, unknown>;
}

/** The JSON download: its events, and what it says of itself (issue #216). */
type AuditDownload = Omit<AuditExportJson, "events"> & { events: AuditExportEvent[] };

// The largest page the KV list call accepts (measured: 1000 is served, 1001 is refused).
const KV_PAGE_MAX = 1000;

// DECISIONS D-007 lane E UIDs (`04B5..`), unique per call. The Worker normalizes a UID to
// lower case, so assertions compare against `uid.toLowerCase()`.
let laneSeq = 0;
const LANE_NONCE = crypto.randomUUID().replace(/-/g, "").slice(0, 2);
function laneUid(): string {
  laneSeq = (laneSeq + 1) % 256;
  const time = Date.now().toString(16).slice(-6).padStart(6, "0");
  return `04B5${LANE_NONCE}${time}${laneSeq.toString(16).padStart(2, "0")}`;
}

/** Provision and exercise a fresh card; returns its normalized (lower-case) UID. */
async function exercisedCard(): Promise<string> {
  const uid = laneUid();
  const { k1, k2 } = await provisionCard(uid);
  expect(k1).toBeTruthy();
  expect((await cardTap(uid, k1, k2, nextCounter())).status).toBe(200);
  expect((await topUp(uid, 8000, k1, k2, nextCounter())).status).toBe(200);
  expect((await posCharge(uid, 2500, k1, k2, nextCounter())).status).toBe(200);
  expect((await refund(uid, 1000, k1, k2, nextCounter())).status).toBe(200);
  return uid.toLowerCase();
}

describe("Audit trail export and shift report", () => {
  beforeAll(async () => {
    resetAll();
    await operatorLogin();
  });

  describe("GET /operator/audit/export", () => {
    it("redirects unauthenticated requests to /operator/login", async () => {
      resetSession();
      const resp = await apiFetch("/operator/audit/export?format=json&limit=100");
      expect(resp.status).toBe(302);
      expect(resp.headers.get("Location")).toContain("/operator/login");
      await operatorLogin();
    });

    it("exports a card's recorded financial actions as JSON without a limit", async () => {
      const uid = await exercisedCard();

      const exportResp = await apiFetch("/operator/audit/export?format=json");
      expect(exportResp.status).toBe(200);
      expect(exportResp.headers.get("Content-Type")).toContain("application/json");
      expect(exportResp.headers.get("Content-Disposition")).toMatch(/attachment; filename="audit-export-\d+\.json"/);
      expect(exportResp.headers.get("Cache-Control")).toContain("no-store");
      expect(exportResp.headers.get("X-Audit-Export-Truncated")).toBe("false");
      // Every listed event was read (issue #204).
      expect(exportResp.headers.get("X-Audit-Export-Unread")).toBe("0");

      const body = (await exportResp.json()) as AuditDownload;
      // The download says of itself that it is whole (issue #216).
      expect(body.truncated).toBe(false);
      expect(body.reason).toBeNull();
      expect(body.pages).toBe(Number(exportResp.headers.get("X-Audit-Export-Pages")));
      const forCard = body.events.filter((ev) => ev.uid === uid);
      const actions = forCard.map((ev) => ev.action);
      expect(actions).toContain("topup");
      expect(actions).toContain("pos_charge");
      expect(actions).toContain("refund");

      const topupEv = forCard.find((ev) => ev.action === "topup");
      expect(topupEv?.details?.amount).toBe(8000);
      const chargeEv = forCard.find((ev) => ev.action === "pos_charge");
      expect(chargeEv?.details?.amount).toBe(2500);
      const refundEv = forCard.find((ev) => ev.action === "refund");
      expect(refundEv?.details?.amount).toBe(1000);
    });

    it("exports a card's recorded financial actions as CSV with the expected columns", async () => {
      const uid = await exercisedCard();

      const exportResp = await apiFetch("/operator/audit/export?format=csv");
      expect(exportResp.status).toBe(200);
      expect(exportResp.headers.get("Content-Type")).toContain("text/csv");
      expect(exportResp.headers.get("Content-Disposition")).toMatch(/attachment; filename="audit-export-\d+\.csv"/);
      expect(exportResp.headers.get("X-Audit-Export-Truncated")).toBe("false");
      // Every listed event was read (issue #204).
      expect(exportResp.headers.get("X-Audit-Export-Unread")).toBe("0");

      const csv = await exportResp.text();
      const lines = csv.split("\n");
      expect(lines[0]).toBe("timestamp,iso_time,action,uid,operator_shift,amount,details");
      // A whole download carries no notice line (issue #216).
      expect(lines.some((line) => line.startsWith("#"))).toBe(false);

      const cardRows = lines.slice(1).filter((line) => line.includes(`,${uid},`));
      expect(cardRows.length).toBeGreaterThanOrEqual(3);
      const head = (row: string): string[] => {
        const m = row.match(/^([^,]*),([^,]*),([^,]*),([^,]*),([^,]*),([^,]*),/);
        return m ? m.slice(1) : [];
      };
      const byAction = new Map<string, string[]>(
        cardRows.map((row): [string, string[]] => [head(row)[2] ?? "", head(row).slice(2)]),
      );
      expect(byAction.get("topup")).toEqual(["topup", uid, expect.any(String), "8000"]);
      expect(byAction.get("pos_charge")).toEqual(["pos_charge", uid, expect.any(String), "2500"]);
      expect(byAction.get("refund")).toEqual(["refund", uid, expect.any(String), "1000"]);
    });

    it("exports all audit events across multiple KV pages newest first without a limit, even when insertion order differs from key order", async () => {
      const probeCount = KV_PAGE_MAX + 25;
      const { keys: seeded, tag } = await seedMultiPageOutOfOrderProbeEvents(probeCount);
      try {
        const resp = await apiFetch("/operator/audit/export?format=json");
        expect(resp.status).toBe(200);
        expect(resp.headers.get("X-Audit-Export-Truncated")).toBe("false");
        expect(Number(resp.headers.get("X-Audit-Export-Pages"))).toBeGreaterThanOrEqual(2);

        const body = (await resp.json()) as AuditDownload;
        expect(body.pages).toBe(Number(resp.headers.get("X-Audit-Export-Pages")));
        const events = body.events;
        expect(events.length).toBeGreaterThanOrEqual(probeCount);
        for (let i = 1; i < events.length; i++) {
          expect(events[i - 1]!.timestamp).toBeGreaterThanOrEqual(events[i]!.timestamp);
        }

        const probeEvents = events.filter((ev) => ev.details?.probe === tag);
        expect(probeEvents).toHaveLength(probeCount);
        const seqs = probeEvents.map((ev) => ev.details!.seq as number);
        expect(seqs[0]).toBe(probeCount - 1);
        expect(seqs[seqs.length - 1]).toBe(0);
        expect(new Set(seqs).size).toBe(probeCount);

        // A limit hands over the first events of the whole download, and one above the page size is honoured.
        const ids = events.map((ev) => ev.id);
        const top5Resp = await apiFetch("/operator/audit/export?format=json&limit=5");
        expect(top5Resp.status).toBe(200);
        const top5 = ((await top5Resp.json()) as AuditDownload).events;
        expect(top5).toHaveLength(5);
        expect(top5.map((ev) => ev.id)).toEqual(ids.slice(0, 5));

        const abovePageMaxResp = await apiFetch(`/operator/audit/export?format=json&limit=${KV_PAGE_MAX + 1}`);
        expect(abovePageMaxResp.status).toBe(200);
        const abovePageMax = ((await abovePageMaxResp.json()) as AuditDownload).events;
        expect(abovePageMax).toHaveLength(KV_PAGE_MAX + 1);
        expect(abovePageMax.map((ev) => ev.id)).toEqual(ids.slice(0, KV_PAGE_MAX + 1));
      } finally {
        await deleteKeys(seeded);
      }
    }, 60_000);

    it("a download that is cut says so in the file, on the store the route reads (issue #216)", async () => {
      const { keys: seeded, tag } = await seedRecentProbeEvents(150);
      try {
        const handlerEnv = { ...env, __TEST_OPERATOR_SESSION: TEST_OPERATOR_AUTH.__TEST_OPERATOR_SESSION } as Env;
        // A fixed clock, so that the ranges the read walks are known: an event recorded after it is not in the download.
        const bounds = { pageSize: 40, maxPages: 6, now: () => NOW };

        const jsonResp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=json"), handlerEnv, bounds);
        expect(jsonResp.status).toBe(200);
        const body = (await jsonResp.json()) as AuditDownload;
        expect(body).toMatchObject({ truncated: true, reason: "page_limit", pages: 6 });
        // Three listings find the clock's range of ten seconds, which holds nothing; three read the three ranges
        // of sixteen and two thirds minutes before it. The hundred probes older than those are not in the download.
        const seqs = body.events.filter((event) => event.details?.probe === tag).map((event) => event.details!.seq as number);
        expect(seqs).toEqual(Array.from({ length: 50 }, (_, i) => 149 - i));
        expect(body.events).toHaveLength(50);

        const csvResp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=csv"), handlerEnv, bounds);
        expect(csvResp.status).toBe(200);
        const lines = (await csvResp.text()).split("\n");
        expect(lines).toHaveLength(body.events.length + 2);
        expect(lines.at(-1)).toBe("# truncated: page_limit after 6 pages; the oldest events are not in this file");
      } finally {
        await deleteKeys(seeded);
      }
    });

    it("rejects invalid limit parameters on audit export with 400", async () => {
      for (const bad of ["0", "-5", "abc", "1.5"]) {
        const resp = await apiFetch(`/operator/audit/export?format=json&limit=${encodeURIComponent(bad)}`);
        expect(resp.status).toBe(400);
        const body = (await resp.json()) as { reason?: string };
        expect(body.reason).toBeTruthy();
      }
    });
  });

  describe("GET /operator/shift/report", () => {
    it("redirects unauthenticated requests to /operator/login", async () => {
      resetSession();
      const resp = await apiFetch("/operator/shift/report");
      expect(resp.status).toBe(302);
      expect(resp.headers.get("Location")).toContain("/operator/login");
      await operatorLogin();
    });

    it("renders HTML shift report with venue totals matching reconciliation data", async () => {
      const uid = laneUid();
      const { k1, k2 } = await provisionCard(uid);
      expect((await cardTap(uid, k1, k2, nextCounter())).status).toBe(200);
      expect((await topUp(uid, 6000, k1, k2, nextCounter())).status).toBe(200);
      expect((await posCharge(uid, 1500, k1, k2, nextCounter())).status).toBe(200);

      const reconResp = await apiFetch("/operator/reconciliation/data");
      expect(reconResp.status).toBe(200);
      const recon = (await reconResp.json()) as {
        summaries: Array<{
          shiftId: string;
          topupCount: number;
          topupTotal: number;
          chargeCount: number;
          chargeTotal: number;
          refundCount: number;
          refundTotal: number;
          voidCount: number;
          voidTotal: number;
        }>;
        venueTotals: {
          topupCount: number;
          topupTotal: number;
          chargeCount: number;
          chargeTotal: number;
          refundCount: number;
          refundTotal: number;
          voidCount: number;
          voidTotal: number;
          outstandingBalance: number;
          netCashIn: number;
        };
      };
      expect(recon.summaries.length).toBeGreaterThanOrEqual(1);

      const reportResp = await apiFetch("/operator/shift/report");
      expect(reportResp.status).toBe(200);
      expect(reportResp.headers.get("Content-Type")).toContain("text/html");
      expect(reportResp.headers.get("Cache-Control")).toContain("no-store");

      const html = await reportResp.text();
      expect(html).toContain("<h1>Shift Report</h1>");

      const cards = parseTotalCards(html);
      expect(cards.get("Top-ups")).toEqual({
        value: recon.venueTotals.topupTotal.toLocaleString(),
        count: String(recon.venueTotals.topupCount),
      });
      expect(cards.get("Charges")).toEqual({
        value: recon.venueTotals.chargeTotal.toLocaleString(),
        count: String(recon.venueTotals.chargeCount),
      });
      expect(cards.get("Refunds")).toEqual({
        value: recon.venueTotals.refundTotal.toLocaleString(),
        count: String(recon.venueTotals.refundCount),
      });
      expect(cards.get("Voids")).toEqual({
        value: recon.venueTotals.voidTotal.toLocaleString(),
        count: String(recon.venueTotals.voidCount),
      });
      expect(cards.get("Outstanding Balance")).toEqual({
        value: recon.venueTotals.outstandingBalance.toLocaleString(),
        count: null,
      });
      expect(cards.get("Net Cash In")).toEqual({
        value: recon.venueTotals.netCashIn.toLocaleString(),
        count: null,
      });

      const tbody = extractTableBody(html);
      expect(countTableRows(tbody)).toBe(recon.summaries.length);
      for (const s of recon.summaries) {
        expect(tbody).toContain(s.shiftId.slice(0, 8));
      }
    });

    it("filters the shift report to a requested ?shift= id and returns 404 with a reason for an unknown shift", async () => {
      const reconBefore = (await (await apiFetch("/operator/reconciliation/data")).json()) as {
        summaries: Array<{
          shiftId: string;
          topupCount: number;
          topupTotal: number;
          chargeCount: number;
          chargeTotal: number;
          refundCount: number;
          refundTotal: number;
          voidCount: number;
          voidTotal: number;
        }>;
      };
      const existingShiftIds = new Set(reconBefore.summaries.map((s) => s.shiftId));
      expect(reconBefore.summaries.length).toBeGreaterThanOrEqual(1);
      const shiftA = reconBefore.summaries[0]!;

      await operatorLogin();
      const uidB = laneUid();
      const { k1, k2 } = await provisionCard(uidB);
      expect((await cardTap(uidB, k1, k2, nextCounter())).status).toBe(200);
      expect((await topUp(uidB, 11000, k1, k2, nextCounter())).status).toBe(200);
      expect((await posCharge(uidB, 3300, k1, k2, nextCounter())).status).toBe(200);
      expect((await refund(uidB, 700, k1, k2, nextCounter())).status).toBe(200);

      const reconAfter = (await (await apiFetch("/operator/reconciliation/data")).json()) as {
        summaries: Array<{
          shiftId: string;
          topupCount: number;
          topupTotal: number;
          chargeCount: number;
          chargeTotal: number;
          refundCount: number;
          refundTotal: number;
          voidCount: number;
          voidTotal: number;
        }>;
      };
      const shiftB = reconAfter.summaries.find((s) => !existingShiftIds.has(s.shiftId));
      expect(shiftB).toBeDefined();
      expect(shiftB!.shiftId).not.toBe(shiftA.shiftId);

      const unknownResp = await apiFetch("/operator/shift/report?shift=e2-no-such-shift");
      expect(unknownResp.status).toBe(404);
      const unknownBody = (await unknownResp.json()) as { status?: string; reason?: string };
      expect(unknownBody.status).toBe("ERROR");
      expect(unknownBody.reason).toBeTruthy();

      const emptyShiftResp = await apiFetch("/operator/shift/report?shift=");
      expect(emptyShiftResp.status).toBe(404);
      const emptyShiftBody = (await emptyShiftResp.json()) as { status?: string; reason?: string };
      expect(emptyShiftBody.reason).toBeTruthy();

      const shiftBResp = await apiFetch(`/operator/shift/report?shift=${encodeURIComponent(shiftB!.shiftId)}`);
      expect(shiftBResp.status).toBe(200);
      const shiftBHtml = await shiftBResp.text();
      const shiftBTbody = extractTableBody(shiftBHtml);
      expect(countTableRows(shiftBTbody)).toBe(1);
      expect(shiftBTbody).toContain(shiftB!.shiftId.slice(0, 8));
      expect(shiftBTbody).not.toContain(shiftA.shiftId.slice(0, 8));

      const shiftBCards = parseTotalCards(shiftBHtml);
      expect(shiftBCards.get("Top-ups")).toEqual({ value: (11000).toLocaleString(), count: "1" });
      expect(shiftBCards.get("Charges")).toEqual({ value: (3300).toLocaleString(), count: "1" });
      expect(shiftBCards.get("Refunds")).toEqual({ value: (700).toLocaleString(), count: "1" });
      expect(shiftBCards.get("Voids")).toEqual({ value: "0", count: "0" });
      expect(shiftBCards.get("Outstanding Balance")).toEqual({ value: (7000).toLocaleString(), count: null });
      expect(shiftBCards.get("Net Cash In")).toEqual({ value: (10300).toLocaleString(), count: null });

      const shiftAResp = await apiFetch(`/operator/shift/report?shift=${encodeURIComponent(shiftA.shiftId)}`);
      expect(shiftAResp.status).toBe(200);
      const shiftAHtml = await shiftAResp.text();
      const shiftATbody = extractTableBody(shiftAHtml);
      expect(countTableRows(shiftATbody)).toBe(1);
      expect(shiftATbody).toContain(shiftA.shiftId.slice(0, 8));
      expect(shiftATbody).not.toContain(shiftB!.shiftId.slice(0, 8));

      const shiftACards = parseTotalCards(shiftAHtml);
      expect(shiftACards.get("Top-ups")).toEqual({
        value: shiftA.topupTotal.toLocaleString(),
        count: String(shiftA.topupCount),
      });
      expect(shiftACards.get("Charges")).toEqual({
        value: shiftA.chargeTotal.toLocaleString(),
        count: String(shiftA.chargeCount),
      });
    });

    it("serves the print button without inline handlers using a content-hashed static script permitted by script-src 'self'", async () => {
      const resp = await apiFetch("/operator/shift/report");
      expect(resp.status).toBe(200);
      const csp = resp.headers.get("Content-Security-Policy") || "";
      const scriptSrc = csp
        .split(";")
        .map((d) => d.trim())
        .find((d) => d.startsWith("script-src"));
      const html = await resp.text();

      expect(scriptSrc).toBe("script-src 'self'");
      expect(html).not.toMatch(/\bonclick\s*=/i);
      expect(html).not.toMatch(/<script(?![^>]*\bsrc\s*=)[^>]*>/i);
      expect(html).toContain('id="print-report-btn"');

      const scriptMatch = html.match(/src="(\/static\/js\/shift-report\.js\?v=[^"]+)"/);
      expect(scriptMatch).toBeTruthy();
      const jsResp = await apiFetch(scriptMatch![1]!);
      expect(jsResp.status).toBe(200);
      expect(await jsResp.text()).toContain("window.print");
    });
  });
});

/** Write probe entries in an order that is not their keys' order, a hundred at a time; answers their keys. */
async function putProbeEvents(items: Array<{ key: string; entry: AuditExportEvent }>): Promise<string[]> {
  const insertionOrder = [...items.filter((_, idx) => idx % 2 === 1).reverse(), ...items.filter((_, idx) => idx % 2 === 0)];
  const keys: string[] = [];
  for (let i = 0; i < insertionOrder.length; i += 100) {
    const batch = insertionOrder.slice(i, i + 100);
    await Promise.all(batch.map(({ key, entry }) => env.UID_CONFIG.put(key, JSON.stringify(entry), { expirationTtl: 120 })));
    for (const { key } of batch) keys.push(key);
  }
  return keys;
}

/**
 * `count` probe events three days ago, within a second of one another, each in a key of its own whose place in the
 * store's order is neither its event's nor the insertion's. An event recorded after the export's own clock is not
 * in the download, so the keys are dated before now.
 */
async function seedMultiPageOutOfOrderProbeEvents(count: number): Promise<{ keys: string[]; tag: string }> {
  const tag = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const base = Date.now() - 3 * 24 * 60 * 60 * 1000;
  // 7919 shares no factor with a count near a thousand, so the keys are spread over their second in an order of their own.
  const items = Array.from({ length: count }, (_, seq) => {
    const timestamp = base + seq;
    const entry: AuditExportEvent = {
      id: `${timestamp}-${tag}-${seq}`,
      timestamp,
      action: "e2_probe",
      uid: null,
      operator: null,
      details: { probe: tag, seq },
    };
    return { key: `audit_log:${base + ((seq * 7919) % count)}-${tag}-${seq.toString(16).padStart(4, "0")}`, entry };
  });
  return { keys: await putProbeEvents(items), tag };
}

/** `count` probe events, one a minute over the `count` minutes before the export clock; the newest has the highest `seq`. */
async function seedRecentProbeEvents(count: number): Promise<{ keys: string[]; tag: string }> {
  const tag = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const base = NOW - count * 60_000;
  const items = Array.from({ length: count }, (_, seq) => {
    const timestamp = base + seq * 60_000;
    const entry: AuditExportEvent = {
      id: `${timestamp}-${tag}-${seq}`,
      timestamp,
      action: "e2_probe",
      uid: null,
      operator: null,
      details: { probe: tag, seq },
    };
    return { key: `audit_log:${timestamp}-${tag}-${seq.toString(16).padStart(4, "0")}`, entry };
  });
  return { keys: await putProbeEvents(items), tag };
}

async function deleteKeys(keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 100) {
    await Promise.all(keys.slice(i, i + 100).map((k) => env.UID_CONFIG.delete(k)));
  }
}

function parseTotalCards(html: string): Map<string, { value: string; count: string | null }> {
  const noTable = html.replace(/<table\b[\s\S]*?<\/table>/gi, "");
  const cards = new Map<string, { value: string; count: string | null }>();
  for (const chunk of noTable.split('<div class="total-card"').slice(1)) {
    const label = chunk.match(/<div class="total-label"[^>]*>([^<]+)<\/div>/)?.[1]?.trim();
    const value = chunk.match(/<div class="total-value[^"]*"[^>]*>([^<]+)<\/div>/)?.[1]?.trim();
    const count = chunk.match(/(\d+)\s+transactions/)?.[1] ?? null;
    if (label && value !== undefined) {
      cards.set(label, { value, count });
    }
  }
  return cards;
}

function extractTableBody(html: string): string {
  return html.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i)?.[1] ?? "";
}

function countTableRows(tbody: string): number {
  return (tbody.match(/<tr\b/gi) || []).length;
}
