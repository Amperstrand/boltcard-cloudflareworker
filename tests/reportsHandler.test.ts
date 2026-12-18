import { describe, it, expect, vi, afterEach } from "vitest";
import { handleAuditExport, handleShiftReportPage, type AuditExportJson } from "../handlers/reportsHandler.js";
import type { Env } from "../types/core.js";
import { TEST_OPERATOR_AUTH } from "./testHelpers.js";
import { logger } from "../utils/logger.js";

afterEach(() => {
  vi.restoreAllMocks();
});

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

    const body = (await resp.json()) as AuditExportJson;
    expect(body).toMatchObject({ truncated: true, reason: "page_limit", pages: listCalls });
    const events = body.events;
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
    // The corrupt entry and the expired one are said, in the answer and in one line (issue #204).
    expect(resp.headers.get("X-Audit-Export-Unread")).toBe("2");
    const events = ((await resp.json()) as AuditExportJson).events;
    expect(events.map((e) => e.id)).toEqual(["2000-b", "1000-a"]);
  });

  // A listed entry that cannot be read is said once, with the counts, not once
  // per entry and not silently (issue #204).
  it("says the entries it could not read in one line, with the counts", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    let page = 0;
    const store: Record<string, string> = {
      "audit_log:1000-a": JSON.stringify({ id: "1000-a", timestamp: 1000, action: "topup", operator: "s1" }),
      "audit_log:2000-b": JSON.stringify({ id: "2000-b", timestamp: 2000, action: "pos_charge", operator: "s1" }),
      "audit_log:2500-c": JSON.stringify({ id: "2500-c", timestamp: 2500, action: "refund", operator: "s1" }),
      "audit_log:1500-corrupt": "{not-json",
      "audit_log:1800-array": "[1,2]",
    };
    const kv: MockKvDouble = {
      list: async () => {
        page += 1;
        return {
          keys: Object.keys(store).map((name) => ({ name })),
          list_complete: true,
          cacheStatus: null,
        };
      },
      // Listed, but gone by the time it is read.
      get: async (key: string) => (key === "audit_log:2500-c" ? null : store[key] ?? null),
    };

    const resp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=csv"), makeEnv(kv));

    expect(resp.status).toBe(200);
    expect(resp.headers.get("X-Audit-Export-Unread")).toBe("3");
    expect(resp.headers.get("X-Audit-Export-Count")).toBe("2");
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith("Audit export: some listed events could not be read", { pages: 1, listed: 5, missing: 1, malformed: 2 });
    expect(logger.warn).not.toHaveBeenCalledWith("Skipping malformed audit event JSON during export");
  });

  it("answers 500 when the audit events are listed but none can be read", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const kv: MockKvDouble = {
      list: async () => ({ keys: [{ name: "audit_log:1000-a" }], list_complete: true, cacheStatus: null }),
      get: async () => null,
    };

    const resp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=json"), makeEnv(kv));

    expect(resp.status).toBe(500);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith("Audit export: events are listed but none could be read", { pages: 1, listed: 1, missing: 1, malformed: 0, more: false });
    expect(await resp.text()).not.toContain("none could be read");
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
    expect((await csvResp.text()).split("\n")).toEqual([
      "timestamp,iso_time,action,uid,operator_shift,amount,details",
      expect.stringContaining(",04b50000000001,"),
      "# truncated: time_budget after 1 page; the newest events are not in this file",
    ]);

    const body = (await (
      await handleAuditExport(new Request("https://example.com/operator/audit/export?format=json"), makeEnv(kv), {
        timeBudgetMs: 50,
        now,
      })
    ).json()) as AuditExportJson;
    expect(body).toMatchObject({ truncated: true, reason: "time_budget", pages: 1 });
    expect(body.events).toHaveLength(1);
  });

  const eventOf = (key: string): string => {
    const id = key.slice("audit_log:".length);
    return JSON.stringify({
      id,
      timestamp: Number(id.split("-")[0]),
      action: "topup",
      uid: "04b50000000001",
      operator: "shift-1",
      details: { amount: 100 },
    });
  };
  const wholeStore = (): MockKvDouble => ({
    list: async () => ({ keys: [{ name: "audit_log:1000-a" }, { name: "audit_log:1001-b" }], list_complete: true, cacheStatus: null }),
    get: async (key: string) => eventOf(key),
  });
  const storeWithMorePages = (): MockKvDouble => {
    let page = 0;
    return {
      list: async () => {
        page += 1;
        return { keys: [{ name: `audit_log:${1000 + page}-k` }], list_complete: false, cursor: `c-${page}`, cacheStatus: null };
      },
      get: async (key: string) => eventOf(key),
    };
  };
  const exportAs = async (format: "json" | "csv", kv: MockKvDouble, options: { maxPages?: number } & { query?: string } = {}) => {
    const { query = "", ...bounds } = options;
    return handleAuditExport(new Request(`https://example.com/operator/audit/export?format=${format}${query}`), makeEnv(kv), bounds);
  };

  it("a download that is whole is an object that says so, and its CSV has no notice line (issue #216)", async () => {
    const whole = await exportAs("json", wholeStore());
    expect(whole.headers.get("X-Audit-Export-Truncated")).toBe("false");
    expect(whole.headers.get("X-Audit-Export-Truncated-Reason")).toBeNull();
    const body = (await whole.json()) as AuditExportJson;
    expect(body).toEqual({
      events: [expect.objectContaining({ id: "1001-b", timestamp: 1001 }), expect.objectContaining({ id: "1000-a", timestamp: 1000 })],
      truncated: false,
      reason: null,
      pages: 1,
    });

    const lines = (await (await exportAs("csv", wholeStore())).text()).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines.some((line) => line.startsWith("#"))).toBe(false);
  });

  it("a download cut by the page limit says it in both files: the reason, the pages, and the end that is missing (issue #216)", async () => {
    const body = (await (await exportAs("json", storeWithMorePages(), { maxPages: 2 })).json()) as AuditExportJson;
    expect(body).toMatchObject({ truncated: true, reason: "page_limit", pages: 2 });
    expect(body.events.map((event) => event.id)).toEqual(["1002-k", "1001-k"]);

    const lines = (await (await exportAs("csv", storeWithMorePages(), { maxPages: 2 })).text()).split("\n");
    expect(lines).toHaveLength(4);
    expect(lines.at(-1)).toBe("# truncated: page_limit after 2 pages; the newest events are not in this file");
    expect(lines.slice(1, 3).every((line) => line.split(",").length === 7)).toBe(true);
  });

  it("the notice says page, not pages, after one page (issue #216)", async () => {
    const csv = await (await exportAs("csv", storeWithMorePages(), { maxPages: 1 })).text();
    expect(csv.split("\n").at(-1)).toBe("# truncated: page_limit after 1 page; the newest events are not in this file");
  });

  it("the budget ending inside a page is a cut too: the line counts the page, and the file holds what was read (issue #216)", async () => {
    const clockThatJumpsAfterTheStart = (): (() => number) => {
      let calls = 0;
      return () => {
        calls += 1;
        return calls === 1 ? 0 : 60;
      };
    };
    const onePageOf250: MockKvDouble = {
      list: async () => ({
        keys: Array.from({ length: 250 }, (_, i) => ({ name: `audit_log:${1000 + i}-k` })),
        list_complete: true,
        cacheStatus: null,
      }),
      get: async (key: string) => eventOf(key),
    };

    const csvResp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=csv"), makeEnv(onePageOf250), {
      timeBudgetMs: 50,
      now: clockThatJumpsAfterTheStart(),
    });
    const lines = (await csvResp.text()).split("\n");
    expect(lines).toHaveLength(102);
    expect(lines.at(-1)).toBe("# truncated: time_budget after 1 page; the newest events are not in this file");
    expect(csvResp.headers.get("X-Audit-Export-Count")).toBe("100");
    expect(csvResp.headers.get("X-Audit-Export-Pages")).toBe("1");

    const body = (await (
      await handleAuditExport(new Request("https://example.com/operator/audit/export?format=json"), makeEnv(onePageOf250), {
        timeBudgetMs: 50,
        now: clockThatJumpsAfterTheStart(),
      })
    ).json()) as AuditExportJson;
    expect(body).toMatchObject({ truncated: true, reason: "time_budget", pages: 1 });
    expect(body.events).toHaveLength(100);
  });

  it("a cut CSV with a limit keeps its line, and the line counts pages, not rows (issue #216)", async () => {
    const lines = (await (await exportAs("csv", storeWithMorePages(), { maxPages: 2, query: "&limit=1" })).text()).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]!.startsWith("1002,")).toBe(true);
    expect(lines[2]).toBe("# truncated: page_limit after 2 pages; the newest events are not in this file");
  });

  it("a store that ends exactly at the page bound is whole: no cut is declared (issue #216)", async () => {
    const twoPagesThenComplete = (): MockKvDouble => {
      let page = 0;
      return {
        list: async () => {
          page += 1;
          return { keys: [{ name: `audit_log:${1000 + page}-k` }], list_complete: page === 2, cursor: `c-${page}`, cacheStatus: null };
        },
        get: async (key: string) => eventOf(key),
      };
    };

    const body = (await (await exportAs("json", twoPagesThenComplete(), { maxPages: 2 })).json()) as AuditExportJson;
    expect(body).toMatchObject({ truncated: false, reason: null, pages: 2 });
    const lines = (await (await exportAs("csv", twoPagesThenComplete(), { maxPages: 2 })).text()).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines.some((line) => line.startsWith("#"))).toBe(false);
  });

  it("a cut whose pages hold entries the store did not answer keeps its line, and the unread are counted as before (issue #216)", async () => {
    const morePages = storeWithMorePages();
    const kv: MockKvDouble = {
      list: morePages.list,
      get: async (key: string) => (key.endsWith("1-k") ? null : eventOf(key)),
    };

    const csvResp = await exportAs("csv", kv, { maxPages: 2 });
    const lines = (await csvResp.text()).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines.at(-1)).toBe("# truncated: page_limit after 2 pages; the newest events are not in this file");
    expect(csvResp.headers.get("X-Audit-Export-Unread")).toBe("1");
  });

  it("the limit narrows the events and leaves what the download says about itself alone (issue #216)", async () => {
    const resp = await exportAs("json", storeWithMorePages(), { maxPages: 2, query: "&limit=1" });
    const body = (await resp.json()) as AuditExportJson;
    expect(body.events).toHaveLength(1);
    expect(body).toMatchObject({ truncated: true, reason: "page_limit", pages: 2 });
    expect(resp.headers.get("X-Audit-Export-Count")).toBe("1");
  });
});

