import { describe, it, expect } from "vitest";
import { handleAuditExport, handleShiftReportPage } from "../handlers/reportsHandler.js";
import type { Env } from "../types/core.js";
import { TEST_OPERATOR_AUTH } from "./testHelpers.js";

interface MockKvDouble {
  list?: (opts?: KVNamespaceListOptions) => Promise<{
    keys: Array<{ name: string }>;
    list_complete: boolean;
    cursor?: string | null;
    cacheStatus?: string | null;
  }>;
  get?: (key: string) => Promise<string | null>;
}

function makeEnv(kv: MockKvDouble | undefined): Env {
  return {
    UID_CONFIG: kv as unknown as KVNamespace,
    CARD_REPLAY: {} as DurableObjectNamespace,
    __TEST_OPERATOR_SESSION: TEST_OPERATOR_AUTH.__TEST_OPERATOR_SESSION,
  } as Env;
}

describe("handleAuditExport error propagation and paging bounds", () => {
  it("returns 500 with a reason when KV list throws", async () => {
    const env = makeEnv({
      list: async () => {
        throw new Error("KV list blew up");
      },
      get: async () => null,
    });

    const resp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=json"), env);
    expect(resp.status).toBe(500);
    const body = (await resp.json()) as { status?: string; reason?: string };
    expect(body.status).toBe("ERROR");
    expect(body.reason).toBeTruthy();
    expect(body.reason).not.toContain("KV list blew up");
  });

  it("returns 500 with a reason when KV get throws", async () => {
    const env = makeEnv({
      list: async () => ({
        keys: [{ name: "audit_log:1000-a" }],
        list_complete: true,
        cacheStatus: null,
      }),
      get: async () => {
        throw new Error("KV get blew up");
      },
    });

    const resp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=json"), env);
    expect(resp.status).toBe(500);
    const body = (await resp.json()) as { status?: string; reason?: string };
    expect(body.status).toBe("ERROR");
    expect(body.reason).toBeTruthy();
    expect(body.reason).not.toContain("KV get blew up");
  });

  it("returns 500 with a reason when UID_CONFIG binding is missing", async () => {
    const env = makeEnv(undefined);
    const resp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=json"), env);
    expect(resp.status).toBe(500);
    const body = (await resp.json()) as { status?: string; reason?: string };
    expect(body.status).toBe("ERROR");
    expect(body.reason).toBeTruthy();
  });

  it("never passes limit > 1000 to KV list and bounds pages with truncation headers", async () => {
    const seenLimits: Array<number | undefined> = [];
    let listCalls = 0;
    const kv: MockKvDouble = {
      list: async (opts?: KVNamespaceListOptions) => {
        listCalls += 1;
        seenLimits.push(opts?.limit);
        if (opts?.limit && opts.limit > 1000) {
          throw new Error("400 Invalid key_count_limit");
        }
        return {
          keys: [{ name: `audit_log:${1000 + listCalls}-k` }],
          list_complete: false,
          cursor: `cursor-${listCalls}`,
          cacheStatus: null,
        };
      },
      get: async (key: string) => {
        const ts = Number(key.replace("audit_log:", "").split("-")[0]);
        return JSON.stringify({
          id: `${ts}-k`,
          timestamp: ts,
          action: "topup",
          uid: "04b50000000001",
          operator: "shift-1",
          details: { amount: 100 },
        });
      },
    };

    const resp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=json"), makeEnv(kv));
    expect(resp.status).toBe(200);
    expect(seenLimits.every((l) => l !== undefined && l <= 1000)).toBe(true);
    expect(listCalls).toBeGreaterThan(1);
    expect(resp.headers.get("X-Audit-Export-Truncated")).toBe("true");
    expect(resp.headers.get("X-Audit-Export-Truncated-Reason")).toBe("page_limit");
    expect(Number(resp.headers.get("X-Audit-Export-Pages"))).toBe(listCalls);

    const events = (await resp.json()) as Array<{ timestamp: number }>;
    expect(events).toHaveLength(listCalls);
    expect(events[0]!.timestamp).toBe(1000 + listCalls);
    expect(events[events.length - 1]!.timestamp).toBe(1001);
  });

  it("deduplicates keys repeated across pages and skips null or corrupt values without failing", async () => {
    let page = 0;
    const store: Record<string, string> = {
      "audit_log:1000-a": JSON.stringify({ id: "1000-a", timestamp: 1000, action: "topup", uid: "04b50000000001", operator: "s1", details: { amount: 500 } }),
      "audit_log:2000-b": JSON.stringify({ id: "2000-b", timestamp: 2000, action: "pos_charge", uid: "04b50000000001", operator: "s1", details: { amount: 200 } }),
      "audit_log:1500-corrupt": "{not-json",
    };
    const kv: MockKvDouble = {
      list: async (opts?: KVNamespaceListOptions) => {
        page += 1;
        if (page === 1) {
          expect(opts?.cursor).toBeUndefined();
          return {
            keys: [{ name: "audit_log:1000-a" }, { name: "audit_log:1500-corrupt" }],
            list_complete: false,
            cursor: "c2",
            cacheStatus: null,
          };
        }
        expect(opts?.cursor).toBe("c2");
        return {
          keys: [{ name: "audit_log:1000-a" }, { name: "audit_log:2000-b" }, { name: "audit_log:3000-expired" }],
          list_complete: true,
          cacheStatus: null,
        };
      },
      get: async (key: string) => store[key] ?? null,
    };

    const resp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=json"), makeEnv(kv));
    expect(resp.status).toBe(200);
    expect(resp.headers.get("X-Audit-Export-Truncated")).toBe("false");
    expect(resp.headers.get("X-Audit-Export-Pages")).toBe("2");
    const events = (await resp.json()) as Array<{ id: string }>;
    expect(events.map((e) => e.id)).toEqual(["2000-b", "1000-a"]);
  });

  it("stops and flags truncation when the time budget is exceeded (JSON and CSV)", async () => {
    let tick = 0;
    const now = () => {
      const current = tick;
      tick += 60;
      return current;
    };
    let page = 0;
    const kv: MockKvDouble = {
      list: async () => {
        page += 1;
        return {
          keys: [{ name: `audit_log:${1000 + page}-k` }],
          list_complete: false,
          cursor: `c-${page}`,
          cacheStatus: null,
        };
      },
      get: async (key: string) => {
        const ts = Number(key.replace("audit_log:", "").split("-")[0]);
        return JSON.stringify({
          id: `${ts}-k`,
          timestamp: ts,
          action: "topup",
          uid: "04b50000000001",
          operator: "s1",
          details: { amount: 100 },
        });
      },
    };

    const csvResp = await handleAuditExport(
      new Request("https://example.com/operator/audit/export?format=csv"),
      makeEnv(kv),
      { timeBudgetMs: 50, now },
    );
    expect(csvResp.status).toBe(200);
    expect(csvResp.headers.get("X-Audit-Export-Truncated")).toBe("true");
    expect(csvResp.headers.get("X-Audit-Export-Truncated-Reason")).toBe("time_budget");
    expect(csvResp.headers.get("X-Audit-Export-Pages")).toBe("1");
    expect(csvResp.headers.get("X-Audit-Export-Count")).toBe("1");
  });
});

