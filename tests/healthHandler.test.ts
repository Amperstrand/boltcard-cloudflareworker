import { describe, it, expect, vi, afterEach } from "vitest";
import { handleHealthData } from "../handlers/healthHandler.js";
import { logger } from "../utils/logger.js";
import type { Env, SessionPayload } from "../types/core.js";
import { createMockKV } from "./testHelpers.js";
import { aggregateVenueTotals, type VenueTotals } from "../utils/shiftSummary.js";

const HOUR = 60 * 60 * 1000;

const session: SessionPayload = {
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 43200,
  shiftId: "test-shift-health",
};

function seededEnv(): Env {
  const now = Date.now();
  const cards: Record<string, string> = {
    "card_idx:04aaaaaaaaaaaa": JSON.stringify({ uid: "04aaaaaaaaaaaa", state: "active", balance: 500, updatedAt: now - 10 * 60 * 1000 }),
    "card_idx:04bbbbbbbbbbbb": JSON.stringify({ uid: "04bbbbbbbbbbbb", state: "active", balance: 100, updatedAt: now - 2 * HOUR }),
    "card_idx:04cccccccccccc": JSON.stringify({ uid: "04cccccccccccc", state: "terminated", balance: 9000, updatedAt: now - 10 * 24 * HOUR }),
  };
  for (let i = 0; i < 12; i++) {
    cards[`card_idx:04dd0000000${i.toString().padStart(2, "0")}`] = JSON.stringify({
      uid: `04dd0000000${i.toString().padStart(2, "0")}`,
      state: "active",
      balance: 50 + i,
      updatedAt: now - 3 * HOUR,
    });
  }
  cards["unrelated:noise"] = JSON.stringify({ foo: 1 });

  return {
    UID_CONFIG: createMockKV(cards),
    CARD_REPLAY: {} as DurableObjectNamespace,
    __TEST_OPERATOR_SESSION: session,
    WORKER_ENV: "test",
  } satisfies Env;
}

function authedRequest(): Request {
  return new Request("https://boltcardpoc.psbt.me/operator/health/data");
}

describe("handleHealthData", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects unauthenticated access", async () => {
    const env = {
      UID_CONFIG: createMockKV(),
      CARD_REPLAY: {} as DurableObjectNamespace,
      WORKER_ENV: "test",
    } satisfies Env;
    const resp = await handleHealthData(authedRequest(), env);
    expect([401, 302]).toContain(resp.status);
  });

  it("reports latency, seen buckets, and capped sorted top balances", async () => {
    // The empty Durable Object binding is the degraded case on purpose. The handler logs one error line for
    // it; that line reached every deploy log (the deploy job runs the unit tier), where it read like a
    // production fault. The test now takes the line and asserts it, so it stays out of the deploy log.
    const errorLog = vi.spyOn(logger, "error").mockImplementation(() => {});
    const resp = await handleHealthData(authedRequest(), seededEnv());
    expect(resp.status).toBe(200);
    const data = (await resp.json()) as {
      system: { kv: string; durableObject: string; overall: string };
      latency: { kvMs: number; doMs: number | null };
      seen: { last1h: number; last24h: number; last7d: number };
      topBalances: { uid: string; balance: number; state: string }[];
      cards: Record<string, number>;
    };

    expect(data.system.kv).toBe("ok");
    expect(data.system.durableObject).toBe("error");
    expect(data.system.overall).toBe("degraded");
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith("DO health check failed", expect.objectContaining({ error: expect.stringContaining("idFromName") }));
    expect(typeof data.latency.kvMs).toBe("number");
    expect(data.latency.kvMs).toBeGreaterThanOrEqual(0);

    expect(data.seen).toEqual({ last1h: 1, last24h: 14, last7d: 14 });

    expect(data.topBalances).toHaveLength(10);
    const balances = data.topBalances.map((c) => c.balance);
    expect(balances).toEqual([...balances].sort((a, b) => b - a));
    expect(balances[0]).toBe(9000);

    expect(data.cards.total).toBe(15);
    expect(data.cards.active).toBe(14);
    expect(data.cards.terminated).toBe(1);
  });

  // The health page's financial totals cover every shift, like the other
  // reports. They were the 200 listed rows added up.
  it("financial totals cover the shifts past the per-shift listing cap", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const env = seededEnv();
    const now = Date.now();
    for (let i = 0; i < 205; i++) {
      const shiftId = `health-shift-${String(i).padStart(3, "0")}`;
      const record = { shiftId, action: "topup", amount: 100, ts: now + i };
      await env.UID_CONFIG.put(`shift_op:${shiftId}:000000000001000-${i}`, JSON.stringify(record));
    }

    const resp = await handleHealthData(authedRequest(), env);

    expect(resp.status).toBe(200);
    const data = (await resp.json()) as { financials: { topupCount: number; topupTotal: number; netCashIn: number } };
    expect(data.financials.topupCount).toBe(205);
    expect(data.financials.topupTotal).toBe(20500);
    expect(data.financials.netCashIn).toBe(20500);
  });

  it("keeps answering, with zero financial totals, when the shift records cannot be read", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const env = seededEnv();
    const kv = env.UID_CONFIG;
    const record = { shiftId: "health-shift-read", action: "topup", amount: 100, ts: Date.now() };
    await kv.put("shift_op:health-shift-read:000000000001000-0", JSON.stringify(record), { metadata: record });
    const originalList = kv.list.bind(kv);
    kv.list = (async (options?: KVNamespaceListOptions) => {
      if (options?.prefix === "shift_op:") throw new Error("store down");
      return originalList(options);
    }) as KVNamespace["list"];

    const resp = await handleHealthData(authedRequest(), env);

    expect(resp.status).toBe(200);
    const data = (await resp.json()) as { financials: VenueTotals };
    expect(warn).toHaveBeenCalledWith("Failed to aggregate financial totals", { error: "store down" });
    expect(data.financials).toEqual(aggregateVenueTotals([]));
  });

  it("reports a working Durable Object as healthy when its binding answers", async () => {
    const errorLog = vi.spyOn(logger, "error").mockImplementation(() => {});
    const binding = {
      idFromName: () => "health-check-id",
      get: () => ({ fetch: async () => new Response("{}", { status: 200 }) }),
    } as unknown as DurableObjectNamespace;
    const resp = await handleHealthData(authedRequest(), { ...seededEnv(), CARD_REPLAY: binding });
    expect(resp.status).toBe(200);
    const data = (await resp.json()) as {
      system: { kv: string; durableObject: string; overall: string };
      latency: { doMs: number | null };
    };
    expect(data.system).toEqual({ kv: "ok", durableObject: "ok", overall: "healthy" });
    expect(typeof data.latency.doMs).toBe("number");
    expect(errorLog).not.toHaveBeenCalled();
  });
});
