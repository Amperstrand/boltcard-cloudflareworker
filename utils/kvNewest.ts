/**
 * The names under a prefix that sort last, found without walking the store from its first key.
 *
 * A store lists a prefix's keys in order and answers the oldest first, with a cursor for the rest; it
 * has no way back from the end. So the search starts where the newest keys are, near the clock, and
 * works backwards:
 *
 * - the widest aligned range of the clock's timestamp that one page holds whole is read, and its last
 *   keys are the newest; if they are not enough, the ranges before it, one at a time;
 * - a range too full for a page is read in order to its end, a page at a time, keeping the newest
 *   keys each page shows: a page may end where the newest straddle two pages;
 * - every listing counts against a budget; when it runs out, `exhausted` says the answer is cut short.
 *   What was found by then is the newest of what was read to its end.
 *
 * A key is a timestamp in full (`timestampDigits` characters, a number written without leading zeros
 *  * lost), then anything: the search depends on no other position's characters. Keys dated beyond the
 * clock are not answered, and ranges above the clock's are not searched.
 *
 * A page that shows no key while saying there are more is followed `emptyPageSteps` pages; one that
 * stays empty hides its range. At the clock's own range, at a range walked back to, or inside a range
 * read in order, that ends the search: `hidden` says so, and what was found is not known to be the
 * newest. A wider range is asked only to find where to start, and its first page holds the oldest
 * keys there are: there such a page is not followed, and the search goes on to the next narrower
 * range. When the ranges read hold fewer keys than are wanted, that page is asked for again and
 * followed, as a range walked back to is: one that lists again, or says its range is at its end,
 * passes, and what was found stands; one that stays empty may hold keys that belong among the
 * newest, and the search is hidden.
 *
 * Two premises. A hidden page's keys lie before its cursor, at the start of its range, so they are
 * older than everything the search reads nearer the clock. And a listing shows every key the store
 * keeps in its range: a key the store keeps but never lists, in a run shorter than a page where the
 * search walks back to it, is not detected.
 */
export interface KeyShape {
  /** How many leading positions of a key after its prefix form its timestamp. */
  timestampDigits: number;
  /**
   * How many further pages to follow when a page shows no key and says there are more: at the
   * clock's own range, in the walk back, inside a range read in order, and when a wide range's
   * first page is asked for again.
   */
  emptyPageSteps: number;
  /** How many keys one listing asks for; at least as many as are wanted. */
  pageSize: number;
}

export interface NewestKeyNames {
  /** The newest names found, oldest first. */
  names: string[];
  /** Listings made. */
  listings: number;
  /** The budget ended the search before the newest were known. */
  exhausted: boolean;
  /** A range holds keys the store did not show: a page came back empty while saying there are more. */
  hidden: boolean;
}

type Page = KVNamespaceListResult<unknown>;