describe("handleShiftReportPage shift filtering", () => {
  function makeShiftKv(ops: Array<{ shiftId: string; action: "topup" | "pos_charge" | "refund" | "void"; amount: number; ts: number }>): MockKvDouble {
    const entries = ops.map((op, i) => ({
      name: `shift_op:${encodeURIComponent(op.shiftId)}:${String(op.ts).padStart(15, "0")}-${i}`,
      metadata: op,
      value: JSON.stringify(op),
    }));
    return {
      list: async (opts?: KVNamespaceListOptions) => {
        const prefix = opts?.prefix ?? "";
        const matched = entries.filter((e) => e.name.startsWith(prefix));
        return {
          keys: matched.map((e) => ({ name: e.name, metadata: e.metadata })),
          list_complete: true,
          cacheStatus: null,
        };
      },
      get: async (key: string) => entries.find((e) => e.name === key)?.value ?? null,
    };
  }

  it("returns 404 with a reason when ?shift= names a shift that does not exist", async () => {
    const kv = makeShiftKv([{ shiftId: "shift-alpha-1111", action: "topup", amount: 5000, ts: 1000 }]);
    const resp = await handleShiftReportPage(
      new Request("https://example.com/operator/shift/report?shift=missing-shift"),
      makeEnv(kv),
    );
    expect(resp.status).toBe(404);
    const body = (await resp.json()) as { status?: string; reason?: string };
    expect(body.status).toBe("ERROR");
    expect(body.reason).toBeTruthy();
  });

  it("renders only the requested shift's row and totals when ?shift= exists", async () => {
    const kv = makeShiftKv([
      { shiftId: "shift-alpha-1111", action: "topup", amount: 5000, ts: 1000 },
      { shiftId: "shift-bravo-2222", action: "topup", amount: 9000, ts: 2000 },
      { shiftId: "shift-bravo-2222", action: "pos_charge", amount: 2500, ts: 2100 },
    ]);
    const resp = await handleShiftReportPage(
      new Request("https://example.com/operator/shift/report?shift=shift-bravo-2222"),
      makeEnv(kv),
    );
    expect(resp.status).toBe(200);
    const html = await resp.text();
    const tbody = html.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i)?.[1] ?? "";
    expect((tbody.match(/<tr\b/gi) || []).length).toBe(1);
    expect(tbody).toContain("shift-br");
    expect(tbody).not.toContain("shift-al");
    const noTable = html.replace(/<table\b[\s\S]*?<\/table>/gi, "");
    expect(noTable).toContain((9000).toLocaleString());
    expect(noTable).toContain((2500).toLocaleString());
    expect(noTable).not.toContain((14000).toLocaleString());
  });
});
