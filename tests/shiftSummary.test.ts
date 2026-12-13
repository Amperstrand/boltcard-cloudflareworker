import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import {
  updateShiftSummary,
  getShiftSummary,
  listShiftSummaries,
  listShiftSummariesWithStatus,
  getShiftSummaryWithStatus,
  type ShiftSummary,
} from "../utils/shiftSummary.js";
import { createMockKV } from "./testHelpers.js";
import { logger } from "../utils/logger.js";
import type { Env } from "../types/core.js";

function makeEnv(kv?: KVNamespace): Env {
  return {
    UID_CONFIG: kv ?? createMockKV(),
    CARD_REPLAY: {} as DurableObjectNamespace,
  } satisfies Env;
}

/** A store double that keeps `metadata`, as the real one does. The shared mock drops it. */
function createMetadataKV(): KVNamespace {
  const base = createMockKV();
  const metadata = new Map<string, unknown>();
  return {
    put: async (key: string, value: string, options?: KVNamespacePutOptions) => {
      if (options?.metadata !== undefined) metadata.set(key, options.metadata);
      else metadata.delete(key);
      return base.put(key, value, options);
    },
    get: (key: string) => base.get(key),
    delete: (key: string) => {
      metadata.delete(key);
      return base.delete(key);
    },
    list: async (options?: KVNamespaceListOptions) => {
      const page = await base.list(options);
      return { ...page, keys: page.keys.map((k) => ({ ...k, metadata: metadata.get(k.name) ?? null })) };
    },
  } as unknown as KVNamespace;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a listing that carries each record's metadata", () => {
  it("counts a keyed operation once from the metadata alone: no record value is read", async () => {
    const kv = createMetadataKV();
    const env = makeEnv(kv);
    await updateShiftSummary(env, "shift-a", "topup", 500, { dedupeKey: "uid-1:topup:key-1" });
    await updateShiftSummary(env, "shift-b", "topup", 500, { dedupeKey: "uid-1:topup:key-1" });
    await updateShiftSummary(env, "shift-c", "pos_charge", 300);
    const valueReads: string[] = [];
    const originalGet = kv.get.bind(kv);
    kv.get = (async (key: string) => {
      if (key.startsWith("shift_op:")) valueReads.push(key);
      return originalGet(key);
    }) as KVNamespace["get"];

    const listing = await listShiftSummariesWithStatus(env);

    expect(valueReads).toEqual([]);
    expect(listing.totals).toMatchObject({ topupCount: 1, topupTotal: 500, chargeCount: 1, chargeTotal: 300 });
    expect(listing.totalShifts).toBe(2);
  });

  it("counts one operation once when a record for it sits under two shifts, from the metadata alone", async () => {
    const kv = createMetadataKV();
    const env = makeEnv(kv);
    await updateShiftSummary(env, "shift-a", "topup", 500, { dedupeKey: "uid-1:topup:key-1" });
    // The stale-read case: the same record written under a second shift before
    // the first mark was visible there.
    const written = await kv.list({ prefix: "shift_op:shift-a:" });
    const recordName = written.keys[0]!.name.slice("shift_op:shift-a:".length);
    await kv.put(`shift_op:shift-b:${recordName}`, "value is never read", {
      metadata: { shiftId: "shift-b", action: "topup", amount: 500, ts: 2 },
    });
    const valueReads: string[] = [];
    const originalGet = kv.get.bind(kv);
    kv.get = (async (key: string) => {
      if (key.startsWith("shift_op:")) valueReads.push(key);
      return originalGet(key);
    }) as KVNamespace["get"];

    const listing = await listShiftSummariesWithStatus(env);

    expect(valueReads).toEqual([]);
    expect(listing.totals.topupCount).toBe(1);
    expect(listing.totals.topupTotal).toBe(500);
    // The second shift has nothing left to list.
    expect(listing.summaries.map((s) => s.shiftId)).toEqual(["shift-a"]);
  });
});

