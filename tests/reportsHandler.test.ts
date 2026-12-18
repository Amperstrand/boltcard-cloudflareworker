import { describe, it, expect, vi, afterEach } from "vitest";
import { handleAuditExport, handleShiftReportPage, type AuditExportJson } from "../handlers/reportsHandler.js";
import type { Env } from "../types/core.js";
import { TEST_OPERATOR_AUTH } from "./testHelpers.js";
import { logger } from "../utils/logger.js";
import { NOW, DAY, PREFIX, OrderedKV } from "./orderedKv.js";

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

function makeEnv(kv: MockKvDouble | KVNamespace | undefined): Env {
  return {
    UID_CONFIG: kv as unknown as KVNamespace,
    CARD_REPLAY: {} as DurableObjectNamespace,
    __TEST_OPERATOR_SESSION: TEST_OPERATOR_AUTH.__TEST_OPERATOR_SESSION,
  } as Env;
}

const HOUR = 60 * 60 * 1000;
/** The key of the event `i` steps of `step` milliseconds before the newest one, which is a second before the clock. */
const keyAt = (i: number, step = 1000): string => `${PREFIX}${NOW - 1000 - i * step}-k${i}`;
const idOf = (key: string): string => key.slice(PREFIX.length);
const eventOf = (key: string): string => {
  const timestamp = Number(idOf(key).split("-")[0]);
  return JSON.stringify({ id: idOf(key), timestamp, action: "topup", uid: "04b50000000001", operator: "shift-1", details: { amount: 100 } });
};
/** A store of `count` events, one every `step` milliseconds, in a store that lists in order and pages like the real one. */
const seeded = async (count: number, step = 1000, valueOf: (key: string) => string = eventOf): Promise<OrderedKV> => {
  const kv = new OrderedKV();
  for (let i = 0; i < count; i++) await kv.put(keyAt(i, step), valueOf(keyAt(i, step)));
  return kv;
};
/** The ids of the newest `count` events of such a store, newest first. */
const newestIds = (count: number, step = 1000): string[] => Array.from({ length: count }, (_, i) => idOf(keyAt(i, step)));
/** The store of four events: two a second before the clock, and two from sixty days before, each pair a second apart. */
const fourEvents = async (): Promise<OrderedKV> => {
  const kv = new OrderedKV();
  for (const key of [keyAt(0), keyAt(1), `${PREFIX}${NOW - 60 * DAY}-k2`, `${PREFIX}${NOW - 60 * DAY - 1000}-k3`]) {
    await kv.put(key, eventOf(key));
  }
  return kv;
};

interface Bounds {
  maxPages?: number;
  timeBudgetMs?: number;
  now?: () => number;
  pageSize?: number;
  query?: string;
}
/** The export of a store that lists in order, at a clock that does not move. */
const exportAs = async (format: "json" | "csv", kv: OrderedKV, { query = "", now = () => NOW, ...bounds }: Bounds = {}) =>
  handleAuditExport(new Request(`https://example.com/operator/audit/export?format=${format}${query}`), makeEnv(kv.namespace()), { ...bounds, now });
