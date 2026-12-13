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

interface AuditExportEvent {
  id: string;
  timestamp: number;
  action: string;
  uid: string | null;
  operator: string | null;
  details?: Record<string, unknown>;
}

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

      const events = (await exportResp.json()) as AuditExportEvent[];
      const forCard = events.filter((ev) => ev.uid === uid);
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

      const csv = await exportResp.text();
      const lines = csv.split("\n");
      expect(lines[0]).toBe("timestamp,iso_time,action,uid,operator_shift,amount,details");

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

        const events = (await resp.json()) as AuditExportEvent[];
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

        const top5Resp = await apiFetch("/operator/audit/export?format=json&limit=5");
        expect(top5Resp.status).toBe(200);
        const top5 = (await top5Resp.json()) as AuditExportEvent[];
        expect(top5).toHaveLength(5);
        expect(top5.map((ev) => ev.details?.seq)).toEqual([
          probeCount - 1,
          probeCount - 2,
          probeCount - 3,
          probeCount - 4,
          probeCount - 5,
        ]);

        const abovePageMaxResp = await apiFetch(`/operator/audit/export?format=json&limit=${KV_PAGE_MAX + 1}`);
        expect(abovePageMaxResp.status).toBe(200);
        const abovePageMax = (await abovePageMaxResp.json()) as AuditExportEvent[];
        expect(abovePageMax).toHaveLength(KV_PAGE_MAX + 1);
        expect(abovePageMax[0]!.details?.seq).toBe(probeCount - 1);
      } finally {
        await deleteKeys(seeded);
      }
    }, 60_000);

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
        summaries: Array<{ shiftId: string }>;
        venueTotals: { topupTotal: number; chargeTotal: number };
      };
      expect(recon.summaries.length).toBeGreaterThanOrEqual(1);

      const reportResp = await apiFetch("/operator/shift/report");
      expect(reportResp.status).toBe(200);
      expect(reportResp.headers.get("Content-Type")).toContain("text/html");
      expect(reportResp.headers.get("Cache-Control")).toContain("no-store");

      const html = await reportResp.text();
      expect(html).toContain("<h1>Shift Report</h1>");
      expect(html).toContain(recon.venueTotals.topupTotal.toLocaleString());
      expect(html).toContain(recon.venueTotals.chargeTotal.toLocaleString());
      expect(html).toContain(recon.summaries[0]!.shiftId.slice(0, 8));
    });

    it("characterization (E2-D2): the shift report ignores ?shift= - every shift's row is rendered for an unknown shift id", async () => {
      const withoutParam = await (await apiFetch("/operator/shift/report")).text();
      const withUnknown = await (await apiFetch("/operator/shift/report?shift=e2-no-such-shift")).text();
      const rows = (html: string): number => (html.match(/<tr class="border-b border-gray-700">/g) || []).length;

      expect(withUnknown).toContain("<h1>Shift Report</h1>");
      expect(rows(withUnknown)).toBeGreaterThan(0);
      expect(rows(withUnknown)).toBe(rows(withoutParam));
    });

    it("characterization (E2-D3): the shift report's print button is an inline onclick handler, which the response's script-src 'self' policy does not permit", async () => {
      const resp = await apiFetch("/operator/shift/report");
      const csp = resp.headers.get("Content-Security-Policy") || "";
      const scriptSrc = csp
        .split(";")
        .map((d) => d.trim())
        .find((d) => d.startsWith("script-src"));
      const html = await resp.text();

      expect(scriptSrc).toBe("script-src 'self'");
      expect(html).toContain(`onclick="window.print()"`);
    });
  });
});

const PROBE_TS_BASE = 3_000_000_000_000;

async function seedMultiPageOutOfOrderProbeEvents(count: number): Promise<{ keys: string[]; tag: string }> {
  const tag = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const items: Array<{ key: string; entry: AuditExportEvent }> = [];
  for (let seq = 0; seq < count; seq++) {
    const ts = PROBE_TS_BASE + seq;
    let bucket: string;
    if (seq === count - 1) {
      bucket = "9999999999999";
    } else if (seq % 2 === 0) {
      bucket = String(count - 1 - seq).padStart(13, "0");
    } else {
      bucket = String(PROBE_TS_BASE + (count - 1 - seq));
    }
    const key = `audit_log:${bucket}-${tag}-${seq.toString(16).padStart(4, "0")}`;
    const entry: AuditExportEvent = {
      id: `${ts}-${tag}-${seq}`,
      timestamp: ts,
      action: "e2_probe",
      uid: null,
      operator: null,
      details: { probe: tag, seq },
    };
    items.push({ key, entry });
  }

  const insertionOrder = [
    ...items.filter((_, idx) => idx % 2 === 1).reverse(),
    ...items.filter((_, idx) => idx % 2 === 0),
  ];

  const keys: string[] = [];
  for (let i = 0; i < insertionOrder.length; i += 100) {
    const batch = insertionOrder.slice(i, i + 100);
    await Promise.all(
      batch.map(({ key, entry }) =>
        env.UID_CONFIG.put(key, JSON.stringify(entry), { expirationTtl: 120 }),
      ),
    );
    for (const { key } of batch) keys.push(key);
  }
  return { keys, tag };
}

async function deleteKeys(keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 100) {
    await Promise.all(keys.slice(i, i + 100).map((k) => env.UID_CONFIG.delete(k)));
  }
}