// A report must not answer zero totals, or "unknown shift", because the store
// failed to answer: the report readers throw and their handlers answer 500.
// Readers that only show a hint stay empty.
describe("a failed store read", () => {
  const down = {
    list: async () => {
      throw new Error("kv list failed");
    },
    get: async () => {
      throw new Error("kv get failed");
    },
  } as unknown as KVNamespace;
  const env = { UID_CONFIG: down, CARD_REPLAY: {} as DurableObjectNamespace } satisfies Env;

  it("throws for the report readers", async () => {
    await expect(listShiftSummariesWithStatus(env)).rejects.toThrow(/^kv (list|get) failed$/);
    await expect(getShiftSummaryWithStatus(env, "shift-1")).rejects.toThrow(/^kv (list|get) failed$/);
  });

  it("is empty for the readers that show a hint", async () => {
    expect(await listShiftSummaries(env)).toEqual([]);
    expect(await getShiftSummary(env, "shift-1")).toBeNull();
  });

  it("of a legacy summary fails the report: it is not taken for a malformed index", async () => {
    const kv = createMockKV();
    await kv.put("shifts:index", JSON.stringify([{ shiftId: "legacy-1", startedAt: 1 }]));
    const originalGet = kv.get.bind(kv);
    kv.get = (async (key: string) => {
      if (key === "shift:legacy-1") throw new Error("kv get failed");
      return originalGet(key);
    }) as KVNamespace["get"];
    await expect(listShiftSummariesWithStatus(makeEnv(kv))).rejects.toThrow("kv get failed");
  });
});

