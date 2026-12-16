// "Recent Activity" on the health page is the newest audit events. The store lists a prefix from its
// oldest key and has no way back from the end, so the newest are found by a bounded search over the
// key space (utils/kvNewest.ts). These cases hold that search to a store that lists in order and pages
// like the real one, and the reader to the rule a report follows when the store cannot be read (issue #203).

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { listNewestAuditEvents } from "../utils/auditLog.js";
import { newestKeyNames, type KeyShape } from "../utils/kvNewest.js";
import { AUDIT_NEWEST_MAX_LISTINGS } from "../utils/constants.js";
import { logger } from "../utils/logger.js";

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const PREFIX = "audit_log:";
const HEX = "0123456789abcdef";

/** An audit key after its prefix: thirteen digits of milliseconds, a hyphen, eight hex characters. */
const SHAPE: KeyShape = {
  timestampDigits: 13,
  emptyPageSteps: 3,
  pageSize: 1000,
};

/** A store that lists in order and pages, as the real one does: the cursor is the index of the first key of the next page. */
class OrderedKV {
  readonly store = new Map<string, string>();
  listings = 0;
  readonly scopes: string[] = [];
  /** Ranges whose listing answers an empty page that says there is more, as a store in a bad state can. */
  readonly hiding = new Set<string>();
  /** Pages a listing answers empty while saying there is more, by range and cursor; `*@cursor` for every range. */
  readonly hidingPages = new Set<string>();
  /** Pages a listing with a cursor answers empty and complete, as when the keys from it on expired; `*@cursor` for every range. */
  readonly expiringPages = new Set<string>();
  private readonly unreadable = new Set<string>();
  failReads = false;

  markUnreadable(key: string): void {
    this.unreadable.add(key);
  }

  async put(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }

  async get(key: string): Promise<string | null> {
    if (this.failReads) throw new Error("store down");
    if (this.unreadable.has(key)) return null;
    return this.store.get(key) ?? null;
  }

