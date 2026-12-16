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
 *   What was found by then is still the newest of what was seen.
 *
 * A key is a timestamp in full (`timestampDigits` characters, a number written without leading zeros
 * lost), then anything. Keys dated beyond the clock are not answered, and ranges above the clock's are
 * not searched. A page that shows no key while saying there are more hides its range: `hidden` says
 * so, and what was found is then not known to be the newest.
 */
export interface KeyShape {
  /** How many leading positions of a key after its prefix form its timestamp. */
  timestampDigits: number;
  /** The characters a position may hold, lowest first. */
  alphabetAt: (position: number) => string;
  /** How many further pages to follow when a page shows no key and says there are more. */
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

  /** One range's page from `start` (its first when omitted) that shows a key, or its last empty one. Null when the budget is spent. */
  const listRange = async (scope: string, start?: string): Promise<Page | null> => {
    let cursor: string | undefined = start;
    for (let step = 0; ; step++) {
      if (listings >= maxListings) return null;
      listings++;
      const page = await kv.list({ prefix: scope, limit: shape.pageSize, cursor });
      if (page.keys.length > 0 || page.list_complete || step >= shape.emptyPageSteps) return page;
      cursor = (page as { cursor?: string }).cursor || undefined;
    }
  };

  const showsNothing = (page: Page): boolean => page.keys.length === 0;

  /** A page that shows no key while saying there are more: the store hides the range. */
  const hides = (page: Page): boolean => {
    if (page.keys.length > 0 || page.list_complete) return false;
    hidden = true;
    return true;
  };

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
      if (hides(next)) return;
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
      if (hides(page)) return;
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
    page = await listRange(prefix + range);
    if (page === null) {
      exhausted = true;
      stopped = true;
      break;
    }
    if (hides(page)) {
      stopped = true;
      break;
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

  return { names: names.filter((name) => beforeClock(name)), listings, exhausted, hidden };
}