describe("updateShiftSummary", () => {
  let kv: KVNamespace;
  let env: Env;

  beforeEach(() => {
    kv = createMockKV();
    env = makeEnv(kv);
    vi.spyOn(logger, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes an immutable append-only record on first call", async () => {
    await updateShiftSummary(env, "shift-1", "topup", 1000);
    const listed = await kv.list({ prefix: "shift_op:" });
    expect(listed.keys).toHaveLength(1);
    const summary = await getShiftSummary(env, "shift-1");
    expect(summary).not.toBeNull();
    expect(summary!.shiftId).toBe("shift-1");
    expect(summary!.topupCount).toBe(1);
    expect(summary!.topupTotal).toBe(1000);
    expect(summary!.startedAt).toBeGreaterThan(0);
  });

  it("accumulates topup counters across multiple calls", async () => {
    await updateShiftSummary(env, "shift-1", "topup", 500);
    await updateShiftSummary(env, "shift-1", "topup", 300);
    const summary = await getShiftSummary(env, "shift-1");
    expect(summary!.topupCount).toBe(2);
    expect(summary!.topupTotal).toBe(800);
  });

  it("accumulates pos_charge counters", async () => {
    await updateShiftSummary(env, "shift-1", "pos_charge", 200);
    const summary = await getShiftSummary(env, "shift-1");
    expect(summary!.chargeCount).toBe(1);
    expect(summary!.chargeTotal).toBe(200);
  });

  it("accumulates refund counters", async () => {
    await updateShiftSummary(env, "shift-1", "refund", 100);
    const summary = await getShiftSummary(env, "shift-1");
    expect(summary!.refundCount).toBe(1);
    expect(summary!.refundTotal).toBe(100);
  });

  it("accumulates void counters", async () => {
    await updateShiftSummary(env, "shift-1", "void", 50);
    const summary = await getShiftSummary(env, "shift-1");
    expect(summary!.voidCount).toBe(1);
    expect(summary!.voidTotal).toBe(50);
  });

  it("accumulates all action types on same shift", async () => {
    await updateShiftSummary(env, "shift-1", "topup", 1000);
    await updateShiftSummary(env, "shift-1", "pos_charge", 300);
    await updateShiftSummary(env, "shift-1", "refund", 100);
    await updateShiftSummary(env, "shift-1", "void", 50);
    const summary = await getShiftSummary(env, "shift-1");
    expect(summary!.topupCount).toBe(1);
    expect(summary!.topupTotal).toBe(1000);
    expect(summary!.chargeCount).toBe(1);
    expect(summary!.chargeTotal).toBe(300);
    expect(summary!.refundCount).toBe(1);
    expect(summary!.refundTotal).toBe(100);
    expect(summary!.voidCount).toBe(1);
    expect(summary!.voidTotal).toBe(50);
  });

  it("ignores invalid actions", async () => {
    await updateShiftSummary(env, "shift-1", "invalid_action", 500);
    expect(await getShiftSummary(env, "shift-1")).toBeNull();
  });

  it("ignores zero amounts", async () => {
    await updateShiftSummary(env, "shift-1", "topup", 0);
    expect(await getShiftSummary(env, "shift-1")).toBeNull();
  });

  it("ignores negative amounts", async () => {
    await updateShiftSummary(env, "shift-1", "topup", -100);
    expect(await getShiftSummary(env, "shift-1")).toBeNull();
  });

  it("ignores empty shiftId", async () => {
    await updateShiftSummary(env, "", "topup", 1000);
    expect((await kv.list({ prefix: "shift_op:" })).keys).toHaveLength(0);
  });

  it("handles missing env gracefully (undefined)", async () => {
    await expect(updateShiftSummary(undefined, "shift-1", "topup", 1000)).resolves.toBeUndefined();
  });

  it("handles missing env.UID_CONFIG gracefully", async () => {
    const envNoKv = { CARD_REPLAY: {} as DurableObjectNamespace } as unknown as Env;
    await expect(updateShiftSummary(envNoKv, "shift-1", "topup", 1000)).resolves.toBeUndefined();
  });

  it("never duplicates a shift in listShiftSummaries across concurrent calls", async () => {
    await Promise.all([
      updateShiftSummary(env, "shift-1", "topup", 1000),
      updateShiftSummary(env, "shift-1", "pos_charge", 200),
      updateShiftSummary(env, "shift-1", "refund", 50),
      updateShiftSummary(env, "shift-1", "void", 25),
    ]);
    const list = await listShiftSummaries(env);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      shiftId: "shift-1",
      topupCount: 1,
      topupTotal: 1000,
      chargeCount: 1,
      chargeTotal: 200,
      refundCount: 1,
      refundTotal: 50,
      voidCount: 1,
      voidTotal: 25,
    });
  });

  it("updates lastActivity on subsequent calls", async () => {
    await updateShiftSummary(env, "shift-1", "topup", 1000);
    const s1 = (await getShiftSummary(env, "shift-1"))!;
    await updateShiftSummary(env, "shift-1", "pos_charge", 200);
    const s2 = (await getShiftSummary(env, "shift-1"))!;
    expect(s2.lastActivity).toBeGreaterThanOrEqual(s1.lastActivity);
  });
});

describe("getShiftSummary", () => {
  let kv: KVNamespace;
  let env: Env;

  beforeEach(() => {
    kv = createMockKV();
    env = makeEnv(kv);
  });

  it("returns null for non-existent shift", async () => {
    const result = await getShiftSummary(env, "nonexistent");
    expect(result).toBeNull();
  });

  it("returns correct summary after update", async () => {
    await updateShiftSummary(env, "shift-1", "topup", 500);
    const result = await getShiftSummary(env, "shift-1");
    expect(result).not.toBeNull();
    expect(result!.shiftId).toBe("shift-1");
    expect(result!.topupCount).toBe(1);
    expect(result!.topupTotal).toBe(500);
  });

  it("returns null for missing env", async () => {
    const result = await getShiftSummary(undefined, "shift-1");
    expect(result).toBeNull();
  });

  it("returns null for missing UID_CONFIG", async () => {
    const envNoKv = { CARD_REPLAY: {} as DurableObjectNamespace } as unknown as Env;
    const result = await getShiftSummary(envNoKv, "shift-1");
    expect(result).toBeNull();
  });

  it("isolates shiftIds that share a prefix or contain colons", async () => {
    await updateShiftSummary(env, "shift:a", "topup", 100);
    await updateShiftSummary(env, "shift:a:extra", "topup", 900);
    const a = await getShiftSummary(env, "shift:a");
    const extra = await getShiftSummary(env, "shift:a:extra");
    expect(a?.topupTotal).toBe(100);
    expect(extra?.topupTotal).toBe(900);
  });
});