  async list(options: { prefix?: string; limit?: number; cursor?: string } = {}): Promise<{
    keys: { name: string }[];
    list_complete: boolean;
    cursor: string;
  }> {
    this.listings += 1;
    this.scopes.push(options.prefix ?? "");
    if (this.hiding.has(options.prefix ?? "") || this.hidingPages.has(`${options.prefix ?? ""}@${options.cursor ?? ""}`) || this.hidingPages.has(`*@${options.cursor ?? ""}`)) {
      return { keys: [], list_complete: false, cursor: "hide" };
    }
    if (options.cursor !== undefined && (this.expiringPages.has(`${options.prefix ?? ""}@${options.cursor}`) || this.expiringPages.has(`*@${options.cursor}`))) {
      return { keys: [], list_complete: true, cursor: "" };
    }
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

  namespace(): KVNamespace {
    return this as unknown as KVNamespace;
  }
}

/** A small deterministic generator, so that a failing store can be named by its seed. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomId(random: () => number): string {
  let id = "";
  for (let i = 0; i < 8; i++) id += HEX[Math.floor(random() * 16)];
  return id;
}

async function putEvent(kv: OrderedKV, at: number, random: () => number, action = "topup"): Promise<string> {
  const key = `${PREFIX}${at}-${randomId(random)}`;
  await kv.put(key, JSON.stringify({ id: String(at), timestamp: at, action }));
  return key;
}

/** `count` events: most spread over the ninety days an event lives, the rest in tight clusters, and keys of other kinds between them. */
async function seedStore(kv: OrderedKV, seed: number, count: number): Promise<string[]> {
  const random = generator(seed);
  const centers = Array.from({ length: 30 }, () => NOW - Math.floor(random() * 90 * DAY));
  for (let i = 0; i < count; i++) {
    const clustered = random() < 0.2;
    const at = clustered ? centers[Math.floor(random() * centers.length)]! + Math.floor(random() * 2000) : NOW - Math.floor(random() * 90 * DAY);
    await putEvent(kv, at, random);
  }
  const others = Math.floor(random() * 200);
  for (let i = 0; i < others; i++) {
    await kv.put(`${random() < 0.5 ? "card_idx:" : "audit_logs:"}${randomId(random)}`, "{}");
  }
  return [...kv.store.keys()].filter((key) => key.startsWith(PREFIX)).sort();
}

/** `count` events between `from` and `to` before the clock, spread evenly. */
async function seedSpan(kv: OrderedKV, seed: number, count: number, from: number, to: number): Promise<string[]> {
  const random = generator(seed);
  const keys = [];
  for (let i = 0; i < count; i++) keys.push(await putEvent(kv, NOW - from - Math.floor(random() * (to - from)), random));
  return keys.sort();
}

const hex = (i: number) => i.toString(16).padStart(8, "0");
/** The start of the aligned range of `size` milliseconds that holds `at`. */
const rangeStart = (at: number, size: number) => Math.floor(at / size) * size;

const newestIn = (kv: KVNamespace, shape: KeyShape = SHAPE, want = 10, maxListings = AUDIT_NEWEST_MAX_LISTINGS) =>
  newestKeyNames(kv, PREFIX, want, maxListings, String(NOW), shape);
const newest = (kv: OrderedKV, shape: KeyShape = SHAPE, want = 10, maxListings = AUDIT_NEWEST_MAX_LISTINGS) =>
  newestIn(kv.namespace(), shape, want, maxListings);

/** The store, where the first listing of each of `scopes` shows an empty page that says there is more, once. */
function emptyOnce(kv: OrderedKV, ...scopes: string[]): KVNamespace {
  const once = new Set(scopes);
  return {
    list: async (options: { prefix?: string; limit?: number; cursor?: string } = {}) => {
      if (options.cursor === undefined && once.delete(options.prefix ?? "")) {
        kv.listings += 1;
        kv.scopes.push(options.prefix ?? "");
        return { keys: [], list_complete: false, cursor: "0" };
      }
      return kv.list(options);
    },
  } as unknown as KVNamespace;
}

function envWith(kv: OrderedKV): Parameters<typeof listNewestAuditEvents>[0] {
  return { UID_CONFIG: kv.namespace() } as unknown as Parameters<typeof listNewestAuditEvents>[0];
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("newestKeyNames: the last keys of a prefix, without walking from the first", () => {
  it("answers nothing for an empty store, in one listing", async () => {
    const kv = new OrderedKV();
    await kv.put("card_idx:04aaaaaaaaaaaa", "{}");
    expect(await newest(kv)).toEqual({ names: [], listings: 1, exhausted: false, hidden: false });
  });

  it("answers a store that fits in one page in one listing: its last keys", async () => {
    const kv = new OrderedKV();
    const all = await seedStore(kv, 7, 300);
    const found = await newest(kv);
    expect(found.names).toEqual(all.slice(-10));
    expect(found.listings).toBe(1);
    expect(found.exhausted).toBe(false);
  });

  it("answers the last keys of a store too large for one page, without listing a range twice", async () => {
    const kv = new OrderedKV();
    const all = await seedStore(kv, 11, 2500);
    const found = await newest(kv);
    expect(found.names).toEqual(all.slice(-10));
    expect(found.exhausted).toBe(false);
    expect(found.listings).toBeLessThan(AUDIT_NEWEST_MAX_LISTINGS);
    expect(new Set(kv.scopes).size).toBe(kv.scopes.length);
  });

  it("finds them when the last ten days hold more than a page", async () => {
    const kv = new OrderedKV();
    const all = await seedSpan(kv, 21, 1500, 0, 10 * DAY);
    const found = await newest(kv);
    expect(found.names).toEqual(all.slice(-10));
    expect(found.exhausted).toBe(false);
  });

  it("finds them among thousands that share one millisecond", async () => {
    const kv = new OrderedKV();
    const random = generator(5);
    const all = [];
    for (let i = 0; i < 3000; i++) all.push(await putEvent(kv, NOW - 3 * DAY, random));
    const found = await newest(kv);
    expect(found.names).toEqual(all.sort().slice(-10));
    expect(found.exhausted).toBe(false);
  });

  it("reads a full range in order to its end, whatever its keys look like: three thousand in one millisecond, in eleven listings", async () => {
    const kv = new OrderedKV();
    const all = [];
    const random = generator(5);
    for (let i = 0; i < 3000; i++) all.push(await putEvent(kv, NOW - 3 * DAY, random, i % 2 ? "topup" : "pos_charge"));
    const found = await newest(kv);
    expect(found.names).toEqual(all.sort().slice(-10));
    expect(found.listings).toBe(11);
  });

  // The reviewer's repros: stores where an earlier search answered older events as the newest, without a flag.
  const truthOf = (kv: OrderedKV) => [...kv.store.keys()].filter((key) => key.startsWith(PREFIX) && key.slice(PREFIX.length, PREFIX.length + 13) <= String(NOW)).sort().slice(-10);
  it("answers the events after a burst, when the burst fills more than a page inside one range", async () => {
    const kv = new OrderedKV();
    const t0 = rangeStart(NOW - 2 * DAY, 10 ** 7);
    for (let i = 0; i < 1500; i++) await putEvent(kv, t0 + 60000 + ((i * 7919) % 60000), () => 0.5);
    for (let i = 0; i < 15; i++) await putEvent(kv, t0 + 2 * 10 ** 6 + i * 10 ** 5, () => 0.5);
    const found = await newest(kv);
    expect(found.exhausted).toBe(false);
    expect(found.names).toEqual(truthOf(kv));
    expect(found.listings).toBe(9);
  });

  it("answers the events after a page that holds just over a thousand keys of one millisecond", async () => {
    const kv = new OrderedKV();
    const x = rangeStart(NOW - 3 * DAY, 10);
    for (let i = 0; i < 999; i++) await kv.put(`${PREFIX}${x + 6}-${hex(i)}`, "{}");
    await kv.put(`${PREFIX}${x + 9}-a0000000`, "{}");
    await kv.put(`${PREFIX}${x + 9}-a0000001`, "{}");
    for (let i = 0; i < 40; i++) await kv.put(`${PREFIX}${NOW - 20 * DAY - i * 1000}-b${i.toString(16).padStart(7, "0")}`, "{}");
    const found = await newest(kv);
    expect(found.exhausted).toBe(false);
    expect(found.names).toEqual(truthOf(kv));
  });

  it("answers the events after five pages of one millisecond and the two after it", async () => {
    const kv = new OrderedKV();
    const x = rangeStart(NOW - DAY, 10 ** 4) + 2000;
    for (let i = 0; i < 5100; i++) await kv.put(`${PREFIX}${x}-${hex(i)}`, "{}");
    for (let i = 0; i < 900; i++) await kv.put(`${PREFIX}${x + 1 + (i % 2)}-b${i.toString(16).padStart(7, "0")}`, "{}");
    const found = await newest(kv);
    expect(found.exhausted).toBe(false);
    expect(found.names).toEqual(truthOf(kv));
  });

  it("gives a key dated beyond the clock no place among the newest", async () => {
    const kv = new OrderedKV();
    for (let i = 0; i < 3000; i++) await putEvent(kv, NOW - 1000 - i * 28000, () => 0.5);
    await kv.put(`${PREFIX}${NOW + 1}-ffffffff`, "{}");
    const found = await newest(kv);
    expect(found.names).toEqual(truthOf(kv));
    expect(found.names).toHaveLength(10);
  });

  it("answers keys whose characters lie outside the positions' alphabets", async () => {
    const kv = new OrderedKV();
    const x = rangeStart(NOW - 3600_000, 10);
    for (let i = 0; i < 1000; i++) await kv.put(`${PREFIX}${x}-0${i.toString(16).padStart(7, "0")}`, "{}");
    for (let i = 0; i < 200; i++) await kv.put(`${PREFIX}${x}-Z${i.toString(16).padStart(7, "0")}`, "{}");
    const found = await newest(kv, SHAPE, 10, 1000);
    expect(found.names).toEqual(truthOf(kv));
  });

  it("spends one listing on a few hundred events and six on forty-five thousand spread over ninety days", async () => {
    const few = new OrderedKV();
    for (let i = 0; i < 300; i++) await putEvent(few, NOW - 1000 - i * Math.floor((60 * DAY) / 300), () => 0.5);
    expect((await newest(few)).listings).toBe(1);
    const many = new OrderedKV();
    for (let i = 0; i < 45000; i++) await many.put(`${PREFIX}${NOW - 1000 - i * Math.floor((90 * DAY) / 45000) + ((i * 7919) % 1727)}-${hex(i)}`, "{}");
    const found = await newest(many);
    expect(found.names).toEqual(truthOf(many));
    expect(found.listings).toBe(6);
  });

  it("says it was cut short when the budget ends on the walk back, and answers nothing", async () => {
    const kv = new OrderedKV();
    const size = 10 ** 7;
    const x = rangeStart(NOW - 40 * DAY, size);
    for (let i = 0; i < 1200; i++) await kv.put(`${PREFIX}${x + ((i * 7919) % size)}-${hex(i)}`, "{}");
    const found = await newest(kv, SHAPE, 10, 6);
    expect(found.exhausted).toBe(true);
    expect(found.names).toEqual([]);
    expect(found.listings).toBe(6);
  });

  it("answers the newest of the keys left when a range read in order ends early: the rest expired", async () => {
    const kv = new OrderedKV();
    const x = rangeStart(NOW - 2 * DAY, 10);
    for (let i = 0; i < 3000; i++) await kv.put(`${PREFIX}${x}-${hex(i)}`, "{}");
    kv.expiringPages.add("*@1000");
    const found = await newest(kv);
    expect(found.exhausted).toBe(false);
    expect(found.hidden).toBe(false);
    expect(found.listings).toBeLessThan(AUDIT_NEWEST_MAX_LISTINGS);
    expect(found.names).toEqual(Array.from({ length: 10 }, (_, j) => `${PREFIX}${x}-${hex(990 + j)}`));
  });

  it("counts a key dated at the clock itself on time", async () => {
    const kv = new OrderedKV();
    for (let i = 1; i <= 12; i++) await kv.put(`${PREFIX}${NOW - i * 1000}-${hex(i)}`, "{}");
    await kv.put(`${PREFIX}${NOW}-eeeeeeee`, "{}");
    const found = await newest(kv);
    expect(found.names).toHaveLength(10);
    expect(found.names[9]).toBe(`${PREFIX}${NOW}-eeeeeeee`);
  });

  it("is cut short, and says so, when forty-five thousand events lie within one range", async () => {
    const kv = new OrderedKV();
    for (let i = 0; i < 45000; i++) await kv.put(`${PREFIX}${NOW - 1000 - ((i * 7919) % 200000)}-${hex(i)}`, "{}");
    const found = await newest(kv);
    expect(found.exhausted).toBe(true);
    expect(found.listings).toBe(AUDIT_NEWEST_MAX_LISTINGS);
    // What was found is kept, the newest of what was seen; that it is not known to be the newest is the flag.
    expect(found.names.length).toBeLessThanOrEqual(10);
    expect(found.names.every((name) => kv.store.has(name))).toBe(true);
  });

  it("finds them in a burst that lies in the middle of its range, where walking from either end is long", async () => {
    const kv = new OrderedKV();
    const random = generator(8);
    const all = [];
    for (let i = 0; i < 3000; i++) all.push(await putEvent(kv, NOW - 3 * DAY - 7 * 60 * 1000 + Math.floor(random() * 60_000), random));
    const found = await newest(kv);
    expect(found.names).toEqual(all.sort().slice(-10));
    expect(found.exhausted).toBe(false);
    expect(found.listings).toBeLessThanOrEqual(AUDIT_NEWEST_MAX_LISTINGS);
  });

  it("finds them when everything happened two months ago and nothing since", async () => {
    const kv = new OrderedKV();
    const all = await seedSpan(kv, 31, 1200, 60 * DAY, 61 * DAY);
    const found = await newest(kv);
    expect(found.names).toEqual(all.slice(-10));
    expect(found.exhausted).toBe(false);
  });

  it("does not answer a key dated beyond the clock, and does not look for one", async () => {
    const kv = new OrderedKV();
    await kv.put(`${PREFIX}${NOW - 1000}-00000001`, "{}");
    await kv.put(`${PREFIX}${NOW - 2000}-00000002`, "{}");
    await kv.put("audit_log:9999999999999-ffffffff", "{}");
    const found = await newest(kv);
    expect(found.names).toEqual([`${PREFIX}${NOW - 2000}-00000002`, `${PREFIX}${NOW - 1000}-00000001`]);
  });

  it("is cut short by its budget, and says so, with the newest it had found", async () => {
    const kv = new OrderedKV();
    const all = await seedStore(kv, 11, 2500);
    const found = await newest(kv, SHAPE, 10, 4);
    expect(found.exhausted).toBe(true);
    expect(found.listings).toBe(4);
    expect(found.names.length).toBeLessThan(10);
    if (found.names.length > 0) expect(found.names).toEqual(all.slice(-found.names.length));
  });

  it("follows a page that shows no key while saying there are more", async () => {
    const kv = new OrderedKV();
    const all = await seedStore(kv, 3, 40);
    let first = true;
    const stepping = {
      list: async (options: { prefix?: string; limit?: number; cursor?: string }) => {
        if (first && options.cursor === undefined) {
          first = false;
          return { keys: [], list_complete: false, cursor: "0" };
        }
        return kv.list(options);
      },
    };
    const found = await newestKeyNames(stepping as unknown as KVNamespace, PREFIX, 10, AUDIT_NEWEST_MAX_LISTINGS, String(NOW), SHAPE);
    expect(found.names).toEqual(all.slice(-10));
    expect(found.listings).toBe(2);
    expect(found.hidden).toBe(false);
  });

  it("says a range is hidden when its pages stay empty while saying there is more", async () => {
    let listings = 0;
    const hiding = {
      list: async () => {
        listings += 1;
        return { keys: [], list_complete: false, cursor: String(listings) };
      },
    };
    const found = await newestKeyNames(hiding as unknown as KVNamespace, PREFIX, 10, AUDIT_NEWEST_MAX_LISTINGS, String(NOW), SHAPE);
    // Twelve wide ranges at one listing each, then the clock's own, stepped as ever (issue #214).
    expect(found).toEqual({ names: [], listings: 16, exhausted: false, hidden: true });
  });

  // A wide range is asked only to find where to start, and its first page holds the oldest keys: a
  // hidden page there moves the search on to the next narrower range. Only a hidden range that may
  // hold the newest stops it (issue #214).
  it("answers the newest when only the whole prefix hides its first page, one listing more than a healthy store", async () => {
    for (const seed of [3, 5, 8]) {
      const kv = new OrderedKV();
      const all = await seedStore(kv, seed, 40);
      kv.hiding.add(PREFIX);
      const healthy = new OrderedKV();
      await seedStore(healthy, seed, 40);

      const found = await newest(kv);
      const cost = await newest(healthy);

      expect(found.names, `seed ${seed}`).toEqual(all.slice(-10));
      expect(found.hidden, `seed ${seed}`).toBe(false);
      expect(found.exhausted, `seed ${seed}`).toBe(false);
      expect(found.listings, `seed ${seed}`).toBe(cost.listings + 1);
    }
  });

  it("answers forty-five thousand events' newest, in a healthy store's six listings, when the whole prefix hides", async () => {
    const seedMany = async (kv: OrderedKV) => {
      for (let i = 0; i < 45000; i++) await kv.put(`${PREFIX}${NOW - 1000 - i * Math.floor((90 * DAY) / 45000) + ((i * 7919) % 1727)}-${hex(i)}`, "{}");
    };
    const kv = new OrderedKV();
    await seedMany(kv);
    const healthy = new OrderedKV();
    await seedMany(healthy);
    kv.hiding.add(PREFIX);

    const found = await newest(kv);

    expect(found.names).toEqual(truthOf(healthy));
    expect(found.hidden).toBe(false);
    expect(found.listings).toBe(6);
  });

  it("on three hundred stores whose whole prefix hides, answers exactly the newest keys", async () => {
    for (let seed = 1; seed <= 300; seed++) {
      const kv = new OrderedKV();
      const count = Math.floor(generator(seed * 7919)() * 3000);
      await seedStore(kv, seed, count);
      kv.hiding.add(PREFIX);

      const found = await newest(kv);

      expect(found.names, `seed ${seed}`).toEqual(truthOf(kv));
      expect(found.hidden, `seed ${seed}`).toBe(false);
      expect(found.exhausted, `seed ${seed}`).toBe(false);
      expect(found.listings, `seed ${seed}`).toBeLessThanOrEqual(AUDIT_NEWEST_MAX_LISTINGS);
    }
  });

  it("still stops at a hidden range it walks back into, after a wide one was passed", async () => {
    const kv = new OrderedKV();
    const range = rangeStart(NOW, 10 ** 8);
    for (let i = 0; i < 3; i++) await putEvent(kv, NOW - 1000 - i * 1000, () => 0.5);
    for (let i = 0; i < 1200; i++) await putEvent(kv, range - 10 ** 8 + ((i * 7919) % (10 ** 8 - 1000)), () => 0.5);
    for (let i = 0; i < 7; i++) await putEvent(kv, range - 2 * 10 ** 8 + 5000 + i * 1000, () => 0.5);
    kv.hiding.add(PREFIX);
    kv.hiding.add(PREFIX + String(range - 10 ** 8).slice(0, 5));

    const found = await newest(kv, SHAPE, 10, 1000);

    expect(found.hidden).toBe(true);
    expect(found.names).toHaveLength(3);
  });

  it("still stops when the clock's own range hides, in sixteen listings", async () => {
    const kv = new OrderedKV();
    // More than a page inside the clock's hundred milliseconds, dated beyond the clock: the search
    // narrows from the widest range down to the clock's own ten.
    const x = rangeStart(NOW, 100);
    for (let i = 0; i < 1200; i++) await kv.put(`${PREFIX}${x + (i % 100)}-${hex(i)}`, "{}");
    kv.hiding.add(PREFIX + String(NOW).slice(0, 12));

    const found = await newest(kv);

    expect(found).toEqual({ names: [], listings: 16, exhausted: false, hidden: true });
  });

  it("a hiding whole prefix with fewer keys than are wanted is hidden, not a short history", async () => {
    const kv = new OrderedKV();
    const all: string[] = [];
    for (let i = 0; i < 3; i++) all.push(await putEvent(kv, NOW - 1000 - i * 1000, () => 0.5));
    kv.hiding.add(PREFIX);

    const found = await newest(kv);

    expect(found.names).toEqual(all.sort());
    expect(found.hidden).toBe(true);
  });

  it("hides behind a whole prefix that stays empty until the ranges read hold as many keys as are wanted", async () => {
    for (let count = 0; count <= 12; count++) {
      const kv = new OrderedKV();
      const random = generator(11);
      const all: string[] = [];
      for (let i = 0; i < count; i++) all.push(await putEvent(kv, NOW - 1000 - i * 1000, random));
      kv.hiding.add(PREFIX);

      const found = await newest(kv);

      // Up to nine: the page is asked for again and followed, four listings, and stays empty.
      expect(found.hidden, `${count} keys`).toBe(count < 10);
      expect(found.exhausted, `${count} keys`).toBe(false);
      expect(found.names, `${count} keys`).toEqual(all.sort().slice(-10));
      expect(found.listings, `${count} keys`).toBe(count < 10 ? 7 : 2);
    }
  });

  it("asks again for each wide page that showed nothing, when fewer keys than are wanted were found", async () => {
    const kv = new OrderedKV();
    const all: string[] = [];
    for (let i = 0; i < 3; i++) all.push(await putEvent(kv, NOW - 1000 - i * 1000, () => 0.5));
    // The widest range and the clock's first digit each show an empty page once.

    const found = await newestIn(emptyOnce(kv, PREFIX, PREFIX + "1"));

    // Asked once each, then asked again, once each; the seven empty two-digit ranges before the
    // clock's lie between.
    expect(found).toEqual({ names: all.sort(), listings: 12, exhausted: false, hidden: false });
    expect(kv.scopes.filter((scope) => scope === PREFIX)).toHaveLength(2);
    expect(kv.scopes.filter((scope) => scope === PREFIX + "1")).toHaveLength(2);
  });

  it("answers a small store whose whole-prefix listing showed an empty page once, as before", async () => {
    for (const count of [1, 3, 9, 10]) {
      const kv = new OrderedKV();
      const random = generator(13);
      const all: string[] = [];
      for (let i = 0; i < count; i++) all.push(await putEvent(kv, NOW - 1000 - i * 1000, random));
      const found = await newestIn(emptyOnce(kv, PREFIX));

      expect(found.names, `${count} keys`).toEqual(all.sort().slice(-10));
      expect(found.hidden, `${count} keys`).toBe(false);
      // Ten keys are enough: the page is not asked for again. Fewer: it is, and shows its keys.
      expect(found.listings, `${count} keys`).toBe(count < 10 ? 4 : 2);
    }
  });

  it("says it was cut short when the budget ends while a hidden wide page is asked for again", async () => {
    const kv = new OrderedKV();
    const all: string[] = [];
    for (let i = 0; i < 3; i++) all.push(await putEvent(kv, NOW - 1000 - i * 1000, () => 0.5));
    kv.hiding.add(PREFIX);

    const found = await newest(kv, SHAPE, 10, 5);

    // Three listings to find the three keys; the second ask of the whole prefix gets two.
    expect(found).toEqual({ names: all.sort(), listings: 5, exhausted: true, hidden: false });
  });

  it("counts only keys dated no later than the clock toward passing a hidden wide range", async () => {
    const kv = new OrderedKV();
    const onTime: string[] = [];
    for (let i = 0; i < 3; i++) onTime.push(await putEvent(kv, NOW - 1000 - i * 1000, () => 0.5));
    for (let i = 0; i < 10; i++) await putEvent(kv, NOW + 100 + i, () => 0.5);
    kv.hiding.add(PREFIX);

    const found = await newest(kv);

    expect(found.names).toEqual(onTime.sort());
    expect(found.hidden).toBe(true);
  });

  it("is cut short by its budget, and not called hidden, when every range hides and the budget is smaller", async () => {
    let listings = 0;
    const hiding = {
      list: async () => {
        listings += 1;
        return { keys: [], list_complete: false, cursor: String(listings) };
      },
    };
    const found = await newestKeyNames(hiding as unknown as KVNamespace, PREFIX, 10, 10, String(NOW), SHAPE);
    expect(found).toEqual({ names: [], listings: 10, exhausted: true, hidden: false });
  });

  it("on three hundred stores of random shape, answers exactly the newest keys, within the budget", async () => {
    for (let seed = 1; seed <= 300; seed++) {
      const kv = new OrderedKV();
      const count = Math.floor(generator(seed * 7919)() * 3000);
      const all = await seedStore(kv, seed, count);
      const found = await newest(kv);
      expect(found.names, `seed ${seed}`).toEqual(all.slice(-10));
      expect(found.exhausted, `seed ${seed}`).toBe(false);
      expect(found.listings, `seed ${seed}`).toBeLessThanOrEqual(AUDIT_NEWEST_MAX_LISTINGS);
    }
  });

  it("on stores whose pages hold seven keys, where every path but a page's own is taken, answers exactly the newest", async () => {
    const small: KeyShape = { ...SHAPE, pageSize: 7 };
    for (let seed = 1; seed <= 150; seed++) {
      const kv = new OrderedKV();
      const count = Math.floor(generator(seed * 104729)() * 300);
      const all = await seedStore(kv, seed + 500, count);
      const found = await newest(kv, small, 3, 2000);
      expect(found.names, `seed ${seed}`).toEqual(all.slice(-3));
      expect(found.exhausted, `seed ${seed}`).toBe(false);
    }
  });
});

describe("listNewestAuditEvents: what the health page shows as its recent activity", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  it("answers the newest events, newest first", async () => {
    const kv = new OrderedKV();
    const all = await seedStore(kv, 11, 2500);
    const result = await listNewestAuditEvents(envWith(kv));
    expect(result.events.map((event) => event.id)).toEqual(all.slice(-10).reverse().map((key) => key.slice(PREFIX.length, PREFIX.length + 13)));
  });

  it("answers empty for a store without events, in one listing", async () => {
    const kv = new OrderedKV();
    expect(await listNewestAuditEvents(envWith(kv))).toEqual({ events: [], listings: 1 });
  });

  it("throws when the search is cut short: fewer than the newest are not answered as the recent activity", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const kv = new OrderedKV();
    await seedStore(kv, 11, 2500);
    await expect(listNewestAuditEvents(envWith(kv), { maxListings: 4 })).rejects.toThrow("within 4 listings");
    expect(warn).toHaveBeenCalledWith("The newest audit events were not found within the listing budget", { found: 0, listings: 4 });
  });

  it("throws when the events are listed but none can be read", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const kv = new OrderedKV();
    const all = await seedStore(kv, 3, 30);
    for (const key of all) kv.markUnreadable(key);
    await expect(listNewestAuditEvents(envWith(kv))).rejects.toThrow("Audit events are listed but none could be read");
    expect(warn).toHaveBeenCalledWith("Audit events are listed but none could be read", { listed: 10, missing: 10, malformed: 0, more: false });
  });

