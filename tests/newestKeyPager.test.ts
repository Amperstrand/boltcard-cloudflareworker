// The audit download reads the newest events first, so that a bound ends it at its oldest end (issue #216).
// The store lists a prefix from its oldest key and has no way back from the end, so the reader walks the key
// space back from the clock, a range at a time (utils/kvNewest.ts, `newestKeyPager`). These cases hold that
// walk to a store that lists in order and pages like the real one.

import { describe, it, expect } from "vitest";
import { newestKeyPager, type KeyShape } from "../utils/kvNewest.js";
import { NOW, DAY, PREFIX, SHAPE, OrderedKV, generator, putEvent, seedStore, seedSpan } from "./orderedKv.js";

const hex = (i: number) => i.toString(16).padStart(8, "0");
/** The start of the aligned range of `size` milliseconds that holds `at`. */
const rangeStart = (at: number, size: number) => Math.floor(at / size) * size;

const CLOCK = String(NOW);

/** Every key under the audit prefix dated no later than the clock, oldest first. */
const truthOf = (kv: OrderedKV): string[] =>
  kv.inOrder().filter((key) => key.startsWith(PREFIX) && key.slice(PREFIX.length, PREFIX.length + 13) <= CLOCK);

interface WalkOptions {
  shape?: KeyShape;
  clock?: string;
  prefix?: string;
  /** The walk stops when it has made this many listings. */
  until?: number;
}

/** The whole walk: its pages in the order answered, and whether a listing was refused before the end. */
async function walk(store: OrderedKV | { list: KVNamespace["list"] }, { shape = SHAPE, clock = CLOCK, prefix = PREFIX, until }: WalkOptions = {}) {
  const pager = newestKeyPager((store instanceof OrderedKV ? store.namespace() : store) as KVNamespace, prefix, clock, shape);
  const pages: string[][] = [];
  let stopped = false;
  for (;;) {
    const step = await pager.next(() => until === undefined || pager.listings < until);
    if (step.done) {
      stopped = step.stopped;
      break;
    }
    pages.push(step.names);
  }
  return { pages, listings: pager.listings, stopped };
}

/** The keys answered, newest first. */
const newestFirst = (pages: string[][]): string[] => pages.flatMap((names) => [...names].reverse());

/** Every page is one range, oldest first, and older than the page before it; together they are the truth. */
function expectWalkedNewestFirst(pages: string[][], truth: string[], label = ""): void {
  for (const [i, names] of pages.entries()) {
    expect(names, `${label}page ${i} is one range, oldest first`).toEqual([...names].sort());
    if (i > 0) expect(names.at(-1)! < pages[i - 1]![0]!, `${label}page ${i} is older than the page before it`).toBe(true);
  }
  expect(newestFirst(pages), `${label}every key once, newest first`).toEqual([...truth].reverse());
}