describe("listShiftSummaries", () => {
  let kv: KVNamespace;
  let env: Env;

  beforeEach(() => {
    kv = createMockKV();
    env = makeEnv(kv);
  });

  it("returns empty array when no shifts", async () => {
    const result = await listShiftSummaries(env);
    expect(result).toEqual([]);
  });

  it("returns single shift", async () => {
    await updateShiftSummary(env, "shift-1", "topup", 1000);
    const result = await listShiftSummaries(env);
    expect(result).toHaveLength(1);
    expect(result[0]!.shiftId).toBe("shift-1");
  });

  it("returns shifts sorted by startedAt descending", async () => {
    await kv.put(
      "shift_op:shift-early:000000000001000-a",
      JSON.stringify({ shiftId: "shift-early", action: "topup", amount: 500, ts: 1000 }),
    );
    await kv.put(
      "shift_op:shift-late:000000000002000-b",
      JSON.stringify({ shiftId: "shift-late", action: "topup", amount: 1000, ts: 2000 }),
    );

    const result = await listShiftSummaries(env);
    expect(result).toHaveLength(2);
    expect(result[0]!.shiftId).toBe("shift-late");
    expect(result[1]!.shiftId).toBe("shift-early");
  });

  it("handles missing env gracefully", async () => {
    const result = await listShiftSummaries(undefined);
    expect(result).toEqual([]);
  });

  it("handles missing UID_CONFIG gracefully", async () => {
    const envNoKv = { CARD_REPLAY: {} as DurableObjectNamespace } as unknown as Env;
    const result = await listShiftSummaries(envNoKv);
    expect(result).toEqual([]);
  });

  it("merges legacy shift:<id> entries and skips missing or malformed entries", async () => {
    const legacy: ShiftSummary = {
      shiftId: "shift-legacy",
      startedAt: 1000,
      lastActivity: 1500,
      topupCount: 1,
      topupTotal: 400,
      chargeCount: 0,
      chargeTotal: 0,
      refundCount: 0,
      refundTotal: 0,
      voidCount: 0,
      voidTotal: 0,
    };
    await kv.put("shift:shift-legacy", JSON.stringify(legacy));
    await kv.put(
      "shifts:index",
      JSON.stringify([
        { shiftId: "shift-legacy", startedAt: 1000 },
        { shiftId: "shift-legacy", startedAt: 1001 },
        { shiftId: "shift-missing", startedAt: 2000 },
      ]),
    );
    await kv.put("shift_op:corrupt:1", "{not-json");
    await updateShiftSummary(env, "shift-legacy", "topup", 600);

    const result = await listShiftSummaries(env);
    expect(result).toHaveLength(1);
    expect(result[0]!.shiftId).toBe("shift-legacy");
    expect(result[0]!.topupCount).toBe(2);
    expect(result[0]!.topupTotal).toBe(1000);
  });
});