  it("skips an event that is not one, and says so once", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const kv = new OrderedKV();
    const all = await seedStore(kv, 3, 30);
    await kv.put(all[all.length - 1]!, "{not json");
    await kv.put(all[all.length - 2]!, "[1]");
    const result = await listNewestAuditEvents(envWith(kv));
    expect(result.events).toHaveLength(8);
    expect(warn).toHaveBeenCalledWith("Audit events are listed and some could not be read", { listed: 10, missing: 0, malformed: 2 });
  });

  it("a read that fails is not an empty history", async () => {
    const kv = new OrderedKV();
    await seedStore(kv, 3, 30);
    kv.failReads = true;
    await expect(listNewestAuditEvents(envWith(kv))).rejects.toThrow("store down");
  });

  it("refuses when the store hides a range that may hold the newest, and names no other events in its place", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const kv = new OrderedKV();
    const range = rangeStart(NOW, 10 ** 8);
    for (let i = 0; i < 3; i++) await putEvent(kv, NOW - 1000 - i * 1000, () => 0.5);
    for (let i = 0; i < 1200; i++) await putEvent(kv, range - 10 ** 8 + ((i * 7919) % (10 ** 8 - 1000)), () => 0.5);
    for (let i = 0; i < 7; i++) await putEvent(kv, range - 2 * 10 ** 8 + 5000 + i * 1000, () => 0.5);
    kv.hiding.add(PREFIX + String(range - 10 ** 8).slice(0, 5));
    const found = await newest(kv, SHAPE, 10, 1000);
    expect(found.hidden).toBe(true);
    // The three of the clock's range were found; the search stopped at the hidden one, and asked for nothing before it.
    expect(found.names).toHaveLength(3);
    expect(kv.scopes).not.toContain(PREFIX + String(range - 2 * 10 ** 8).slice(0, 5));
    await expect(listNewestAuditEvents(envWith(kv))).rejects.toThrow("Audit events are listed but the newest could not be read");
    expect(warn).toHaveBeenCalledWith("Audit events are listed but the newest could not be read", { found: found.names.length, listings: found.listings });
  });

  it("refuses when a page inside a range read in order comes back empty while saying there is more", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const kv = new OrderedKV();
    const random = generator(5);
    for (let i = 0; i < 3000; i++) await putEvent(kv, NOW - 3 * DAY, random);
    // The store keeps answering the same way when the reader steps past the empty page.
    kv.hidingPages.add("*@1000");
    kv.hidingPages.add("*@hide");
    const found = await newest(kv);
    expect(found.hidden).toBe(true);
    // It stopped at the hidden page, not at the budget.
    expect(found.listings).toBeLessThan(AUDIT_NEWEST_MAX_LISTINGS);
    await expect(listNewestAuditEvents(envWith(kv))).rejects.toThrow("Audit events are listed but the newest could not be read");
    expect(warn).toHaveBeenCalledWith("Audit events are listed but the newest could not be read", { found: found.names.length, listings: found.listings });
  });

  it("refuses, as before, when the whole prefix hides and fewer events than are wanted exist", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const kv = new OrderedKV();
    for (let i = 0; i < 3; i++) await putEvent(kv, NOW - 1000 - i * 1000, () => 0.5);
    kv.hiding.add(PREFIX);

    await expect(listNewestAuditEvents(envWith(kv))).rejects.toThrow("Audit events are listed but the newest could not be read");
    expect(warn).toHaveBeenCalledTimes(1);
    // The whole prefix was asked once, not followed; asked again and followed, it stayed empty.
    expect(warn).toHaveBeenCalledWith("Audit events are listed but the newest could not be read", { found: 3, listings: 7 });
  });

  it("answers the newest events when only the whole prefix hides its first page", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const kv = new OrderedKV();
    const all = await seedStore(kv, 3, 40);
    kv.hiding.add(PREFIX);

    const result = await listNewestAuditEvents(envWith(kv));

    expect(result.events.map((event) => event.id)).toEqual(all.slice(-10).map((name) => name.slice(PREFIX.length).split("-")[0]).reverse());
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not show an event dated beyond the clock", async () => {
    const kv = new OrderedKV();
    await kv.put(`${PREFIX}${NOW - 1000}-00000001`, JSON.stringify({ id: "now-1", timestamp: NOW - 1000 }));
    await kv.put("audit_log:9999999999999-ffffffff", JSON.stringify({ id: "beyond", timestamp: 9999999999999 }));
    const result = await listNewestAuditEvents(envWith(kv));
    expect(result.events.map((event) => event.id)).toEqual(["now-1"]);
  });
});