const CUT_LINE = (reason: string, pages: number): string => `# truncated: ${reason} after ${pages} pages; the oldest events are not in this file`;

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
        keys: [{ name: keyAt(0) }],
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
    const kv = await seeded(30, 8 * HOUR);
    const limits: number[] = [];
    const counting: MockKvDouble = {
      list: async (opts) => {
        limits.push(opts?.limit ?? 0);
        if (opts?.limit !== undefined && opts.limit > 1000) throw new Error("400 Invalid key_count_limit");
        return kv.list(opts);
      },
      get: async (key) => kv.get(key),
    };

    const resp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=json"), makeEnv(counting), {
      pageSize: 3,
      maxPages: 5,
      now: () => NOW,
    });
    expect(resp.status).toBe(200);
    expect(limits.length).toBeGreaterThan(1);
    expect(limits.every((limit) => limit <= 1000)).toBe(true);
    expect(resp.headers.get("X-Audit-Export-Truncated")).toBe("true");
    expect(resp.headers.get("X-Audit-Export-Truncated-Reason")).toBe("page_limit");
    expect(Number(resp.headers.get("X-Audit-Export-Pages"))).toBe(limits.length);

    const body = (await resp.json()) as AuditExportJson;
    expect(body).toMatchObject({ truncated: true, reason: "page_limit", pages: limits.length });
    // Five listings at three keys a page: the newest events, and the older ones not in the download.
    expect(body.events.map((event) => event.id)).toEqual(newestIds(body.events.length, 8 * HOUR));
    expect(body.events.length).toBeLessThan(30);
  });

  it("deduplicates keys repeated across pages and skips null or corrupt values without failing", async () => {
    const keys = [keyAt(0), keyAt(1), keyAt(2), keyAt(3), keyAt(4)];
    const values = [eventOf(keys[0]!), eventOf(keys[1]!), "{not-json", "[1,2]", eventOf(keys[4]!)];
    const kv = new OrderedKV();
    for (let i = 0; i < keys.length; i++) await kv.put(keys[i]!, values[i]!);
    let last = "";
    let cursorPages = 0;
    // A range read in order repeats the last key of each page at the head of the next.
    const repeating: MockKvDouble = {
      list: async (opts) => {
        const page = await kv.list(opts);
        const names = page.keys.map((key) => key.name);
        if (opts?.cursor !== undefined && last !== "") {
          names.unshift(last);
          cursorPages += 1;
        }
        last = page.keys.at(-1)?.name ?? "";
        return { keys: names.map((name) => ({ name })), list_complete: page.list_complete, cursor: page.cursor, cacheStatus: null };
      },
      // Listed, but gone by the time it is read.
      get: async (key) => (key === keys[4] ? null : kv.get(key)),
    };

    const resp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=json"), makeEnv(repeating), {
      pageSize: 2,
      now: () => NOW,
    });
    expect(resp.status).toBe(200);
    expect(cursorPages).toBeGreaterThan(0);
    expect(resp.headers.get("X-Audit-Export-Truncated")).toBe("false");
    // The corrupt entry, the array and the expired one are said, in the answer and in one line (issue #204).
    expect(resp.headers.get("X-Audit-Export-Unread")).toBe("3");
    const events = ((await resp.json()) as AuditExportJson).events;
    expect(events.map((event) => event.id)).toEqual([idOf(keys[0]!), idOf(keys[1]!)]);
  });

  // A listed entry that cannot be read is said once, with the counts, not once
  // per entry and not silently (issue #204).
  it("says the entries it could not read in one line, with the counts", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const keys = [keyAt(0), keyAt(1), keyAt(2), keyAt(3), keyAt(4)];
    const values = [eventOf(keys[0]!), eventOf(keys[1]!), "{not-json", "[1,2]", eventOf(keys[4]!)];
    const kv = new OrderedKV();
    for (let i = 0; i < keys.length; i++) await kv.put(keys[i]!, values[i]!);
    // Listed, but gone by the time it is read.
    const expiring: MockKvDouble = { list: async (opts) => kv.list(opts), get: async (key) => (key === keys[4] ? null : kv.get(key)) };

    const resp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=csv"), makeEnv(expiring), { now: () => NOW });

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
      list: async () => ({ keys: [{ name: keyAt(0) }], list_complete: true, cacheStatus: null }),
      get: async () => null,
    };

    const resp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=json"), makeEnv(kv));

    expect(resp.status).toBe(500);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith("Audit export: events are listed but none could be read", { pages: 1, listed: 1, missing: 1, malformed: 0 });
    expect(await resp.text()).not.toContain("none could be read");
  });

  it("stops and flags truncation when the time budget is exceeded (JSON and CSV)", async () => {
    const kv = await fourEvents();
    let clock = NOW;
    // Time passes while the events are read.
    const slow: MockKvDouble = {
      list: async (opts) => kv.list(opts),
      get: async (key) => {
        clock += 60;
        return kv.get(key);
      },
    };
    const bounds = { pageSize: 2, timeBudgetMs: 50, now: () => clock };

    const csvResp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=csv"), makeEnv(slow), bounds);
    expect(csvResp.status).toBe(200);
    expect(csvResp.headers.get("X-Audit-Export-Truncated")).toBe("true");
    expect(csvResp.headers.get("X-Audit-Export-Truncated-Reason")).toBe("time_budget");
    expect(csvResp.headers.get("X-Audit-Export-Pages")).toBe("2");
    expect(csvResp.headers.get("X-Audit-Export-Count")).toBe("2");
    expect((await csvResp.text()).split("\n")).toEqual([
      "timestamp,iso_time,action,uid,operator_shift,amount,details",
      expect.stringContaining(",04b50000000001,"),
      expect.stringContaining(",04b50000000001,"),
      CUT_LINE("time_budget", 2),
    ]);

    const body = (await (
      await handleAuditExport(new Request("https://example.com/operator/audit/export?format=json"), makeEnv(slow), bounds)
    ).json()) as AuditExportJson;
    expect(body).toMatchObject({ truncated: true, reason: "time_budget", pages: 2 });
    // The two newest are in the download; the two from sixty days before are not.
    expect(body.events.map((event) => event.id)).toEqual(newestIds(2));
  });

  it("a download that is whole is an object that says so, and its CSV has no notice line (issue #216)", async () => {
    const whole = await exportAs("json", await seeded(2));
    expect(whole.headers.get("X-Audit-Export-Truncated")).toBe("false");
    expect(whole.headers.get("X-Audit-Export-Truncated-Reason")).toBeNull();
    const body = (await whole.json()) as AuditExportJson;
    expect(body).toEqual({
      events: [expect.objectContaining({ id: newestIds(2)[0], timestamp: NOW - 1000 }), expect.objectContaining({ id: newestIds(2)[1], timestamp: NOW - 2000 })],
      truncated: false,
      reason: null,
      pages: 1,
    });

    const lines = (await (await exportAs("csv", await seeded(2))).text()).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines.some((line) => line.startsWith("#"))).toBe(false);
  });

  it("the whole download holds every event, newest first, and the walk back to the first key costs nothing on the empty ranges before it", async () => {
    const kv = await seeded(40);
    for (let i = 0; i < 3000; i++) await kv.put(`${PREFIX}${NOW - 3 * DAY}-b${i.toString(16).padStart(4, "0")}`, eventOf(`${PREFIX}${NOW - 3 * DAY}-b0000`));

    const resp = await exportAs("json", kv);
    const body = (await resp.json()) as AuditExportJson;
    expect(resp.headers.get("X-Audit-Export-Truncated")).toBe("false");
    expect(body.events).toHaveLength(3040);
    for (let i = 1; i < body.events.length; i++) {
      expect(Number(body.events[i - 1]!.timestamp)).toBeGreaterThanOrEqual(Number(body.events[i]!.timestamp));
    }
    expect(body.events[0]!.id).toBe(newestIds(1)[0]);
    // The whole prefix, the clock's range, two empty ones, and the burst's range in three pages.
    expect(body.pages).toBe(7);
  });

  it("a download cut by the page limit says it in both files: the reason, the pages, and the end that is missing (issue #216)", async () => {
    const kv = await seeded(24, 4 * HOUR);
    const body = (await (await exportAs("json", kv, { pageSize: 2, maxPages: 10 })).json()) as AuditExportJson;
    expect(body).toMatchObject({ truncated: true, reason: "page_limit", pages: 10 });
    expect(body.events.length).toBeGreaterThan(0);
    expect(body.events.length).toBeLessThan(24);
    // The newest events are in the download; a cut leaves out the oldest.
    expect(body.events.map((event) => event.id)).toEqual(newestIds(body.events.length, 4 * HOUR));

    const lines = (await (await exportAs("csv", kv, { pageSize: 2, maxPages: 10 })).text()).split("\n");
    expect(lines).toHaveLength(body.events.length + 2);
    expect(lines.at(-1)).toBe(CUT_LINE("page_limit", 10));
    expect(lines.slice(1, -1).every((line) => line.split(",").length === 7)).toBe(true);
  });

  it("the budget ending inside a page is a cut too: the line counts the page, and the file holds the newest of what it read (issue #216)", async () => {
    const clockThatJumpsAfterTheStart = (): (() => number) => {
      let calls = 0;
      return () => {
        calls += 1;
        return calls === 1 ? NOW : NOW + 60;
      };
    };
    const onePageOf250 = await seeded(250);

    const csvResp = await exportAs("csv", onePageOf250, { timeBudgetMs: 50, now: clockThatJumpsAfterTheStart() });
    const lines = (await csvResp.text()).split("\n");
    expect(lines).toHaveLength(102);
    expect(lines.at(-1)).toBe(CUT_LINE("time_budget", 1));
    expect(lines[1]!.startsWith(`${NOW - 1000},`)).toBe(true);
    expect(lines[100]!.startsWith(`${NOW - 1000 - 99 * 1000},`)).toBe(true);
    expect(csvResp.headers.get("X-Audit-Export-Count")).toBe("100");
    expect(csvResp.headers.get("X-Audit-Export-Pages")).toBe("1");

    const body = (await (await exportAs("json", onePageOf250, { timeBudgetMs: 50, now: clockThatJumpsAfterTheStart() })).json()) as AuditExportJson;
    expect(body).toMatchObject({ truncated: true, reason: "time_budget", pages: 1 });
    expect(body.events.map((event) => event.id)).toEqual(newestIds(100));
  });

  it("a cut CSV with a limit keeps its line, and the line counts pages, not rows (issue #216)", async () => {
    const lines = (await (await exportAs("csv", await seeded(24, 4 * HOUR), { pageSize: 2, maxPages: 10, query: "&limit=1" })).text()).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]!.startsWith(`${NOW - 1000},`)).toBe(true);
    expect(lines[2]).toBe(CUT_LINE("page_limit", 10));
  });

  it("a store that ends exactly at the page bound is whole: no cut is declared (issue #216)", async () => {
    const body = (await (await exportAs("json", await fourEvents(), { pageSize: 2, maxPages: 7 })).json()) as AuditExportJson;
    expect(body).toMatchObject({ truncated: false, reason: null, pages: 7 });
    expect(body.events.map((event) => event.id)).toEqual([idOf(keyAt(0)), idOf(keyAt(1)), `${NOW - 60 * DAY}-k2`, `${NOW - 60 * DAY - 1000}-k3`]);
    const lines = (await (await exportAs("csv", await fourEvents(), { pageSize: 2, maxPages: 7 })).text()).split("\n");
    expect(lines).toHaveLength(5);
    expect(lines.some((line) => line.startsWith("#"))).toBe(false);

    // One listing less: the range that holds the two oldest is not read, and the download says so.
    const cut = (await (await exportAs("json", await fourEvents(), { pageSize: 2, maxPages: 6 })).json()) as AuditExportJson;
    expect(cut).toMatchObject({ truncated: true, reason: "page_limit", pages: 6 });
    expect(cut.events.map((event) => event.id)).toEqual(newestIds(2));
    expect((await (await exportAs("csv", await fourEvents(), { pageSize: 2, maxPages: 6 })).text()).split("\n").at(-1)).toBe(CUT_LINE("page_limit", 6));
  });

  it("a cut whose pages hold entries the store did not answer keeps its line, and the unread are counted as before (issue #216)", async () => {
    const kv = await seeded(24, 4 * HOUR);
    // Every second of the newest events is gone by the time it is read.
    const oddGone: MockKvDouble = { list: async (opts) => kv.list(opts), get: async (key) => (/-k[13579]$/.test(key) ? null : kv.get(key)) };

    const csvResp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=csv"), makeEnv(oddGone), {
      pageSize: 2,
      maxPages: 10,
      now: () => NOW,
    });
    const lines = (await csvResp.text()).split("\n");
    expect(lines).toHaveLength(7);
    expect(lines.at(-1)).toBe(CUT_LINE("page_limit", 10));
    // Of the ten newest events, the five with an odd place are gone: read are the other five.
    expect(csvResp.headers.get("X-Audit-Export-Unread")).toBe("5");
    expect(csvResp.headers.get("X-Audit-Export-Count")).toBe("5");
  });

  it("the limit narrows the events and leaves what the download says about itself alone (issue #216)", async () => {
    const resp = await exportAs("json", await seeded(24, 4 * HOUR), { pageSize: 2, maxPages: 10, query: "&limit=1" });
    const body = (await resp.json()) as AuditExportJson;
    expect(body.events).toHaveLength(1);
    expect(body).toMatchObject({ truncated: true, reason: "page_limit", pages: 10 });
    expect(resp.headers.get("X-Audit-Export-Count")).toBe("1");
  });

  it("a cut leaves out the oldest events: the file holds the newest, and says which end is missing (issue #216)", async () => {
    const step = 108 * 60 * 1000;
    const kv = await seeded(1200, step);

    const body = (await (await exportAs("json", kv, { maxPages: 4 })).json()) as AuditExportJson;
    expect(body).toMatchObject({ truncated: true, reason: "page_limit", pages: 4 });
    const held = body.events.length;
    expect(held).toBeGreaterThan(0);
    expect(held).toBeLessThan(1200);
    expect(body.events.map((event) => event.id)).toEqual(newestIds(held, step));
    // The oldest event of the store is not in the download.
    expect(body.events.at(-1)!.id).not.toBe(newestIds(1200, step).at(-1));

    const csvResp = await exportAs("csv", kv, { maxPages: 4 });
    const lines = (await csvResp.text()).split("\n");
    expect(lines).toHaveLength(held + 2);
    expect(lines[1]!.startsWith(`${NOW - 1000},`)).toBe(true);
    expect(lines.at(-1)).toBe(CUT_LINE("page_limit", 4));
  });

  it("an event recorded after the export's clock is not in the download, and the download is whole (issue #216)", async () => {
    const kv = await seeded(2);
    await kv.put(`${PREFIX}${NOW + 1000}-later`, eventOf(keyAt(0)));
    const body = (await (await exportAs("json", kv, { pageSize: 2 })).json()) as AuditExportJson;
    // The whole prefix; the ten seconds of the clock, which hold the later event; and the ten before.
    expect(body).toMatchObject({ truncated: false, reason: null, pages: 3 });
    expect(body.events.map((event) => event.id)).toEqual(newestIds(2));
  });

  it("answers 500, not a download that says it is cut, when a bound ends the export before one event is read", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const resp = await exportAs("json", await seeded(1200, 108 * 60 * 1000), { maxPages: 2 });
    expect(resp.status).toBe(500);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith("Audit export: stopped at a bound before any event was read", { pages: 2, reason: "page_limit" });
    const body = (await resp.json()) as { status?: string; reason?: string };
    expect(body.status).toBe("ERROR");
    expect(body.reason).toBeTruthy();
  });

  it("keeps the clock before the second listing: a budget spent there is a cut before any range is read", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    let reads = 0;
    const now = (): number => (reads++ === 0 ? NOW : NOW + 60);
    const resp = await exportAs("json", await seeded(1200, 108 * 60 * 1000), { timeBudgetMs: 50, now });
    expect(resp.status).toBe(500);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith("Audit export: stopped at a bound before any event was read", { pages: 1, reason: "time_budget" });
  });

  it("a listing that says there is more and gives no cursor is a failed export, not a whole one (issue #216)", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const kv: MockKvDouble = {
      list: async () => ({ keys: [{ name: keyAt(0) }], list_complete: false, cacheStatus: null }),
      get: async (key) => eventOf(key),
    };

    const resp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=json"), makeEnv(kv));

    expect(resp.status).toBe(500);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(await resp.text()).not.toContain("keyAt");
  });

  it("a store whose pages show no key while saying there is more is a failed export", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const kv: MockKvDouble = {
      list: async () => ({ keys: [], list_complete: false, cursor: "hide", cacheStatus: null }),
      get: async () => null,
    };

    const resp = await handleAuditExport(new Request("https://example.com/operator/audit/export?format=json"), makeEnv(kv));

    expect(resp.status).toBe(500);
    expect(logger.error).toHaveBeenCalledTimes(1);
    const body = (await resp.json()) as { status?: string; reason?: string };
    expect(body.status).toBe("ERROR");
    expect(body.reason).toBeTruthy();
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