export async function newestKeyNames(
  kv: Pick<KVNamespace, "list">,
  prefix: string,
  want: number,
  maxListings: number,
  clock: string,
  shape: KeyShape,
): Promise<NewestKeyNames> {
  const digits = shape.timestampDigits;
  let names: string[] = [];
  let listings = 0;
  let exhausted = false;
  let hidden = false;
  /** The wide ranges whose first page showed no key while saying there is more. */
  const hiddenScopes: string[] = [];

  /**
   * One range's page from `start` (its first when omitted) that shows a key, or its last empty one.
   * Null when the budget is spent. `firstPageOnly` answers the first page, empty or not.
   */
  const listRange = async (scope: string, start?: string, firstPageOnly = false): Promise<Page | null> => {
    let cursor: string | undefined = start;
    for (let step = 0; ; step++) {
      if (listings >= maxListings) return null;
      listings++;
      const page = await kv.list({ prefix: scope, limit: shape.pageSize, cursor });
      if (firstPageOnly || page.keys.length > 0 || page.list_complete || step >= shape.emptyPageSteps) return page;
      cursor = (page as { cursor?: string }).cursor || undefined;
    }
  };

  const showsNothing = (page: Page): boolean => page.keys.length === 0;

  /** Whether a page shows no key while saying there are more. */
  const hides = (page: Page): boolean => showsNothing(page) && !page.list_complete;

  const dated = (name: string) => name.slice(prefix.length, prefix.length + digits);
  const beforeClock = (name: string) => dated(name) <= clock;

  /** A page's newest keys dated no later than the clock, as many as are wanted. */
  const newestOf = (page: Page): string[] => {
    const onTime = page.keys.filter((key) => beforeClock(key.name));
    return onTime.slice(Math.max(0, onTime.length - want)).map((key) => key.name);
  };

  /** Keep the newest of what was seen: a later key displaces an earlier one. */
  const add = (keys: string[]): void => {
    if (keys.length === 0) return;
    names.push(...keys);
    names.sort();
    if (names.length > want) names = names.slice(names.length - want);
  };

  const cursorOf = (page: Page): string | undefined => (page as { cursor?: string }).cursor || undefined;

  /** The newest keys of a range too full for a page. `page` is the range's first page. */
  const newestOfDense = async (scope: string, page: Page): Promise<void> => {
    // Read on in order, a page at a time: the range's last page ends at its newest keys, whatever
    // the keys look like. What each page shows is kept, for the newest may straddle two pages.
    add(newestOf(page));
    while (!page.list_complete) {
      const next = await listRange(scope, cursorOf(page));
      if (next === null) {
        exhausted = true;
        return;
      }
      if (hides(next)) {
        hidden = true;
        return;
      }
      if (showsNothing(next)) return;
      page = next;
      add(newestOf(page));
    }
  };

  /** The ranges before `from`, one at a time, until enough is found, the era's first range is passed or the budget ends. */
  const walkBack = async (from: string): Promise<void> => {
    for (;;) {
      if (names.length >= want) return;
      const start = Number(from) - 1;
      // A timestamp is written in full: before the era's first range lies no key of this shape.
      if (from === "" || String(start).length !== from.length) return;
      from = String(start);
      const page = await listRange(prefix + from);
      if (page === null) {
        exhausted = true;
        return;
      }
      if (hides(page)) {
        hidden = true;
        return;
      }
      if (showsNothing(page)) continue;
      if (page.list_complete) {
        add(newestOf(page));
        continue;
      }
      await newestOfDense(prefix + from, page);
      if (exhausted || hidden) return;
    }
  };

  // The widest aligned range of the clock's timestamp that one page holds whole.
  let range = "";
  let page: Page | null = null;
  let stopped = false;
  for (let level = digits; level >= 1; level--) {
    range = clock.slice(0, digits - level);
    // A wide range is asked only to find where to start, and its first page holds the oldest keys
    // there are. A page of it that shows no key while saying there is more is not followed: the
    // range is narrowed to the next, and the page is asked for again below when the ranges read
    // hold fewer keys than are wanted. Only at the clock's own range may the newest lie behind such
    // a page (issue #214).
    const wide = level > 1;
    page = await listRange(prefix + range, undefined, wide);
    if (page === null) {
      exhausted = true;
      stopped = true;
      break;
    }
    if (hides(page)) {
      if (!wide) {
        hidden = true;
        stopped = true;
        break;
      }
      hiddenScopes.push(prefix + range);
      continue;
    }
    if (page.list_complete) break;
  }
  if (page !== null && !stopped) {
    if (page.list_complete) {
      add(newestOf(page));
      await walkBack(range);
    } else {
      // Even ten milliseconds of the clock hold more than a page.
      await newestOfDense(prefix + range, page);
      if (!exhausted && !hidden) await walkBack(range);
    }
  }

  // Fewer keys than are wanted were found behind a wide range's empty first page. Ask for each
  // such page once more and follow it, as a range walked back to is: one that lists again, or says
  // its range is at its end, passes, and what was found stands; one that stays empty may hold keys
  // that belong among the newest, and the search is hidden.
  if (!hidden && !exhausted && hiddenScopes.length > 0 && names.length < want) {
    for (const scope of hiddenScopes) {
      page = await listRange(scope);
      if (page === null) {
        exhausted = true;
        break;
      }
      if (hides(page)) {
        hidden = true;
        break;
      }
    }
  }

  return { names: names.filter((name) => beforeClock(name)), listings, exhausted, hidden };
}

/** How many listings a range too full for one page may take to read in order to its end: what its ten children cost when each fits one page. */
const WALK_PAGES = 10;

/** The reader's own budget refused a listing: thrown past the walk, and caught at its step. */
class ListingRefused extends Error {}