describe("handleShiftReportPage shift filtering", () => {
  // A failed store read is a failed report. It used to be swallowed and shown
  // as zero totals, or as "Shift not found" for a shift that exists.
  it("answers 500, for all shifts and for one named shift, when the store read fails", async () => {
    const kv: MockKvDouble = {
      list: async () => {
        throw new Error("store down");
      },
      get: async () => {
        throw new Error("store down");
      },
    };

    const all = await handleShiftReportPage(new Request("https://example.com/operator/shift/report"), makeEnv(kv));
    expect(all.status).toBe(500);
    expect(await all.text()).not.toContain("store down");

    const one = await handleShiftReportPage(
      new Request("https://example.com/operator/shift/report?shift=shift-1"),
      makeEnv(kv),
    );
    expect(one.status).toBe(500);
    expect(await one.text()).not.toContain("store down");
  });

  it("one named shift says when its own record listing stopped at the page bound", async () => {
    let calls = 0;
    const op = { shiftId: "shift-trunc-1", action: "topup" as const, amount: 500, ts: 1000 };
    const kv: MockKvDouble = {
      list: async () => {
        calls += 1;
        return {
          keys: [{ name: `shift_op:shift-trunc-1:000000000001000-${calls}`, metadata: op }],
          list_complete: false,
          cursor: `c-${calls}`,
          cacheStatus: null,
        };
      },
      get: async () => null,
    };

    const resp = await handleShiftReportPage(
      new Request("https://example.com/operator/shift/report?shift=shift-trunc-1"),
      makeEnv(kv),
    );

    expect(resp.status).toBe(200);
    expect(resp.headers.get("X-Shift-Report-Truncated")).toBe("true");
    const html = await resp.text();
    expect(html).toContain('id="truncation-warning"');
    expect(html).toContain("Scope: Shift shift-trunc-1");
    expect(html).not.toContain('id="listing-note"');
  });

  // A listed record that cannot be read is not dropped as if it were absent:
  // the page says how many, for the totals are short by them (issue #204).
  it("says how many shift records could not be read, for all shifts and for one named shift", async () => {
    const ops = [
      { shiftId: "shift-read-1", action: "topup" as const, amount: 500, ts: 1000 },
      { shiftId: "shift-read-1", action: "pos_charge" as const, amount: 200, ts: 1100 },
      { shiftId: "shift-read-2", action: "topup" as const, amount: 900, ts: 2000 },
    ];
    const base = makeShiftKv(ops);
    const gone = "shift_op:shift-read-1:000000000001100-1";
    const list = base.list!;
    // The listing does not carry that record's metadata, and its read answers nothing.
    const kv: MockKvDouble = {
      list: async (opts?: KVNamespaceListOptions) => {
        const listed = await list(opts);
        return { ...listed, keys: listed.keys.map((k) => (k.name === gone ? { name: k.name } : k)) };
      },
      get: async (key: string) => (key === gone ? null : base.get!(key)),
    };

    const all = await handleShiftReportPage(new Request("https://example.com/operator/shift/report"), makeEnv(kv));
    expect(all.status).toBe(200);
    expect(all.headers.get("X-Shift-Report-Unread")).toBe("1");
    const html = await all.text();
    expect(html).toContain('id="unread-warning"');
    expect(html).toContain("1 shift record could not be read");
    // The charge that could not be read is not in the charges; the banner says why.
    expect(html).toContain('<div class="total-value" style="color:#60a5fa">0</div>');

    const one = await handleShiftReportPage(
      new Request("https://example.com/operator/shift/report?shift=shift-read-1"),
      makeEnv(kv),
    );
    expect(one.status).toBe(200);
    expect(one.headers.get("X-Shift-Report-Unread")).toBe("1");
    expect(await one.text()).toContain('id="unread-warning"');

    const whole = await handleShiftReportPage(new Request("https://example.com/operator/shift/report"), makeEnv(makeShiftKv(ops)));
    expect(whole.headers.get("X-Shift-Report-Unread")).toBe("0");
    expect(await whole.text()).not.toContain('id="unread-warning"');
  });

  it("answers 500, for all shifts and for one named shift, when the records are listed but none can be read", async () => {
    const kv: MockKvDouble = {
      list: async () => ({ keys: [{ name: "shift_op:shift-gone-1:000000000001000-0" }], list_complete: true, cacheStatus: null }),
      get: async () => null,
    };

    const all = await handleShiftReportPage(new Request("https://example.com/operator/shift/report"), makeEnv(kv));
    expect(all.status).toBe(500);
    expect(await all.text()).not.toContain("none could be read");

    // Not "Shift not found" for a shift whose records are listed.
    const one = await handleShiftReportPage(
      new Request("https://example.com/operator/shift/report?shift=shift-gone-1"),
      makeEnv(kv),
    );
    expect(one.status).toBe(500);
  });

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
    expect(resp.headers.get("X-Shift-Report-Truncated")).toBe("false");
  });

  it("surfaces X-Shift-Report-Truncated and a warning banner when shift listing is truncated", async () => {
    let calls = 0;
    const op = { shiftId: "shift-trunc-1", action: "topup" as const, amount: 500, ts: 1000 };
    const kv: MockKvDouble = {
      list: async () => {
        calls += 1;
        return {
          keys: [{ name: `shift_op:shift-trunc-1:000000000001000-${calls}`, metadata: op }],
          list_complete: false,
          cursor: `c-${calls}`,
          cacheStatus: null,
        };
      },
      get: async () => null,
    };

    const resp = await handleShiftReportPage(
      new Request("https://example.com/operator/shift/report"),
      makeEnv(kv),
    );
    expect(resp.status).toBe(200);
    expect(resp.headers.get("X-Shift-Report-Truncated")).toBe("true");
    const html = await resp.text();
    expect(html).toContain('id="truncation-warning"');
  });

  // The table shows the most recent rows; the totals are every shift's. Before
  // this the totals were the 200 listed rows added up.
  it("totals cover the shifts past the listing cap and the page says which rows it omits", async () => {
    const ops = Array.from({ length: 205 }, (_, i): { shiftId: string; action: "topup"; amount: 100; ts: number } => ({
      shiftId: `shift-${String(i).padStart(3, "0")}`,
      action: "topup",
      amount: 100,
      ts: 1000 + i,
    }));
    const entries = ops.map((op, i) => ({
      name: `shift_op:${op.shiftId}:000000000001000-${i}`,
      metadata: op,
      value: JSON.stringify(op),
    }));
    const kv: MockKvDouble = {
      list: async (opts?: KVNamespaceListOptions) => {
        const prefix = opts?.prefix ?? "";
        const matched = entries.filter((e) => e.name.startsWith(prefix));
        return { keys: matched.map((e) => ({ name: e.name, metadata: e.metadata })), list_complete: true, cacheStatus: null };
      },
      get: async (key: string) => entries.find((e) => e.name === key)?.value ?? null,
    };

    const resp = await handleShiftReportPage(new Request("https://example.com/operator/shift/report"), makeEnv(kv));

    expect(resp.status).toBe(200);
    expect(resp.headers.get("X-Shift-Report-Truncated")).toBe("false");
    const html = await resp.text();
    // 205 shifts x 100: the five past the cap are still counted.
    const noTable = html.replace(/<table\b[\s\S]*?<\/table>/gi, "");
    expect(noTable).toContain((20500).toLocaleString());
    expect(html).toContain("Table: the 200 most recent of the 205 shifts found. Totals: every shift found.");
    expect((html.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i)?.[1]?.match(/<tr\b/gi) ?? []).length).toBe(200);
    expect(html).not.toContain('id="truncation-warning"');
  });
});