describe("newestKeyPager: the keys of a prefix newest first, a range at a time", () => {
  it("answers nothing for an empty store, in one listing, and is at its end", async () => {
    const kv = new OrderedKV();
    await kv.put("card_idx:04aaaaaaaaaaaa", "{}");
    expect(await walk(kv)).toEqual({ pages: [], listings: 1, stopped: false });
  });

  it("answers a store that fits in one page in one listing: every key, oldest first, and is at its end", async () => {
    const kv = new OrderedKV();
    const all = await seedStore(kv, 7, 300);
    const found = await walk(kv);
    expect(found.pages).toEqual([all]);
    expect(found.listings).toBe(1);
    expect(found.stopped).toBe(false);
  });

  it("answers a store too large for one page newest first: every key once, no page listed twice", async () => {
    const kv = new OrderedKV();
    await seedStore(kv, 11, 2500);
    const found = await walk(kv);
    expectWalkedNewestFirst(found.pages, truthOf(kv));
    expect(new Set(kv.asks).size, "no range and cursor listed twice").toBe(kv.asks.length);
    expect(found.listings).toBeLessThan(40);
    expect(found.stopped).toBe(false);
  });

  it("reads a range too full for one page in order to its end and answers it whole: three thousand in one millisecond", async () => {
    const kv = new OrderedKV();
    const random = generator(5);
    const all: string[] = [];
    for (let i = 0; i < 3000; i++) all.push(await putEvent(kv, NOW - 3 * DAY, random));
    const found = await walk(kv);
    expect(found.pages).toEqual([all.sort()]);
    expect(found.listings).toBeLessThanOrEqual(7);
  });

  it("reads the clock's own ten milliseconds in order when they are too full for one page, and keeps what is dated no later than the clock", async () => {
    const kv = new OrderedKV();
    const x = rangeStart(NOW, 10);
    const onTime: string[] = [];
    for (let i = 0; i < 1200; i++) {
      const key = `${PREFIX}${x + (i % 10)}-${hex(i)}`;
      await kv.put(key, "{}");
      if (i % 10 === 0) onTime.push(key);
    }
    const found = await walk(kv);
    expect(found.pages).toEqual([onTime.sort()]);
    // The first key shares twelve digits with the clock: the search asks for nothing narrower, and the
    // walk lists that range's two pages itself.
    expect(found.listings).toBe(3);
  });

  it("reads the clock's own ten milliseconds from the page the search already has of them", async () => {
    const kv = new OrderedKV();
    const random = generator(17);
    // Twelve hundred events at the clock itself, and more three days before: the search narrows its ranges down
    // to the clock's ten milliseconds and finds them too full for one page.
    for (let i = 0; i < 1200; i++) await putEvent(kv, NOW, random);
    for (let i = 0; i < 1500; i++) await putEvent(kv, NOW - 3 * DAY, random);
    const burst = (await truthOf(kv)).filter((key) => key.slice(PREFIX.length, PREFIX.length + 13) === String(NOW));
    expect(burst).toHaveLength(1200);

    const pager = newestKeyPager(kv.namespace(), PREFIX, CLOCK, SHAPE);
    expect(await pager.next(() => true)).toEqual({ done: false, names: burst });
    // Eight listings narrow the ranges down to those ten milliseconds; their first page is not asked for again,
    // and one more finishes them.
    expect(pager.listings).toBe(10);
  });

  it("follows such a page of the range whose first page the search already has", async () => {
    const kv = new OrderedKV();
    const random = generator(18);
    for (let i = 0; i < 1200; i++) await putEvent(kv, NOW, random);
    for (let i = 0; i < 1500; i++) await putEvent(kv, NOW - 3 * DAY, random);
    const burst = (await truthOf(kv)).filter((key) => key.slice(PREFIX.length, PREFIX.length + 13) === String(NOW));
    let hid = false;
    const stepping = {
      list: async (options: { prefix?: string; limit?: number; cursor?: string }) => {
        if (!hid && options.prefix === PREFIX + String(NOW).slice(0, 12) && options.cursor === "1000") {
          hid = true;
          return { keys: [], list_complete: false, cursor: "1000" };
        }
        return kv.list(options);
      },
    };
    const pager = newestKeyPager(stepping as unknown as KVNamespace, PREFIX, CLOCK, SHAPE);
    expect(await pager.next(() => true)).toEqual({ done: false, names: burst });
    expect(hid).toBe(true);
  });

  it("passes the ranges that hold the first key and the clock once the first listing has shown the first key", async () => {
    const kv = new OrderedKV();
    await seedStore(kv, 11, 2500);
    await walk(kv);
    const first = [...kv.store.keys()].filter((key) => key.startsWith(PREFIX)).sort()[0]!;
    let shared = 0;
    while (shared < 12 && first[PREFIX.length + shared] === String(NOW)[shared]) shared++;
    expect(kv.scopes[0]).toBe(PREFIX);
    for (const scope of kv.scopes.slice(1)) {
      expect(scope.length - PREFIX.length, `${scope} is narrower than the ranges passed`).toBeGreaterThanOrEqual(Math.min(shared + 1, 12));
    }
  });

  it("does not list a range that lies wholly before the first key of the prefix", async () => {
    const kv = new OrderedKV();
    const all = await seedSpan(kv, 31, 1200, 60 * DAY, 61 * DAY);
    const found = await walk(kv);
    // The whole prefix, the clock's range of eleven days, the four before it, and the one that holds them all, in two.
    expect(found.pages).toEqual([all]);
    expect(found.listings).toBe(8);
    const oldest = all[0]!.slice(PREFIX.length, PREFIX.length + 4);
    expect(kv.scopes.slice(1).every((scope) => scope >= PREFIX + oldest)).toBe(true);
  });

  it("answers a range too full for ten listings by its ten children, newest first", async () => {
    const tiny: KeyShape = { timestampDigits: 2, emptyPageSteps: 3, pageSize: 2 };
    const kv = new OrderedKV();
    await kv.put("k:50-newest", "{}");
    for (let range = 45; range <= 49; range++) {
      for (let i = 0; i < 5; i++) await kv.put(`k:${range}-${i}`, "{}");
    }
    const found = await walk(kv, { shape: tiny, clock: "50", prefix: "k:" });
    const of = (range: number): string[] => Array.from({ length: 5 }, (_, i) => `k:${range}-${i}`);
    expect(found.pages).toEqual([["k:50-newest"], of(49), of(48), of(47), of(46), of(45)]);
    // The whole prefix and the clock's range; then ten listings on the range too full, and its five children
    // in three pages each. The ranges before the first key are not listed.
    expect(kv.asks.filter((ask) => ask.startsWith("k:4@"))).toHaveLength(10);
    expect(kv.asks.filter((ask) => ask === "k:49@")).toHaveLength(1);
    expect(kv.asks).toHaveLength(27);
    expect(found.listings).toBe(27);
    expect(found.stopped).toBe(false);
  });

  it("does not answer a key dated beyond the clock", async () => {
    const kv = new OrderedKV();
    await kv.put(`${PREFIX}${NOW - 1000}-00000001`, "{}");
    await kv.put(`${PREFIX}${NOW - 2000}-00000002`, "{}");
    await kv.put(`${PREFIX}${NOW}-eeeeeeee`, "{}");
    await kv.put(`${PREFIX}${NOW + 1}-ffffffff`, "{}");
    await kv.put("audit_log:9999999999999-ffffffff", "{}");
    const found = await walk(kv);
    expect(newestFirst(found.pages)).toEqual([`${PREFIX}${NOW}-eeeeeeee`, `${PREFIX}${NOW - 1000}-00000001`, `${PREFIX}${NOW - 2000}-00000002`]);
    expect(found.listings).toBe(1);
  });

  it("stops when a listing is refused, after the newest keys and before the oldest, and says so", async () => {
    const kv = new OrderedKV();
    // A thousand and a half events over the ten days before the clock: the first key and the clock share
    // three digits, and the clock's range of eleven days holds half of them, in one page.
    await seedSpan(kv, 21, 1500, 0, 10 * DAY);
    const truth = truthOf(kv);
    const found = await walk(kv, { until: 2 });
    expect(found.stopped).toBe(true);
    expect(found.listings).toBe(2);
    expect(newestFirst(found.pages).length).toBeGreaterThan(0);
    expect(newestFirst(found.pages).length).toBeLessThan(truth.length);
    const answered = newestFirst(found.pages);
    expect(answered.length).toBeGreaterThan(0);
    expect(answered.length).toBeLessThan(truth.length);
    expect(answered).toEqual(truth.slice(-answered.length).reverse());
  });

  it("answers nothing when the first listing is refused, and says it stopped", async () => {
    const kv = new OrderedKV();
    await seedStore(kv, 3, 40);
    expect(await walk(kv, { until: 0 })).toEqual({ pages: [], listings: 0, stopped: true });
  });

  it("answers stopped again to a reader that asks after a listing was refused", async () => {
    const kv = new OrderedKV();
    await seedStore(kv, 3, 400);
    const pager = newestKeyPager(kv.namespace(), PREFIX, CLOCK, SHAPE);
    expect(await pager.next(() => false)).toEqual({ done: true, stopped: true });
    expect(await pager.next(() => true)).toEqual({ done: true, stopped: true });
    expect(pager.listings).toBe(0);
  });

  it("follows a page that shows no key while saying there is more", async () => {
    const tiny: KeyShape = { timestampDigits: 2, emptyPageSteps: 3, pageSize: 2 };
    const kv = new OrderedKV();
    await kv.put("k:50-newest", "{}");
    for (let i = 0; i < 3; i++) await kv.put(`k:49-${i}`, "{}");
    let hid = false;
    const stepping = {
      list: async (options: { prefix?: string; limit?: number; cursor?: string }) => {
        if (!hid && options.prefix === "k:4" && options.cursor === undefined) {
          hid = true;
          return { keys: [], list_complete: false, cursor: "0" };
        }
        return kv.list(options);
      },
    };
    const found = await walk(stepping as unknown as KVNamespace, { shape: tiny, clock: "50", prefix: "k:" });
    expect(found.pages).toEqual([["k:50-newest"], ["k:49-0", "k:49-1", "k:49-2"]]);
    // Asked again from the cursor the empty page gave, and then read in order to its end.
    expect(kv.asks.filter((ask) => ask.startsWith("k:4@"))).toEqual(["k:4@0", "k:4@2"]);
    expect(found.stopped).toBe(false);
  });

  it("follows empty pages to its bound: three pages that show no key, then the range's keys", async () => {
    const tiny: KeyShape = { timestampDigits: 2, emptyPageSteps: 3, pageSize: 2 };
    const kv = new OrderedKV();
    await kv.put("k:50-newest", "{}");
    for (let i = 0; i < 8; i++) await kv.put(`k:49-${i}`, "{}");
    let hidden = 0;
    const stepping = {
      list: async (options: { prefix?: string; limit?: number; cursor?: string }) => {
        if (options.prefix === "k:4" && hidden < 3) {
          hidden += 1;
          return { keys: [], list_complete: false, cursor: "0" };
        }
        return kv.list(options);
      },
    };
    const found = await walk(stepping as unknown as KVNamespace, { shape: tiny, clock: "50", prefix: "k:" });
    expect(found.pages).toEqual([["k:50-newest"], Array.from({ length: 8 }, (_, i) => `k:49-${i}`)]);
    // The fourth listing of the range is its first real one: from the cursor each empty page gave.
    expect(kv.asks.filter((ask) => ask.startsWith("k:4@")).slice(0, 3)).toEqual(["k:4@0", "k:4@2", "k:4@4"]);
    expect(found.stopped).toBe(false);
  });

  it("follows a page after the first that shows no key while saying there is more", async () => {
    const tiny: KeyShape = { timestampDigits: 2, emptyPageSteps: 3, pageSize: 2 };
    const kv = new OrderedKV();
    await kv.put("k:50-newest", "{}");
    for (let i = 0; i < 8; i++) await kv.put(`k:49-${i}`, "{}");
    let hid = false;
    const stepping = {
      list: async (options: { prefix?: string; limit?: number; cursor?: string }) => {
        if (!hid && options.prefix === "k:4" && options.cursor === "2") {
          hid = true;
          return { keys: [], list_complete: false, cursor: "2" };
        }
        return kv.list(options);
      },
    };
    const found = await walk(stepping as unknown as KVNamespace, { shape: tiny, clock: "50", prefix: "k:" });
    expect(found.pages).toEqual([["k:50-newest"], Array.from({ length: 8 }, (_, i) => `k:49-${i}`)]);
    // The third page was asked for again from its own cursor.
    expect(kv.asks.filter((ask) => ask.startsWith("k:4@")).slice(0, 3)).toEqual(["k:4@", "k:4@2", "k:4@4"]);
    expect(found.stopped).toBe(false);
  });

  it("follows a first listing of the whole prefix that shows no key", async () => {
    const kv = new OrderedKV();
    const all = await seedStore(kv, 3, 40);
    let hid = false;
    const stepping = {
      list: async (options: { prefix?: string; limit?: number; cursor?: string }) => {
        if (!hid && options.prefix === PREFIX) {
          hid = true;
          return { keys: [], list_complete: false, cursor: "0" };
        }
        return kv.list(options);
      },
    };
    const found = await walk(stepping as unknown as KVNamespace);
    expect(found.pages).toEqual([all]);
    expect(found.listings).toBe(2);
  });

  it("does not take the first key of a page it followed to for the first key of the prefix: nothing is passed as lying before it", async () => {
    const kv = new OrderedKV();
    const all = await seedStore(kv, 23, 2500);
    let hid = false;
    // The first page of the whole prefix shows no key; the page after it starts a thousand keys in.
    const stepping = {
      list: async (options: { prefix?: string; limit?: number; cursor?: string }) => {
        if (!hid && options.prefix === PREFIX) {
          hid = true;
          return { keys: [], list_complete: false, cursor: "1000" };
        }
        return kv.list(options);
      },
    };
    const found = await walk(stepping as unknown as KVNamespace);
    // The first listing was the empty one; the store's own first listing is the page after it.
    expect(kv.asks[0]).toBe(`${PREFIX}@1000`);
    expectWalkedNewestFirst(found.pages, all);
  });

  it("does not answer a key dated beyond the clock when the clock's own range is found whole", async () => {
    const kv = new OrderedKV();
    const random = generator(19);
    // Three days before, more than a page; at the clock itself two keys, one of them a millisecond later.
    for (let i = 0; i < 1500; i++) await putEvent(kv, NOW - 3 * DAY, random);
    await kv.put(`${PREFIX}${NOW}-00000000`, "{}");
    await kv.put(`${PREFIX}${NOW + 1}-ffffffff`, "{}");
    const found = await walk(kv);
    expect(found.pages[0]).toEqual([`${PREFIX}${NOW}-00000000`]);
    expect(newestFirst(found.pages)).toHaveLength(1501);
  });

  it("throws when a range's pages stay empty while saying there is more", async () => {
    const tiny: KeyShape = { timestampDigits: 2, emptyPageSteps: 3, pageSize: 2 };
    const kv = new OrderedKV();
    await kv.put("k:50-newest", "{}");
    for (let i = 0; i < 3; i++) await kv.put(`k:49-${i}`, "{}");
    const hiding = {
      list: async (options: { prefix?: string; limit?: number; cursor?: string }) =>
        options.prefix === "k:4" ? { keys: [], list_complete: false, cursor: `${options.cursor ?? ""}>` } : kv.list(options),
    };
    await expect(walk(hiding as unknown as KVNamespace, { shape: tiny, clock: "50", prefix: "k:" })).rejects.toThrow("did not show its keys");
  });

  it("throws when the clock's own narrowest range stays empty while saying there is more", async () => {
    // A store too full even at the clock's ten milliseconds: the walk starts there.
    const kv = new OrderedKV();
    const x = rangeStart(NOW, 100);
    for (let i = 0; i < 1200; i++) await kv.put(`${PREFIX}${x + (i % 100)}-${hex(i)}`, "{}");
    kv.hiding.add(PREFIX + String(NOW).slice(0, 12));
    await expect(walk(kv)).rejects.toThrow("did not show its keys");
  });

  it("throws when a listing says there is more and gives no cursor", async () => {
    const tiny: KeyShape = { timestampDigits: 2, emptyPageSteps: 3, pageSize: 2 };
    const kv = new OrderedKV();
    await kv.put("k:50-newest", "{}");
    for (let i = 0; i < 5; i++) await kv.put(`k:49-${i}`, "{}");
    let cursorless = true;
    const broken = {
      list: async (options: { prefix?: string; limit?: number; cursor?: string }) => {
        const page = await kv.list(options);
        if (cursorless && options.prefix === "k:4" && !page.list_complete) {
          cursorless = false;
          return { keys: page.keys, list_complete: false };
        }
        return page;
      },
    };
    await expect(walk(broken as unknown as KVNamespace, { shape: tiny, clock: "50", prefix: "k:" })).rejects.toThrow("gives no cursor");
  });

  it("throws when a page shows no key, says there is more and gives no cursor", async () => {
    const tiny: KeyShape = { timestampDigits: 2, emptyPageSteps: 3, pageSize: 2 };
    const kv = new OrderedKV();
    await kv.put("k:50-newest", "{}");
    for (let i = 0; i < 3; i++) await kv.put(`k:49-${i}`, "{}");
    const broken = {
      list: async (options: { prefix?: string; limit?: number; cursor?: string }) =>
        options.prefix === "k:4" && options.cursor === undefined ? { keys: [], list_complete: false } : kv.list(options),
    };
    await expect(walk(broken as unknown as KVNamespace, { shape: tiny, clock: "50", prefix: "k:" })).rejects.toThrow("did not show its keys");
  });

  it("throws when one millisecond holds more than ten pages", async () => {
    const tiny: KeyShape = { timestampDigits: 1, emptyPageSteps: 3, pageSize: 2 };
    const kv = new OrderedKV();
    for (let i = 0; i < 25; i++) await kv.put(`k:5-${i.toString(16).padStart(2, "0")}`, "{}");
    await expect(walk(kv, { shape: tiny, clock: "5", prefix: "k:" })).rejects.toThrow("too full");
  });

  it("on three hundred stores of random shape, answers every key once, the newest range first, and stops where it is told", async () => {
    for (let seed = 1; seed <= 300; seed++) {
      const kv = new OrderedKV();
      const count = Math.floor(generator(seed * 7919)() * 3000);
      await seedStore(kv, seed, count);
      const truth = truthOf(kv);
      const label = `seed ${seed}: `;

      const found = await walk(kv);
      expectWalkedNewestFirst(found.pages, truth, label);
      expect(new Set(kv.asks).size, `${label}no range and cursor listed twice`).toBe(kv.asks.length);
      expect(found.stopped, `${label}whole`).toBe(false);

      const budget = 1 + (seed % 12);
      const cut = await walk(kv, { until: budget });
      const answered = newestFirst(cut.pages);
      expect(cut.listings, `${label}stopped at its budget`).toBe(Math.min(budget, found.listings));
      expect(answered, `${label}the newest of what was answered`).toEqual(truth.slice(truth.length - answered.length).reverse());
      expect(cut.stopped, `${label}stopped before the end`).toBe(answered.length < truth.length);
    }
  }, 30_000);

  it("on stores whose pages hold seven keys, answers every key once, the newest range first", async () => {
    const small: KeyShape = { ...SHAPE, pageSize: 7 };
    for (let seed = 1; seed <= 150; seed++) {
      const kv = new OrderedKV();
      const count = Math.floor(generator(seed * 104729)() * 300);
      await seedStore(kv, seed + 500, count);
      const found = await walk(kv, { shape: small });
      expectWalkedNewestFirst(found.pages, truthOf(kv), `seed ${seed}: `);
      expect(found.stopped).toBe(false);
    }
  }, 30_000);
});
