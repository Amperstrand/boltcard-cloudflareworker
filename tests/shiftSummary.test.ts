import { describe, it, expect, beforeEach } from "vitest";
import {
  updateShiftSummary,
  getShiftSummary,
  listShiftSummaries,
  listShiftSummariesWithStatus,
  type ShiftSummary,
} from "../utils/shiftSummary.js";
import { createMockKV } from "./testHelpers.js";
import type { Env } from "../types/core.js";

function makeEnv(kv?: KVNamespace): Env {
  return {
    UID_CONFIG: kv ?? createMockKV(),
    CARD_REPLAY: {} as DurableObjectNamespace,
  } satisfies Env;
}

describe("updateShiftSummary", () => {
  let kv: KVNamespace;
  let env: Env;

  beforeEach(() => {
    kv = createMockKV();
    env = makeEnv(kv);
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
    expect(listing).toEqual({ summaries: [], truncated: false });
  });
});