/** What one step of a `NewestKeyPager` answers. */
export type NewestKeyPage =
  /** The keys of one aligned range, oldest first, every one of them newer than the keys answered before. */
  | { done: false; names: string[] }
  /** Nothing is left to answer. `stopped` says a listing was refused first: the oldest keys are not answered. */
  | { done: true; stopped: boolean };

export interface NewestKeyPager {
  /**
   * The keys of the next range back from the clock, after asking `mayList` before each listing it makes.
   * Once a listing was refused every step answers `stopped`.
   */
  next(mayList: () => boolean): Promise<NewestKeyPage>;
  /** Listings made so far. */
  readonly listings: number;
}

/**
 * The keys under a prefix newest first, a range at a time, for a reader that stops at a bound and
 * must then be missing the oldest keys, not the newest (the audit download, issue #216).
 *
 * The walk starts where `newestKeyNames` starts, at the widest aligned range of the clock's
 * timestamp that one page holds whole, and answers that range first. From there it goes back
 * through the ranges before it, the narrowest range still open first:
 *
 * - a range that one listing holds whole is answered as it is;
 * - a range too full for one page is read in order to its end while that takes at most ten
 *   listings, and answered whole. Its pages are not answered as they come: a walk stopped in the
 *   middle would hand over a range's oldest keys and drop its newest;
 * - a range that is fuller still is answered by its ten children, newest first, each the same
 *   way. One timestamp that ten pages do not hold throws: no range is left to divide it by.
 *
 * Every step answers one whole range and the reader is never given part of one, so when its bound
 * ends the walk it holds the newest keys and lacks the oldest. The first listing shows the first
 * key of the prefix: a range that lies wholly before it is not listed. And when the first page is
 * too full for one page, the ranges that key and the clock both lie in are passed.
 *
 * A key dated beyond the clock is not answered. As in `newestKeyNames`, a page that shows no key
 * while saying there is more is followed `emptyPageSteps` pages, and one that stays empty throws:
 * the walk would otherwise pass over keys the store did not show. A listing that says there is
 * more and gives no cursor throws too (issue #216). Before every listing `mayList` is asked; when
 * it refuses, the step answers `stopped`, and so does every step after it.
 */
