/**
 * The names under a prefix that sort last, found without walking the store from its first key.
 *
 * A store lists a prefix's keys in order and answers the oldest first, with a cursor for the rest; it
 * has no way back from the end. So the search starts where the newest keys are, near the clock, and
 * works backwards:
 *
 * - the widest aligned range of the clock's timestamp that one page holds whole is read, and its last
 *   keys are the newest; if they are not enough, the ranges before it, one at a time;
 * - a range too full for a page (`newestOfDense`) is entered at its last key shown, which is the
 *   oldest key of the part that holds the newest: the widest range around that key that a page holds
 *   whole is read, then what lies after it, up to the range's end;
 * - every listing counts against a budget; when it runs out, `exhausted` says the answer is cut short.
 *   What was found by then is still the newest of what was seen.
 *
 * A key is a timestamp in full (`timestampDigits` characters, a number without leading zeros lost),
 * then anything; each position has its alphabet, lowest first. Keys dated beyond the clock are not
 * answered, and ranges above the clock's are not searched.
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

  /** One range's first page that shows a key, or its last empty one. Null when the budget is spent. */
  const listRange = async (scope: string): Promise<Page | null> => {
    let cursor: string | undefined;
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

  /** A page's newest keys, as many as are wanted. */
  const newestOf = (page: Page): string[] => page.keys.slice(Math.max(0, page.keys.length - want)).map((key) => key.name);

  /** Keep the newest of what was seen: a later key displaces an earlier one. */
  const add = (keys: string[]): void => {
    if (keys.length === 0) return;
    names.push(...keys);
    names.sort();
    if (names.length > want) names = names.slice(names.length - want);
  };

  /** The range after `range`, while it lies inside `within`; null at its end. */
  const rangeAfter = (range: string, within: string): string | null => {
    const alphabet = shape.alphabetAt(range.length - prefix.length - 1);
    const next = alphabet[alphabet.indexOf(range[range.length - 1]!) + 1];
    if (next === undefined) return null;
    const after = `${range.slice(0, -1)}${next}`;
    return after.startsWith(within) ? after : null;
  };

  /** The newest keys of a range too full for a page. `page` is the range's first page. */
  const newestOfDense = async (scope: string, page: Page): Promise<void> => {
    // The oldest key of the part that holds the newest: nothing before it is needed, for a page of
    // newer keys was seen.
    const pivot = page.keys[page.keys.length - 1]!.name;
    let around = scope;
    for (let level = scope.length - prefix.length + 1; ; level++) {
      const deeper = prefix + pivot.slice(prefix.length, prefix.length + level);
      // The pivot is a whole key that others extend: not a shape this search knows. Stop there.
      const last = deeper === around;
      around = deeper;
      const held = await listRange(around);
      if (held === null) {
        exhausted = true;
        return;
      }
      if (hides(held) || showsNothing(held)) return;
      if (held.list_complete || last) {
        add(newestOf(held));
        // What lies after, up to the end of the range, is newer still.
        for (let after = rangeAfter(around, scope); after !== null; after = rangeAfter(after, scope)) {
          const later = await listRange(after);
          if (later === null) {
            exhausted = true;
            return;
          }
          if (hides(later)) return;
          if (showsNothing(later)) continue;
          if (later.list_complete) {
            add(newestOf(later));
            continue;
          }
          await newestOfDense(after, later);
          if (exhausted) return;
        }
        return;
      }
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
      if (exhausted) return;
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
      if (!exhausted) await walkBack(range);
    }
  }

  const dated = (name: string) => name.slice(prefix.length, prefix.length + digits);
  return { names: names.filter((name) => dated(name) <= clock), listings, exhausted, hidden };
}