// The listing of shift records stops at a page bound. Before these tests the totals
// went missing silently (C2b review, finding 3).
describe("shift summary listing bound", () => {
  function neverComplete(kv: KVNamespace): { kv: KVNamespace; calls: () => number } {
    let calls = 0;
    const realList = kv.list.bind(kv);
    Object.assign(kv, {
      list: async (opts?: { prefix?: string; cursor?: string }) => {
        calls += 1;
        const page = await realList(opts as never);
        // KV never says the listing is complete: every page offers a next cursor.
        return { ...page, list_complete: false, cursor: `cursor-${calls}` };
      },
    });
    return { kv, calls: () => calls };
  }

  it("flags a listing that stopped at the page bound", async () => {
    const kv = createMockKV();
    await updateShiftSummary(makeEnv(kv), "shift-1", "topup", 100);
    const bounded = neverComplete(kv);

    const listing = await listShiftSummariesWithStatus(makeEnv(bounded.kv));

    expect(listing.truncated).toBe(true);
    expect(bounded.calls()).toBe(100);
    expect(listing.summaries.map((s) => s.shiftId)).toEqual(["shift-1"]);
    expect(listing.summaries[0]!.topupTotal).toBe(100);
  });

  it("a complete listing is not flagged", async () => {
    const env = makeEnv();
    await updateShiftSummary(env, "shift-1", "topup", 100);
    const listing = await listShiftSummariesWithStatus(env);
    expect(listing.truncated).toBe(false);
    expect(listing.summaries).toHaveLength(1);
    expect(await listShiftSummaries(env)).toHaveLength(1);
  });

  it("no binding: an empty listing that is not flagged", async () => {
    const listing = await listShiftSummariesWithStatus(undefined);
    expect(listing).toEqual({
      summaries: [],
      totalShifts: 0,
      truncated: false,
      totals: { topupCount: 0, topupTotal: 0, chargeCount: 0, chargeTotal: 0, refundCount: 0, refundTotal: 0, voidCount: 0, voidTotal: 0, outstandingBalance: 0, netCashIn: 0 },
    });
  });

  it("venue totals cover every shift; only the per-shift listing is capped, and that is not a truncation", async () => {
    const kv = createMockKV();
    const env = makeEnv(kv);
    for (let i = 0; i < 205; i++) {
      const shiftId = `shift-${String(i).padStart(3, "0")}`;
      const record = { shiftId, action: "topup", amount: 100, ts: 1000 + i };
      await kv.put(`shift_op:${shiftId}:000000000001000-${i}`, JSON.stringify(record), { metadata: record });
    }

    const listing = await listShiftSummariesWithStatus(env);

    // Before this the handlers added up the 200 listed rows, so five shifts
    // silently dropped out of the venue totals.
    expect(listing.summaries).toHaveLength(200);
    expect(listing.summaries[0]!.shiftId).toBe("shift-204");
    expect(listing.totalShifts).toBe(205);
    expect(listing.totals).toMatchObject({ topupCount: 205, topupTotal: 20500, chargeTotal: 0, refundTotal: 0, voidTotal: 0 });
    expect(listing.truncated).toBe(false);
  });

  it("a legacy index with more shifts than the listing cap contributes every shift to the totals", async () => {
    const kv = createMockKV();
    const env = makeEnv(kv);
    const index: Array<{ shiftId: string; startedAt: number }> = [];
    for (let i = 0; i < 205; i++) {
      const shiftId = `legacy-${String(i).padStart(3, "0")}`;
      const startedAt = 1000 + i;
      index.push({ shiftId, startedAt });
      await kv.put(`shift:${shiftId}`, JSON.stringify({ shiftId, startedAt, lastActivity: startedAt, topupCount: 1, topupTotal: 10 }));
    }
    await kv.put("shifts:index", JSON.stringify(index));

    const listing = await listShiftSummariesWithStatus(env);

    expect(listing.summaries).toHaveLength(200);
    expect(listing.totalShifts).toBe(205);
    expect(listing.totals.topupTotal).toBe(2050);
    expect(listing.truncated).toBe(false);
  });

  it("one operation protected by an idempotency key counts once, whichever shift answers its retry", async () => {
    const kv = createMockKV();
    const env = makeEnv(kv);
    // The retry reaches the Worker in another operator session (a new shift).
    await updateShiftSummary(env, "shift-a", "topup", 500, { dedupeKey: "uid-1:topup:key-1" });
    await updateShiftSummary(env, "shift-b", "topup", 500, { dedupeKey: "uid-1:topup:key-1" });

    const listing = await listShiftSummariesWithStatus(env);
    expect(listing.totals.topupTotal).toBe(500);
    expect(listing.totals.topupCount).toBe(1);
    expect((await getShiftSummary(env, "shift-a"))?.topupTotal).toBe(500);
    expect(await getShiftSummary(env, "shift-b")).toBeNull();
  });

  it("a shift id that happens to contain the letters of the mark is not mistaken for a keyed record", async () => {
    const kv = createMockKV();
    const env = makeEnv(kv);
    const shiftId = "shift-idem-1";
    const record = { shiftId, action: "topup", amount: 250, ts: 1000 };
    await kv.put(`shift_op:${shiftId}:000000000001000-1`, JSON.stringify(record), { metadata: record });

    const listing = await listShiftSummariesWithStatus(env);

    expect(listing.totals.topupTotal).toBe(250);
    expect((await getShiftSummary(env, shiftId))?.topupTotal).toBe(250);
  });

  it("counts the operation once when its mark cannot be written and the retry lands in the same shift", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const kv = createMockKV();
    const env = makeEnv(kv);
    const originalPut = kv.put.bind(kv);
    let markWrites = 0;
    kv.put = (async (key: string, value: string, options?: KVNamespacePutOptions) => {
      if (key.startsWith("shift_owned:") && markWrites++ === 0) throw new Error("kv put failed");
      return originalPut(key, value, options);
    }) as KVNamespace["put"];
    const keyed = { dedupeKey: "uid-1:topup:key-1" };

    await updateShiftSummary(env, "shift-a", "topup", 500, keyed);
    await updateShiftSummary(env, "shift-a", "topup", 500, keyed);

    expect(warn).toHaveBeenCalledWith("Failed to update shift summary", expect.objectContaining({ error: "kv put failed" }));
    expect((await getShiftSummaryWithStatus(env, "shift-a")).summary?.topupTotal).toBe(500);
    expect((await listShiftSummariesWithStatus(env)).totals.topupCount).toBe(1);
  });

  it("two records of shifts whose ids carry the mark's letters are two operations", async () => {
    const kv = createMockKV();
    const env = makeEnv(kv);
    const record = JSON.stringify({ shiftId: "a", action: "topup", amount: 100, ts: 1 });
    await kv.put("shift_op:shift-idem-a:idem-x:1", record);
    await kv.put("shift_op:shift-idem-b:idem-x:1", record);

    const listing = await listShiftSummariesWithStatus(env);

    expect(listing.totals.topupCount).toBe(2);
    expect(listing.totals.topupTotal).toBe(200);
  });

  it("a malformed legacy index is reported and does not hide the records beside it", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const kv = createMockKV();
    const env = makeEnv(kv);
    await kv.put("shifts:index", "{not json");
    await updateShiftSummary(env, "shift-a", "topup", 250);

    const listing = await listShiftSummariesWithStatus(env);

    expect(listing.totals.topupTotal).toBe(250);
    expect(warn).toHaveBeenCalledWith("Legacy shift index is malformed; its shifts are not in the totals");
  });

  it("the same operation recorded under two shifts (a stale read at another edge) is counted once in the venue totals", async () => {
    const kv = createMockKV();
    const env = makeEnv(kv);
    const opId = "ab".repeat(32);
    for (const shiftId of ["shift-a", "shift-b"]) {
      const record = { shiftId, action: "pos_charge", amount: 300, ts: 1000 };
      await kv.put(`shift_op:${shiftId}:idem-${opId}`, JSON.stringify(record), { metadata: record });
    }

    const listing = await listShiftSummariesWithStatus(env);

    expect(listing.totals.chargeTotal).toBe(300);
    expect(listing.totals.chargeCount).toBe(1);
  });

  it("deduplicates updateShiftSummary when the same dedupeKey is passed twice", async () => {
    const kv = createMockKV();
    const env = makeEnv(kv);
    await updateShiftSummary(env, "shift-idem", "topup", 500, { dedupeKey: "uid1:topup:key-1" });
    await updateShiftSummary(env, "shift-idem", "topup", 500, { dedupeKey: "uid1:topup:key-1" });
    await updateShiftSummary(env, "shift-idem", "topup", 500, { dedupeKey: "uid1:topup:key-2" });

    const summary = await getShiftSummary(env, "shift-idem");
    expect(summary?.topupCount).toBe(2);
    expect(summary?.topupTotal).toBe(1000);
  });
});