export function newestKeyPager(kv: Pick<KVNamespace, "list">, prefix: string, clock: string, shape: KeyShape): NewestKeyPager {
  const digits = shape.timestampDigits;
  let listings = 0;
  let started = false;
  /** A listing was refused: the range it was for is past, and nothing is answered after it. */
  let stopped = false;
  let mayList: () => boolean = () => true;
  /** The next range to walk back to at each width, as its digits: null where the width is at its end. */
  const open: (string | null)[] = [null];
  /** The keys found and not answered yet, oldest first. */
  let found: string[] | null = null;
  /** The first key of the prefix when the first listing showed it: no key lies before it. */
  let first = "";
  /** The clock's narrowest range and the page the search has of it, when not even that range fits one page. */
  let leftOff: { range: string; page: Page } | null = null;

  const showsNothing = (page: Page): boolean => page.keys.length === 0;

  /** Whether a page shows no key while saying there are more. */
  const hides = (page: Page): boolean => showsNothing(page) && !page.list_complete;

  const cursorOf = (page: Page): string | undefined => (page as { cursor?: string }).cursor || undefined;

  const namesOf = (page: Page): string[] => page.keys.map((key) => key.name);

  const beforeClock = (name: string): boolean => name.slice(prefix.length, prefix.length + digits) <= clock;

  const hidden = (): never => {
    throw new Error("A range of the store did not show its keys");
  };

  const cursorless = (): never => {
    throw new Error("A listing says there is more and gives no cursor");
  };

  const list = async (scope: string, cursor?: string): Promise<Page> => {
    if (!mayList()) throw new ListingRefused();
    listings++;
    return kv.list({ prefix: scope, limit: shape.pageSize, cursor });
  };

  /** Follow a page that shows no key while saying there is more. */
  const follow = async (scope: string, page: Page): Promise<Page> => {
    for (let step = 0; hides(page) && step < shape.emptyPageSteps; step++) {
      const cursor = cursorOf(page);
      if (cursor === undefined) break;
      page = await list(scope, cursor);
    }
    return page;
  };

  /**
   * The range before `range` at the same width: null at the first of its ten, and before the whole prefix.
   * A range is the leading digits of a timestamp, a number of fixed width without leading zeros.
   */
  const before = (range: string): string | null => {
    if (range === "") return null;
    const lower = String(Number(range) - 1);
    return lower.length === range.length && lower.slice(0, -1) === range.slice(0, -1) ? lower : null;
  };

  /** Answer the clock's widest range that one page holds whole, and open the walk back from there. */
  const start = async (): Promise<void> => {
    // The whole prefix first: a key its first listing shows is the oldest there is.
    const root = await list(prefix);
    if (!showsNothing(root)) first = root.keys[0]!.name;
    let page = await follow(prefix, root);
    let width = page.list_complete ? 0 : -1;
    /** The first page of the clock's narrowest range, when that range is too full for one page. */
    let narrow: Page | null = null;
    // The ranges the first key and the clock both lie in hold the first page's keys, so they are too full
    // for one page too, unless that page runs past the end of such a range into keys dated beyond the clock.
    // Passed for nothing then: the walk back reads the same keys, a range at a time.
    let len = 1;
    if (width < 0 && first !== "") {
      let shared = 0;
      while (shared < digits - 1 && first[prefix.length + shared] === clock[shared]) shared++;
      len = shared + 1;
    }
    for (; len < digits && width < 0; len++) {
      // A wide range is asked only to find where to start, and its first page holds the oldest keys there
      // are: a page of it that shows no key is not followed here. The walk back lists the range again when
      // it reaches it.
      const scope = prefix + clock.slice(0, len);
      page = len < digits - 1 ? await list(scope) : await follow(scope, await list(scope));
      if (hides(page)) {
        if (len === digits - 1) hidden();
      } else if (page.list_complete) {
        width = len;
      } else if (len === digits - 1) {
        narrow = page;
      }
    }
    // One digit, and the whole prefix is the clock's narrowest range.
    if (width < 0 && digits === 1 && !hides(page)) narrow = page;
    if (width === 0) {
      found = namesOf(page).filter(beforeClock);
      return;
    }
    const from = width > 0 ? width : digits - 1;
    open.length = from + 1;
    open.fill(null, 1);
    // At a range answered whole the walk starts with the range before it; at one too full, with the range itself.
    open[from] = width > 0 ? before(clock.slice(0, from)) : clock.slice(0, from);
    for (let at = from - 1; at >= 1; at--) open[at] = before(clock.slice(0, at));
    if (width > 0) found = namesOf(page).filter(beforeClock);
    else if (narrow !== null) leftOff = { range: clock.slice(0, from), page: narrow };
  };

  /** Walk one range: answer it whole, or open its children. `known` is a first page the search already has. */
  const visit = async (range: string, known?: Page): Promise<void> => {
    const scope = prefix + range;
    let page = known ?? (await follow(scope, await list(scope)));
    if (hides(page)) hidden();
    const names = namesOf(page);
    for (let pages = 1; !page.list_complete && pages < WALK_PAGES; pages++) {
      const cursor = cursorOf(page);
      if (cursor === undefined) cursorless();
      page = await follow(scope, await list(scope, cursor));
      if (hides(page)) hidden();
      names.push(...namesOf(page));
    }
    if (page.list_complete) {
      found = names.filter(beforeClock);
      return;
    }
    if (range.length === digits) {
      throw new Error("A range of one timestamp is too full to read");
    }
    open.length = range.length + 2;
    open[range.length + 1] = `${range}9`;
  };

  const next = async (guard: () => boolean): Promise<NewestKeyPage> => {
    mayList = guard;
    if (stopped) return { done: true, stopped: true };
    try {
      if (!started) {
        started = true;
        await start();
      }
      for (;;) {
        if (found !== null) {
          const names = found;
          found = null;
          if (names.length > 0) return { done: false, names };
        }
        let width = open.length - 1;
        while (width >= 0 && open[width] === null) width--;
        if (width < 0) return { done: true, stopped: false };
        const range = open[width]!;
        open[width] = before(range);
        const scope = prefix + range;
        // A range that lies wholly before the first key of the prefix holds nothing.
        if (first !== "" && !first.startsWith(scope) && first > scope) continue;
        const left = leftOff;
        leftOff = null;
        await visit(range, left?.range === range ? left.page : undefined);
      }
    } catch (error) {
      if (error instanceof ListingRefused) {
        stopped = true;
        return { done: true, stopped: true };
      }
      throw error;
    }
  };

  return { next, get listings() {
    return listings;
  } };
}
