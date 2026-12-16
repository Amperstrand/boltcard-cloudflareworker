import { describe, it, expect, vi, afterEach } from "vitest";
import { handleHealthCards, handleHealthData, HEALTH_CARDS_PAGE_SIZE } from "../handlers/healthHandler.js";
import { logger } from "../utils/logger.js";
import type { Env, SessionPayload } from "../types/core.js";
import { createMockKV } from "./testHelpers.js";
import { aggregateVenueTotals, type VenueTotals } from "../utils/shiftSummary.js";
import { CARD_INDEX_PREFIX } from "../utils/cardIndex.js";

const HOUR = 60 * 60 * 1000;

const session: SessionPayload = {
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 43200,
  shiftId: "test-shift-health",
};

/**
 * A store whose listing pages, and whose reads, can be counted. The cursor is the index of the
 * first key of the next page.
 */
class PagedKV {
  readonly store = new Map<string, string>();
  readonly readKeys: string[] = [];
  listCalls = 0;
  listPrefixes: string[] = [];
  failList = false;
  private readonly unreadable = new Set<string>();
  private readonly vanished = new Set<string>();

  markUnreadable(key: string): void {
    this.unreadable.add(key);
  }

  /** Listed, as a store lists it, but gone by the time it is read. */
  markVanished(key: string): void {
    this.vanished.add(key);
  }

  async put(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }

  async get(key: string): Promise<string | null> {
    this.readKeys.push(key);
    if (this.unreadable.has(key)) throw new Error("store down");
    if (this.vanished.has(key)) return null;
    return this.store.get(key) ?? null;
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async list(options: { prefix?: string; limit?: number; cursor?: string } = {}): Promise<{
    keys: { name: string }[];
    list_complete: boolean;
    cursor: string;
  }> {
    this.listCalls += 1;
    this.listPrefixes.push(options.prefix ?? "");
    if (this.failList) throw new Error("store down");
    const keys = [...this.store.keys()].filter((key) => key.startsWith(options.prefix ?? "")).sort();
    const from = options.cursor ? Number(options.cursor) : 0;
    const page = keys.slice(from, from + (options.limit ?? 1000));
    const end = from + page.length;
    return {
      keys: page.map((name) => ({ name })),
      list_complete: end >= keys.length,
      cursor: end < keys.length ? String(end) : "",
    };
  }

  asNamespace(): KVNamespace {
    return this as unknown as KVNamespace;
  }
}

function cardJson(uid: string, state: string, balance: number, updatedAt: number): string {
  return JSON.stringify({ uid, state, balance, updatedAt });
}

function seededEnv(): Env {
  const now = Date.now();
  const cards: Record<string, string> = {
    "card_idx:04aaaaaaaaaaaa": cardJson("04aaaaaaaaaaaa", "active", 500, now - 10 * 60 * 1000),
    "card_idx:04bbbbbbbbbbbb": cardJson("04bbbbbbbbbbbb", "active", 100, now - 2 * HOUR),
    "card_idx:04cccccccccccc": cardJson("04cccccccccccc", "terminated", 9000, now - 10 * 24 * HOUR),
  };
  for (let i = 0; i < 12; i++) {
    cards[`card_idx:04dd0000000${i.toString().padStart(2, "0")}`] = cardJson(
      `04dd0000000${i.toString().padStart(2, "0")}`,
      "active",
      50 + i,
      now - 3 * HOUR,
    );
  }
  cards["unrelated:noise"] = JSON.stringify({ foo: 1 });

  return {
    UID_CONFIG: createMockKV(cards),
    CARD_REPLAY: {} as DurableObjectNamespace,
    __TEST_OPERATOR_SESSION: session,
    WORKER_ENV: "test",
  } satisfies Env;
}

function pagedEnv(kv: PagedKV): Env {
  return {
    UID_CONFIG: kv.asNamespace(),
    CARD_REPLAY: {} as DurableObjectNamespace,
    __TEST_OPERATOR_SESSION: session,
    WORKER_ENV: "test",
  } satisfies Env;
}

function seedFifteen(kv: PagedKV): void {
  const now = Date.now();
  kv.store.set(`${CARD_INDEX_PREFIX}04aaaaaaaaaaaa`, cardJson("04aaaaaaaaaaaa", "active", 500, now - 10 * 60 * 1000));
  kv.store.set(`${CARD_INDEX_PREFIX}04bbbbbbbbbbbb`, cardJson("04bbbbbbbbbbbb", "active", 100, now - 2 * HOUR));
  kv.store.set(`${CARD_INDEX_PREFIX}04cccccccccccc`, cardJson("04cccccccccccc", "terminated", 9000, now - 10 * 24 * HOUR));
  for (let i = 0; i < 12; i++) {
    const n = i.toString().padStart(2, "0");
    kv.store.set(`${CARD_INDEX_PREFIX}04dd0000000${n}`, cardJson(`04dd0000000${n}`, "active", 50 + i, now - 3 * HOUR));
  }
  kv.store.set("unrelated:noise", JSON.stringify({ foo: 1 }));
}

interface CardsPage {
  cards: Record<string, number>;
  seen: { last1h: number; last24h: number; last7d: number };
  topBalances: { uid: string; balance: number; state: string; updatedAt: number }[];
  nextCursor: string | null;
  read: { listed: number; unread: number };
}

async function fetchCards(kv: PagedKV, cursor?: string): Promise<{ status: number; body: CardsPage }> {
  const url = cursor === undefined ? "https://boltcardpoc.psbt.me/operator/health/cards" : `https://boltcardpoc.psbt.me/operator/health/cards?cursor=${encodeURIComponent(cursor)}`;
  const resp = await handleHealthCards(new Request(url), pagedEnv(kv));
  return { status: resp.status, body: (await resp.json()) as CardsPage };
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
    const resp = await handleHealthData(new Request("https://boltcardpoc.psbt.me/operator/health/data"), env);
    expect([401, 302]).toContain(resp.status);
  });

  it("answers system and latency, and reads no card", async () => {
    // The empty Durable Object binding is the degraded case on purpose. The handler logs one error line for
    // it; that line reached every deploy log (the deploy job runs the unit tier), where it read like a
    // production fault. The test now takes the line and asserts it, so it stays out of the deploy log.
    const errorLog = vi.spyOn(logger, "error").mockImplementation(() => {});
    // Every card is read with its own store read. On the public deployment that is about 8,000 reads
    // before the shift records, and the shift and audit reads that follow fail in the same invocation,
    // which the page then shows as zero activity (issue #168). The cards are counted by their own
    // request, one index page at a time (handleHealthCards), so this request reads none.
    const kv = new PagedKV();
    seedFifteen(kv);
    const resp = await handleHealthData(new Request("https://boltcardpoc.psbt.me/operator/health/data"), pagedEnv(kv));
    expect(resp.status).toBe(200);
    const data = (await resp.json()) as {
      system: { kv: string; durableObject: string; overall: string };
      latency: { kvMs: number; doMs: number | null };
      cards: unknown;
      cardsPath: string;
      seen?: unknown;
      topBalances?: unknown;
    };

    expect(data.system.kv).toBe("ok");
    expect(data.system.durableObject).toBe("error");
    expect(data.system.overall).toBe("degraded");
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith("DO health check failed", expect.objectContaining({ error: expect.stringContaining("idFromName") }));
    expect(typeof data.latency.kvMs).toBe("number");
    expect(data.latency.kvMs).toBeGreaterThanOrEqual(0);

    expect(kv.readKeys.filter((key) => key.startsWith(CARD_INDEX_PREFIX))).toEqual([]);
    expect(kv.listPrefixes).not.toContain(CARD_INDEX_PREFIX);

    // A consumer must not mistake an absent figure for a zero one.
    expect(data.cards).toBeNull();
    expect(data.cardsPath).toBe("/operator/health/cards");
    expect(data.seen).toBeUndefined();
    expect(data.topBalances).toBeUndefined();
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

    const resp = await handleHealthData(new Request("https://boltcardpoc.psbt.me/operator/health/data"), env);

    expect(resp.status).toBe(200);
    const data = (await resp.json()) as { financials: { topupCount: number; topupTotal: number; netCashIn: number } };
    expect(data.financials.topupCount).toBe(205);
    expect(data.financials.topupTotal).toBe(20500);
    expect(data.financials.netCashIn).toBe(20500);
  });

  it("keeps answering, with the financial totals absent, when the shift records cannot be read", async () => {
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

    const resp = await handleHealthData(new Request("https://boltcardpoc.psbt.me/operator/health/data"), env);

    expect(resp.status).toBe(200);
    const data = (await resp.json()) as { financials: VenueTotals | null; recentEvents: unknown[] | null };
    expect(warn).toHaveBeenCalledWith("Failed to aggregate financial totals", { error: "store down" });
    // Absent, not zero: a failed read must not read as a venue where nothing was ever paid in.
    expect(data.financials).toBeNull();
    expect(data.financials).not.toEqual(aggregateVenueTotals([]));
    // The recent events were read; there are none.
    expect(data.recentEvents).toEqual([]);
  });

  // A listed shift record that cannot be read is not dropped as if it were
  // absent: the totals were those of what was read, and nothing said so
  // (issue #204).
  it("keeps answering, with the financial totals absent, when the shift records are listed but none can be read", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const env = seededEnv();
    const kv = env.UID_CONFIG;
    const record = { shiftId: "health-shift-unread", action: "topup", amount: 100, ts: Date.now() };
    await kv.put("shift_op:health-shift-unread:000000000001000-0", JSON.stringify(record));
    const originalGet = kv.get.bind(kv) as (key: string) => Promise<string | null>;
    kv.get = (async (key: string) => (key.startsWith("shift_op:") ? null : originalGet(key))) as KVNamespace["get"];

    const resp = await handleHealthData(new Request("https://boltcardpoc.psbt.me/operator/health/data"), env);

    expect(resp.status).toBe(200);
    expect(warn).toHaveBeenCalledWith("Shift records are listed but none could be read", { listed: 1, missing: 1, malformed: 0, more: false });
    expect(warn).toHaveBeenCalledWith("Failed to aggregate financial totals", { error: "Shift records are listed but none could be read" });
    const data = (await resp.json()) as { financials: VenueTotals | null; recentEvents: unknown[] | null };
    expect(data.financials).toBeNull();
    expect(JSON.stringify(data)).not.toContain("none could be read");
    expect(data.recentEvents).toEqual([]);
  });

  it("keeps answering, with the financial totals absent, when some shift records cannot be read", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const env = seededEnv();
    const kv = env.UID_CONFIG;
    for (const shiftId of ["health-shift-read-a", "health-shift-read-b", "health-shift-unread"]) {
      const record = { shiftId, action: "topup", amount: 100, ts: Date.now() };
      await kv.put(`shift_op:${shiftId}:000000000001000-0`, JSON.stringify(record));
    }
    const originalGet = kv.get.bind(kv) as (key: string) => Promise<string | null>;
    kv.get = (async (key: string) => (key.includes("health-shift-unread") ? null : originalGet(key))) as KVNamespace["get"];

    const resp = await handleHealthData(new Request("https://boltcardpoc.psbt.me/operator/health/data"), env);

    expect(resp.status).toBe(200);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("Shift records are listed and some could not be read", { listed: 3, missing: 1, malformed: 0 });
    const data = (await resp.json()) as { financials: VenueTotals | null };
    // The two records that were read are not the venue's totals either.
    expect(data.financials).toBeNull();
  });

  it("keeps answering, with the financial totals absent, when the shift-record listing stopped at its page bound", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const env = seededEnv();
    const kv = env.UID_CONFIG;
    const record = { shiftId: "health-shift-cut", action: "topup", amount: 100, ts: Date.now() };
    await kv.put("shift_op:health-shift-cut:000000000001000-0", JSON.stringify(record), { metadata: record });
    const originalList = kv.list.bind(kv);
    let lists = 0;
    kv.list = (async (options?: KVNamespaceListOptions) => {
      if (options?.prefix !== "shift_op:") return originalList(options);
      lists += 1;
      const page = await originalList(options);
      return { ...page, list_complete: false, cursor: `c${lists}` };
    }) as KVNamespace["list"];

    const resp = await handleHealthData(new Request("https://boltcardpoc.psbt.me/operator/health/data"), env);

    expect(resp.status).toBe(200);
    expect(warn).toHaveBeenCalledWith(
      "Shift summary listing stopped before the store said it was complete; the totals are incomplete",
      { pages: 100, records: 1, reason: "page_bound" },
    );
    const data = (await resp.json()) as { financials: VenueTotals | null };
    expect(data.financials).toBeNull();
  });

  // A listing that read nothing is not an empty history (issue #201).
  it("keeps answering, with the recent events absent, when the audit listing goes on through empty pages", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const env = seededEnv();
    const kv = env.UID_CONFIG;
    const originalList = kv.list.bind(kv);
    let lists = 0;
    kv.list = (async (options?: KVNamespaceListOptions) => {
      if (options?.prefix !== "audit_log:") return originalList(options);
      lists += 1;
      return { keys: [], list_complete: false, cursor: "c" + lists } as unknown as Awaited<ReturnType<KVNamespace["list"]>>;
    }) as KVNamespace["list"];

    const resp = await handleHealthData(new Request("https://boltcardpoc.psbt.me/operator/health/data"), env);

    // A wide range that hides its first page is narrowed, not followed (issue #214). The ranges
    // nearer the clock hold nothing here, so the page is asked for again and followed, as a range
    // walked back to is; it stays empty, and the events stay unread. The whole prefix is asked once more than before, five in all.
    expect(lists).toBe(5);
    expect(warn).toHaveBeenCalledWith("Audit events are listed but none could be read", { listed: 0, missing: 0, malformed: 0, more: true });
    expect(warn).toHaveBeenCalledWith("Failed to list audit events", { error: "Audit events are listed but none could be read" });
    const data = (await resp.json()) as { financials: VenueTotals; recentEvents: unknown[] | null };
    expect(data.recentEvents).toBeNull();
    expect(JSON.stringify(data)).not.toContain("none could be read");
    expect(data.financials).toEqual(aggregateVenueTotals([]));
  });

  it("keeps answering, with the recent events absent, when the audit records are listed but none can be read", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const env = seededEnv();
    const kv = env.UID_CONFIG;
    await kv.put("audit_log:1000-aaaa", JSON.stringify({ id: "1000-aaaa", timestamp: 1000, action: "topup" }));
    const originalGet = kv.get.bind(kv) as (key: string) => Promise<string | null>;
    kv.get = (async (key: string) => (key.startsWith("audit_log:") ? null : originalGet(key))) as KVNamespace["get"];

    const resp = await handleHealthData(new Request("https://boltcardpoc.psbt.me/operator/health/data"), env);

    expect(resp.status).toBe(200);
    const data = (await resp.json()) as { financials: VenueTotals; recentEvents: unknown[] | null };
    expect(warn).toHaveBeenCalledWith("Audit events are listed but none could be read", { listed: 1, missing: 1, malformed: 0, more: false });
    expect(warn).toHaveBeenCalledWith("Failed to list audit events", { error: "Audit events are listed but none could be read" });
    expect(data.recentEvents).toBeNull();
    expect(JSON.stringify(data)).not.toContain("none could be read");
    expect(data.financials).toEqual(aggregateVenueTotals([]));
  });

  it("keeps answering, with the recent events absent, when the audit records cannot be read", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const env = seededEnv();
    const kv = env.UID_CONFIG;
    const originalList = kv.list.bind(kv);
    kv.list = (async (options?: KVNamespaceListOptions) => {
      if (options?.prefix === "audit_log:") throw new Error("store down");
      return originalList(options);
    }) as KVNamespace["list"];

    const resp = await handleHealthData(new Request("https://boltcardpoc.psbt.me/operator/health/data"), env);

    expect(resp.status).toBe(200);
    const data = (await resp.json()) as { financials: VenueTotals; recentEvents: unknown[] | null };
    expect(warn).toHaveBeenCalledWith("Failed to list audit events", { error: "store down" });
    expect(data.recentEvents).toBeNull();
    expect(data.financials).toEqual(aggregateVenueTotals([]));
  });

  // "Recent Activity" is the newest events, not the oldest surviving ones (issue #203).
  it("shows the ten newest audit events, newest first, whatever their dates", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const kv = new PagedKV();
    const env = {
      UID_CONFIG: kv.asNamespace(),
      CARD_REPLAY: {} as DurableObjectNamespace,
      __TEST_OPERATOR_SESSION: session,
      WORKER_ENV: "test",
    } satisfies Env;
    const day = 24 * HOUR;
    // The ten the public deployment showed on 2026-12-15: top-ups of 2026-10-18, with newer events behind them.
    const october = Date.UTC(2026, 9, 18, 12, 0, 0);
    for (let i = 0; i < 10; i++) {
      await kv.put(`audit_log:${october + i * day}-0000000${i}`, JSON.stringify({ id: `october-${i}`, timestamp: october + i * day, action: "topup" }));
    }
    const december = Date.UTC(2026, 11, 1, 8, 0, 0);
    for (let i = 0; i < 12; i++) {
      await kv.put(`audit_log:${december + i * day}-0000000${i}`, JSON.stringify({ id: `december-${i}`, timestamp: december + i * day, action: "pos_charge" }));
    }
    await kv.put("card_idx:04aaaaaaaaaaaa", cardJson("04aaaaaaaaaaaa", "active", 500, Date.now()));

    const resp = await handleHealthData(new Request("https://boltcardpoc.psbt.me/operator/health/data"), env);

    expect(resp.status).toBe(200);
    const data = (await resp.json()) as { recentEvents: { id: string; timestamp: number }[] | null };
    expect(data.recentEvents?.map((event) => event.id)).toEqual(
      Array.from({ length: 10 }, (_, k) => `december-${11 - k}`),
    );
    expect(warn).not.toHaveBeenCalledWith("Failed to list audit events", expect.anything());
  });

  it("reports a working Durable Object as healthy when its binding answers", async () => {
    const errorLog = vi.spyOn(logger, "error").mockImplementation(() => {});
    const binding = {
      idFromName: () => "health-check-id",
      get: () => ({ fetch: async () => new Response("{}", { status: 200 }) }),
    } as unknown as DurableObjectNamespace;
    const resp = await handleHealthData(new Request("https://boltcardpoc.psbt.me/operator/health/data"), {
      ...seededEnv(),
      CARD_REPLAY: binding,
    });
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

describe("handleHealthCards", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects unauthenticated access", async () => {
    const env = {
      UID_CONFIG: new PagedKV().asNamespace(),
      CARD_REPLAY: {} as DurableObjectNamespace,
      WORKER_ENV: "test",
    } satisfies Env;
    const resp = await handleHealthCards(new Request("https://boltcardpoc.psbt.me/operator/health/cards"), env);
    expect([401, 302]).toContain(resp.status);
  });

  it("counts the cards of one index page, with the seen windows and the top balances of that page", async () => {
    const kv = new PagedKV();
    seedFifteen(kv);

    const { status, body } = await fetchCards(kv);

    expect(status).toBe(200);
    expect(body.cards.total).toBe(15);
    expect(body.cards.active).toBe(14);
    expect(body.cards.terminated).toBe(1);
    expect(body.seen).toEqual({ last1h: 1, last24h: 14, last7d: 14 });
    expect(body.topBalances).toHaveLength(10);
    const balances = body.topBalances.map((c) => c.balance);
    expect(balances).toEqual([...balances].sort((a, b) => b - a));
    expect(balances[0]).toBe(9000);
    expect(body.nextCursor).toBeNull();
    expect(body.read).toEqual({ listed: 15, unread: 0 });
  });

  it("reads one page per request and names the next", async () => {
    const kv = new PagedKV();
    const now = Date.now();
    const total = HEALTH_CARDS_PAGE_SIZE * 2 + 500;
    for (let i = 0; i < total; i++) {
      const uid = i.toString(16).padStart(14, "0");
      kv.store.set(`${CARD_INDEX_PREFIX}${uid}`, cardJson(uid, "active", 1, now - 60 * 1000));
    }

    let counted = 0;
    let cursor: string | undefined;
    let requests = 0;
    for (;;) {
      kv.readKeys.length = 0;
      const { status, body } = await fetchCards(kv, cursor);
      expect(status).toBe(200);
      // One index page of reads per request, whatever the number of cards.
      expect(kv.readKeys.length).toBeLessThanOrEqual(HEALTH_CARDS_PAGE_SIZE);
      counted += body.cards.total ?? 0;
      requests += 1;
      if (body.nextCursor === null) break;
      expect(kv.readKeys.length).toBe(HEALTH_CARDS_PAGE_SIZE);
      cursor = body.nextCursor;
    }

    expect(requests).toBe(3);
    expect(counted).toBe(total);
  });

  it("counts a card whose read fails as unread, not as absent", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const kv = new PagedKV();
    seedFifteen(kv);
    kv.markUnreadable(`${CARD_INDEX_PREFIX}04aaaaaaaaaaaa`);

    const { status, body } = await fetchCards(kv);

    expect(status).toBe(200);
    expect(body.read).toEqual({ listed: 15, unread: 1 });
    expect(body.cards.total).toBe(14);
    // One line per page, with the counts: the public deployment has about eight pages, and the
    // per-card lines would be logged on every count.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("Health cards page: some cards could not be read", { listed: 15, unread: 1 });
  });

  it("counts a record that is not a card as unread, not as a card and not as a failed request", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const kv = new PagedKV();
    seedFifteen(kv);
    kv.store.set(`${CARD_INDEX_PREFIX}04eeeeeeeeeeee`, "{\"state\":");
    kv.store.set(`${CARD_INDEX_PREFIX}04ffffffffffe0`, "null");
    kv.store.set(`${CARD_INDEX_PREFIX}04ffffffffffe1`, JSON.stringify({ uid: "04ffffffffffe1" }));
    kv.store.set(`${CARD_INDEX_PREFIX}04ffffffffffe2`, JSON.stringify({ uid: "04ffffffffffe2", state: "active", updatedAt: "yesterday" }));
    kv.store.set(`${CARD_INDEX_PREFIX}04ffffffffffe3`, JSON.stringify({ uid: "04ffffffffffe3", state: "active", updatedAt: Date.now(), balance: "500" }));

    const { status, body } = await fetchCards(kv);

    expect(status).toBe(200);
    expect(body.read).toEqual({ listed: 20, unread: 5 });
    expect(body.cards.total).toBe(15);
    expect(body.cards.active).toBe(14);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("Health cards page: some cards could not be read", { listed: 20, unread: 5 });
    expect(JSON.stringify(body)).not.toContain("store down");
  });

  it("counts the seen windows by the age of the index record", async () => {
    const kv = new PagedKV();
    const now = Date.now();
    const ages = [30 * 60 * 1000, 2 * HOUR, 30 * HOUR, 8 * 24 * HOUR];
    ages.forEach((age, i) => {
      const uid = `04aa0000000${i}`;
      kv.store.set(`${CARD_INDEX_PREFIX}${uid}`, cardJson(uid, "active", 0, now - age));
    });

    const { body } = await fetchCards(kv);

    expect(body.cards.total).toBe(4);
    expect(body.seen).toEqual({ last1h: 1, last24h: 2, last7d: 3 });
  });

  it("fails the request when the page cannot be listed, instead of answering an empty page", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const kv = new PagedKV();
    seedFifteen(kv);
    kv.failList = true;

    const { status, body } = await fetchCards(kv);

    expect(status).toBe(500);
    expect(body.cards).toBeUndefined();
    // The store's own words stay in the log.
    expect(JSON.stringify(body)).not.toContain("store down");
  });

  it("answers an empty page for a cursor the store does not know", async () => {
    const kv = new PagedKV();
    seedFifteen(kv);

    const { status, body } = await fetchCards(kv, "999");

    expect(status).toBe(200);
    expect(body.read).toEqual({ listed: 0, unread: 0 });
    expect(body.cards.total).toBe(0);
    expect(body.nextCursor).toBeNull();
    expect(kv.readKeys).toEqual([]);
  });

  it("counts a record that is gone between the listing and the read as nothing", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const kv = new PagedKV();
    seedFifteen(kv);
    kv.markVanished(`${CARD_INDEX_PREFIX}04aaaaaaaaaaaa`);

    const { status, body } = await fetchCards(kv);

    expect(status).toBe(200);
    expect(body.read).toEqual({ listed: 15, unread: 0 });
    expect(body.cards.total).toBe(14);
    expect(warn).not.toHaveBeenCalled();
  });

  it("refuses a cursor that is empty or too long", async () => {
    const kv = new PagedKV();
    seedFifteen(kv);
    const env = pagedEnv(kv);
    const empty = await handleHealthCards(new Request("https://boltcardpoc.psbt.me/operator/health/cards?cursor="), env);
    expect(empty.status).toBe(400);
    const long = await handleHealthCards(new Request(`https://boltcardpoc.psbt.me/operator/health/cards?cursor=${"a".repeat(513)}`), env);
    expect(long.status).toBe(400);
    expect(kv.listCalls).toBe(0);
  });
});
