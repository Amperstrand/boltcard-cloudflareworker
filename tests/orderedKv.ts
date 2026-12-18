// A store that lists in order and pages, as the real one does, for the readers that find a prefix's newest keys
// (utils/kvNewest.ts): the health page's recent activity and the audit download. The cursor is the index of the
// first key of the next page.

import type { KeyShape } from "../utils/kvNewest.js";

export const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
export const DAY = 24 * 60 * 60 * 1000;
export const PREFIX = "audit_log:";
export const HEX = "0123456789abcdef";

/** An audit key after its prefix: thirteen digits of milliseconds, a hyphen, eight hex characters. */
export const SHAPE: KeyShape = {
  timestampDigits: 13,
  emptyPageSteps: 3,
  pageSize: 1000,
};

/** The first of a store's keys in order that does not come before `prefix`. */
function firstFrom(all: string[], prefix: string): number {
  let low = 0;
  let high = all.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (all[mid]! < prefix) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** A store that lists in order and pages, as the real one does: the cursor is the index of the first key of the next page. */
export class OrderedKV {
  readonly store = new Map<string, string>();
  /** The store's keys in order, built by the first listing after a change. */
  private inOrderCache: string[] | null = null;
  listings = 0;
  readonly scopes: string[] = [];
  /** Every listing asked, as its range and its cursor. */
  readonly asks: string[] = [];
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
    this.inOrderCache = null;
  }

  /** The store's keys in order. */
  inOrder(): string[] {
    if (this.inOrderCache === null) this.inOrderCache = [...this.store.keys()].sort();
    return this.inOrderCache;
  }

  async get(key: string): Promise<string | null> {
    if (this.failReads) throw new Error("store down");
    if (this.unreadable.has(key)) return null;
    return this.store.get(key) ?? null;
  }

  async list(options: { prefix?: string | null; limit?: number; cursor?: string | null } = {}): Promise<{
    keys: { name: string }[];
    list_complete: boolean;
    cursor: string;
  }> {
    const prefix = options.prefix ?? undefined;
    const cursor = options.cursor ?? undefined;
    this.listings += 1;
    this.scopes.push(prefix ?? "");
    this.asks.push(`${prefix ?? ""}@${cursor ?? ""}`);
    if (this.hiding.has(prefix ?? "") || this.hidingPages.has(`${prefix ?? ""}@${cursor ?? ""}`) || this.hidingPages.has(`*@${cursor ?? ""}`)) {
      return { keys: [], list_complete: false, cursor: "hide" };
    }
    if (cursor !== undefined && (this.expiringPages.has(`${prefix ?? ""}@${cursor}`) || this.expiringPages.has(`*@${cursor}`))) {
      return { keys: [], list_complete: true, cursor: "" };
    }
    const scope = prefix ?? "";
    const all = this.inOrder();
    const first = firstFrom(all, scope);
    let last = first;
    while (last < all.length && all[last]!.startsWith(scope)) last++;
    const count = last - first;
    const from = cursor ? Number(cursor) : 0;
    const page = all.slice(first + from, Math.min(last, first + from + (options.limit ?? 1000)));
    const end = from + page.length;
    return {
      keys: page.map((name) => ({ name })),
      list_complete: end >= count,
      cursor: end < count ? String(end) : "",
    };
  }

  namespace(): KVNamespace {
    return this as unknown as KVNamespace;
  }
}

/** A small deterministic generator, so that a failing store can be named by its seed. */
export function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomId(random: () => number): string {
  let id = "";
  for (let i = 0; i < 8; i++) id += HEX[Math.floor(random() * 16)];
  return id;
}

export async function putEvent(kv: OrderedKV, at: number, random: () => number, action = "topup"): Promise<string> {
  const key = `${PREFIX}${at}-${randomId(random)}`;
  await kv.put(key, JSON.stringify({ id: String(at), timestamp: at, action }));
  return key;
}

/** `count` events: most spread over the ninety days an event lives, the rest in tight clusters, and keys of other kinds between them. */
export async function seedStore(kv: OrderedKV, seed: number, count: number): Promise<string[]> {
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
export async function seedSpan(kv: OrderedKV, seed: number, count: number, from: number, to: number): Promise<string[]> {
  const random = generator(seed);
  const keys = [];
  for (let i = 0; i < count; i++) keys.push(await putEvent(kv, NOW - from - Math.floor(random() * (to - from)), random));
  return keys.sort();
}

