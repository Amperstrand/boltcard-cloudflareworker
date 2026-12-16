import { test, expect, type Page, type Route } from "@playwright/test";
import { MOCK_NDEF_READER_SCRIPT, buildNfcUrl } from "./support/mock-ndef-reader.js";

/*
 * Issue #140: the /login page runs one card flow at a time. A flow is a server
 * validation plus any request it triggers (the wipe confirmation's terminate).
 * A tap during a running flow is ignored; a flow that has run for 30 s or more
 * counts as hung and the next tap supersedes it, whatever that tap is.
 *
 * Every wait below is a state barrier, never a timed sleep (one exception, named where it is:
 * a wait past the page's own 1.5 s timer, to assert that it changed nothing):
 *  - `loginPosts()` reads the page's own fetch counter, so "the ignored tap
 *    started no request" is checked in page state right after the tap; the
 *    same probe counts client-error reports (`clientErrors()`).
 *  - `quiesced()` waits until every fetch the page started has answered and
 *    every JSON body it asked for has been parsed. The handlers that consume a
 *    parsed body are microtasks of the same checkpoint, so they have run before
 *    the poll can observe quiescence.
 */

const BUSY_NOTICE = "Still processing the previous card. Wait for it to finish, then tap again.";

/** Moves both clocks the page reads: the scanner debounce (Date.now) and the flow bound (performance.now). */
const CLOCK_OFFSET_SCRIPT = `
(function() {
  var origDateNow = Date.now.bind(Date);
  var origPerfNow = performance.now.bind(performance);
  window.__testClock = { wallOffsetMs: 0, monoOffsetMs: 0 };
  Date.now = function() { return origDateNow() + window.__testClock.wallOffsetMs; };
  performance.now = function() { return origPerfNow() + window.__testClock.monoOffsetMs; };
})();
`;

/**
 * Counts every fetch() the page starts, every JSON body it asks for, the POSTs
 * to /login, and the client-error reports whose source is login.js (beacon or
 * fetch fallback). The source filter is what isolates the page under test from
 * the scanner (nfc.js); `scannerErrors` counts the scanner's own reports.
 */
const FETCH_PROBE_SCRIPT = `
(function() {
  var probe = { started: 0, answered: 0, bodies: 0, settled: 0, loginPosts: 0, clientErrors: 0, scannerErrors: 0 };
  window.__fetchProbe = probe;
  function countLoginError(url, data) {
    if (String(url).indexOf('/api/client-error') === -1) return;
    var body = String(data == null ? '' : data);
    if (body.indexOf('login.js') !== -1) probe.clientErrors++;
    if (body.indexOf('nfc.js') !== -1) probe.scannerErrors++;
  }
  var origFetch = window.fetch;
  window.fetch = function(resource) {
    probe.started++;
    if (String(resource).endsWith('/login')) probe.loginPosts++;
    countLoginError(resource, arguments[1] && arguments[1].body);
    return origFetch.apply(this, arguments).then(
      function(resp) { probe.answered++; return resp; },
      function(err) { probe.answered++; throw err; });
  };
  var origJson = Response.prototype.json;
  Response.prototype.json = function() {
    probe.bodies++;
    return origJson.call(this).then(
      function(value) { probe.settled++; return value; },
      function(err) { probe.settled++; throw err; });
  };
  if (navigator.sendBeacon) {
    var origBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function(url, data) {
      countLoginError(url, data);
      return origBeacon.apply(null, arguments);
    };
  }
})();
`;

interface TestClock {
  wallOffsetMs: number;
  monoOffsetMs: number;
}

interface FetchProbe {
  started: number;
  answered: number;
  bodies: number;
  settled: number;
  loginPosts: number;
  clientErrors: number;
  scannerErrors: number;
}

interface LoginCall {
  payload: Record<string, unknown>;
  route: Route;
}

type Payload = Record<string, unknown>;

// ─── Page-side instruments ───────────────────────────────────────────────────

async function installMockNdef(page: Page): Promise<void> {
  await page.addInitScript({ content: CLOCK_OFFSET_SCRIPT });
  await page.addInitScript({ content: FETCH_PROBE_SCRIPT });
  await page.addInitScript({ content: MOCK_NDEF_READER_SCRIPT });
  // Same service-worker neutralisation as support/nfc-test-fixtures.ts: the mocked
  // /login answers must reach the page untouched.
  await page.addInitScript({
    content:
      "if(navigator.serviceWorker){navigator.serviceWorker.register=function(){return Promise.resolve()};" +
      "navigator.serviceWorker.getRegistrations=function(){return Promise.resolve([])};}",
  });
  await page.route(/\/sw\.js(\?|$)/, (route) => route.abort());
  await page.route(/\/sw-register\.js(\?|$)/, (route) => route.abort());
}

async function advanceClock(page: Page, ms: number): Promise<void> {
  await page.evaluate((delta) => {
    const clock = (window as unknown as { __testClock: TestClock }).__testClock;
    clock.wallOffsetMs += delta;
    clock.monoOffsetMs += delta;
  }, ms);
}

async function stepWallClockBack(page: Page, ms: number): Promise<void> {
  await page.evaluate((delta) => {
    (window as unknown as { __testClock: TestClock }).__testClock.wallOffsetMs -= delta;
  }, ms);
}

/** One animation frame: lets the page finish delivering a reading before the test reads page state. */
async function tapDelivered(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const raf = (window as unknown as { requestAnimationFrame: (cb: () => void) => number }).requestAnimationFrame;
        raf(() => resolve());
      })
  );
}

function loginPosts(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __fetchProbe: FetchProbe }).__fetchProbe.loginPosts);
}

function clientErrors(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __fetchProbe: FetchProbe }).__fetchProbe.clientErrors);
}

/** Client-error reports whose source is the shared scanner (nfc.js). */
function scannerErrors(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __fetchProbe: FetchProbe }).__fetchProbe.scannerErrors);
}

/**
 * Every fetch answered and every JSON body parsed: the page has applied every
 * answer it received. Holds for work the handlers do synchronously after a
 * parsed body (a render, a follow-up fetch): that runs in the same microtask
 * checkpoint, before a poll can observe quiescence. Work deferred with a timer
 * is NOT covered.
 */
async function quiesced(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const probe = (window as unknown as { __fetchProbe: FetchProbe }).__fetchProbe;
    return probe.started === probe.answered && probe.bodies === probe.settled;
  });
}

/** At least `n` JSON bodies parsed; the handlers of the nth have run (same microtask checkpoint). */
async function jsonBodiesSettled(page: Page, n: number): Promise<void> {
  await page.waitForFunction(
    (expected) => (window as unknown as { __fetchProbe: FetchProbe }).__fetchProbe.settled >= expected,
    n
  );
}

// ─── Taps ────────────────────────────────────────────────────────────────────

const uid = (n: number): string => `04c1000000000${n}`;
const uidText = (n: number): string => `UID: ${uid(n).toUpperCase()}`;
const serial = (n: number): string => `04:c1:00:00:00:00:0${n}`;

async function simulateUrlTap(page: Page, url: string, n: number): Promise<void> {
  await page.evaluate(
    ({ u, s }) => {
      (window as unknown as { __mockNFC: { simulateTap: (url: string, serial?: string) => void } }).__mockNFC.simulateTap(u, s);
    },
    { u: url, s: serial(n) }
  );
  await tapDelivered(page);
}

/** A card whose NDEF message carries `url`, as a programmed NTAG 424 presents it. */
async function tapCard(page: Page, n: number): Promise<void> {
  const digit = n.toString(16);
  await simulateUrlTap(page, buildNfcUrl("https://example.com", digit.repeat(32), digit.repeat(16)), n);
}

/** A card without an NDEF URL: only the serial number is delivered. */
async function tapBlank(page: Page, n: number): Promise<void> {
  await page.evaluate((s) => {
    const readers = (window as unknown as {
      __mockNFC: { _readers: Array<{ _active: boolean; onreading?: (event: unknown) => unknown }> };
    }).__mockNFC._readers.slice();
    const event = { serialNumber: s, message: { records: [] } };
    for (const reader of readers) {
      if (reader._active && typeof reader.onreading === "function") reader.onreading(event);
    }
  }, serial(n));
  await tapDelivered(page);
}

/** The page has started `n` POSTs to /login: the taps so far were really delivered. */
async function loginPostsReached(page: Page, n: number): Promise<void> {
  await expect.poll(() => loginPosts(page), `the page must have started ${n} POST(s) to /login`).toBe(n);
}

/**
 * Re-arm the page's scanner exactly the way the "tap card to scan again" button
 * does (the delegated `rescan` action). The page disarms the scanner after a
 * successful validation, so a test of the guard "while a follow-up request is in
 * flight" must not depend on that disarm.
 */
async function rescan(page: Page): Promise<void> {
  await page.evaluate(() => {
    const btn = document.querySelector('[data-action="rescan"]') as { click?: () => void } | null;
    if (!btn || typeof btn.click !== "function") throw new Error("no rescan button on the page");
    btn.click();
  });
  await expect(page.locator("#scan-status")).toHaveText("Scanning... tap your card");
}

// ─── Mocked server ───────────────────────────────────────────────────────────

async function openLogin(page: Page): Promise<void> {
  await page.goto("/login", { waitUntil: "domcontentloaded" });
  await expect(page.locator("#scan-status")).toContainText(/Scanning/i);
}

async function json(route: Route, body: unknown, status = 200): Promise<void> {
  await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

/** A promise the test resolves by hand to hold (or later fail) one request. */
function gate(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function mockLogin(page: Page, answer: (call: LoginCall) => Promise<void>): Promise<LoginCall[]> {
  const calls: LoginCall[] = [];
  await page.route("**/login", async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    const call: LoginCall = { payload: route.request().postDataJSON() as Payload, route };
    calls.push(call);
    await answer(call);
  });
  return calls;
}

const isValidation = (p: Payload): boolean => typeof p.p === "string";
const isLookup = (p: Payload): boolean => typeof p.uid === "string" && !p.action;
const isTerminate = (p: Payload): boolean => p.action === "terminate";
const count = (calls: LoginCall[], is: (p: Payload) => boolean): number => calls.filter((c) => is(c.payload)).length;

const privateCard = (n: number, balance: number) => ({
  success: true,
  uidHex: uid(n),
  counterValue: 1,
  cardType: "fakewallet",
  cmacValid: true,
  issuerKey: "dev-01",
  k0: "11".repeat(16),
  k1: "22".repeat(16),
  k2: "33".repeat(16),
  k3: "44".repeat(16),
  k4: "55".repeat(16),
  ndef: `https://example.com/?p=${n.toString(16).repeat(32)}&c=${n.toString(16).repeat(16)}`,
  compromised: false,
  public: false,
  deployed: true,
  cardState: "active",
  balance,
  keyVersion: 1,
  tapHistory: [],
});

const uidCard = (n: number, cardState: string) => ({
  success: true,
  uidHex: uid(n),
  deployed: true,
  cardState,
  keyVersion: 1,
});

const terminated = (n: number) => ({ success: true, uidHex: uid(n), cardState: "terminated", keyVersion: 2 });

// ─── Tests ───────────────────────────────────────────────────────────────────

test.describe("Login page one card flow at a time (issue #140)", () => {
  test("a second URL tap during an in-flight validation starts no second POST /login and the first card's view wins", async ({ page }) => {
    await installMockNdef(page);
    const first = gate();
    const calls = await mockLogin(page, async ({ payload, route }) => {
      if (payload.p === "1".repeat(32)) {
        await first.promise;
        await json(route, privateCard(1, 500));
        return;
      }
      await json(route, privateCard(2, 999));
    });

    await openLogin(page);
    await tapCard(page, 1);
    await loginPostsReached(page, 1);
    await advanceClock(page, 4000);
    await tapCard(page, 2);

    expect(await loginPosts(page), "second tap while first is in flight must not fire a second POST /login").toBe(1);
    await expect(page.locator("#scan-status")).toHaveText(BUSY_NOTICE);

    first.resolve();
    await quiesced(page);

    await expect(page.locator("#private-view")).toBeVisible();
    await expect(page.locator("#priv-uid-display")).toHaveText(uidText(1));
    await expect(page.locator("#priv-balance")).toHaveText("500");
    expect(count(calls, isValidation)).toBe(1);
  });

  test("a second blank tap during an in-flight wipe_requested lookup confirms the wipe once", async ({ page }) => {
    await installMockNdef(page);
    const lookup = gate();
    const calls = await mockLogin(page, async ({ payload, route }) => {
      if (isTerminate(payload)) {
        await json(route, terminated(3));
        return;
      }
      await lookup.promise;
      await json(route, uidCard(3, "wipe_requested"));
    });

    await openLogin(page);
    await tapBlank(page, 3);
    await loginPostsReached(page, 1);
    await advanceClock(page, 4000);
    await tapBlank(page, 3);

    expect(await loginPosts(page), "second tap while the lookup is in flight must not fire a second POST /login").toBe(1);
    await expect(page.locator("#scan-status")).toHaveText(BUSY_NOTICE);

    lookup.resolve();
    await quiesced(page);

    expect(count(calls, isTerminate), "a wipe_requested card must receive exactly one terminate request").toBe(1);
    await expect(page.locator("#terminated-view")).toBeVisible();
    await expect(page.locator("#term-uid-display")).toHaveText(uidText(3));
  });

  test("the guard spans the follow-up request: a tap while the wipe confirmation is in flight starts nothing", async ({ page }) => {
    await installMockNdef(page);
    const confirm = gate();
    const calls = await mockLogin(page, async ({ payload, route }) => {
      if (isTerminate(payload)) {
        await confirm.promise;
        await json(route, terminated(5));
        return;
      }
      await json(route, uidCard(5, "wipe_requested"));
    });

    await openLogin(page);
    await tapBlank(page, 5);
    await loginPostsReached(page, 2);

    await rescan(page);
    await advanceClock(page, 4000);
    await tapBlank(page, 5);

    expect(await loginPosts(page), "tap during the in-flight wipe confirmation must not start a lookup").toBe(2);
    await expect(page.locator("#scan-status")).toHaveText(BUSY_NOTICE);

    confirm.resolve();
    await quiesced(page);

    expect(count(calls, isLookup)).toBe(1);
    expect(count(calls, isTerminate)).toBe(1);
    await expect(page.locator("#terminated-view")).toBeVisible();
    await expect(page.locator("#term-uid-display")).toHaveText(uidText(5));
  });

  test("a hung validation is superseded: its late answer does not render over the newer card", async ({ page }) => {
    await installMockNdef(page);
    const hung = gate();
    const calls = await mockLogin(page, async ({ payload, route }) => {
      if (payload.p === "6".repeat(32)) {
        await hung.promise;
        await json(route, privateCard(6, 600));
        return;
      }
      await json(route, privateCard(7, 700));
    });

    await openLogin(page);
    await tapCard(page, 6);
    await loginPostsReached(page, 1);
    await advanceClock(page, 31000);
    await tapCard(page, 7);

    await expect(page.locator("#private-view")).toBeVisible();
    await expect(page.locator("#priv-uid-display")).toHaveText(uidText(7));

    hung.resolve();
    await quiesced(page);

    await expect(page.locator("#priv-uid-display")).toHaveText(uidText(7));
    await expect(page.locator("#priv-balance")).toHaveText("700");
    expect(count(calls, isValidation)).toBe(2);
  });

  test("a hung UID lookup is superseded: its late answer does not render over the newer card", async ({ page }) => {
    await installMockNdef(page);
    const hung = gate();
    await mockLogin(page, async ({ payload, route }) => {
      if (payload.uid === uid(8)) {
        await hung.promise;
        await json(route, uidCard(8, "terminated"));
        return;
      }
      await json(route, uidCard(9, "terminated"));
    });

    await openLogin(page);
    await tapBlank(page, 8);
    await loginPostsReached(page, 1);
    await advanceClock(page, 31000);
    await tapBlank(page, 9);

    await expect(page.locator("#terminated-view")).toBeVisible();
    await expect(page.locator("#term-uid-display")).toHaveText(uidText(9));

    hung.resolve();
    await quiesced(page);

    await expect(page.locator("#terminated-view")).toBeVisible();
    await expect(page.locator("#term-uid-display")).toHaveText(uidText(9));
  });

  test("a hung wipe confirmation is superseded: its late answer does not render over the newer card", async ({ page }) => {
    await installMockNdef(page);
    const hung = gate();
    await mockLogin(page, async ({ payload, route }) => {
      if (isTerminate(payload)) {
        await hung.promise;
        await json(route, terminated(4));
        return;
      }
      await json(route, uidCard(payload.uid === uid(4) ? 4 : 8, payload.uid === uid(4) ? "wipe_requested" : "active"));
    });

    await openLogin(page);
    await tapBlank(page, 4);
    await loginPostsReached(page, 2);

    await advanceClock(page, 31000);
    await rescan(page);
    await tapBlank(page, 8);

    await expect(page.locator("#wiped-detection-view")).toBeVisible();
    await expect(page.locator("#wiped-uid-display")).toHaveText(uidText(8));

    hung.resolve();
    await quiesced(page);

    await expect(page.locator("#wiped-detection-view")).toBeVisible();
    await expect(page.locator("#wiped-uid-display")).toHaveText(uidText(8));
    await expect(page.locator("#terminated-view")).toBeHidden();
  });

  test("a tap that starts no request still supersedes a hung flow", async ({ page }) => {
    await installMockNdef(page);
    const hung = gate();
    await mockLogin(page, async ({ route }) => {
      await hung.promise;
      await json(route, privateCard(6, 600));
    });

    await openLogin(page);
    await tapCard(page, 6);
    await loginPostsReached(page, 1);
    await advanceClock(page, 31000);
    await simulateUrlTap(page, "https://example.com/no-params", 6);
    await expect(page.locator("#error-box")).toContainText("Card URL missing p/c parameters");

    hung.resolve();
    await quiesced(page);

    await expect(page.locator("#login-view")).toBeVisible();
    await expect(page.locator("#private-view")).toBeHidden();
    await expect(page.locator("#error-box")).toContainText("Card URL missing p/c parameters");
  });

  test("a stale flow settling while a newer flow is in flight does not release the newer flow", async ({ page }) => {
    await installMockNdef(page);
    const stale = gate();
    const newer = gate();
    await mockLogin(page, async ({ payload, route }) => {
      if (payload.p === "1".repeat(32)) {
        await stale.promise;
        await json(route, privateCard(1, 100));
        return;
      }
      if (payload.p === "2".repeat(32)) {
        await newer.promise;
        await json(route, privateCard(2, 200));
        return;
      }
      await json(route, privateCard(3, 300));
    });

    await openLogin(page);
    await tapCard(page, 1);
    await loginPostsReached(page, 1);
    await advanceClock(page, 31000);
    await tapCard(page, 2);
    await loginPostsReached(page, 2);

    stale.resolve();
    await jsonBodiesSettled(page, 1);

    await advanceClock(page, 4000);
    await tapCard(page, 3);

    expect(await loginPosts(page), "a stale flow settling must not release the newer flow").toBe(2);
    await expect(page.locator("#scan-status")).toHaveText(BUSY_NOTICE);

    newer.resolve();
    await quiesced(page);

    await expect(page.locator("#private-view")).toBeVisible();
    await expect(page.locator("#priv-uid-display")).toHaveText(uidText(2));
    await expect(page.locator("#priv-balance")).toHaveText("200");
  });

  test("a wall-clock step backwards does not stretch the hung bound", async ({ page }) => {
    await installMockNdef(page);
    const hung = gate();
    await mockLogin(page, async ({ payload, route }) => {
      if (payload.p === "4".repeat(32)) {
        await hung.promise;
        await json(route, privateCard(4, 400));
        return;
      }
      await json(route, privateCard(2, 200));
    });

    await openLogin(page);
    await tapCard(page, 4);
    await loginPostsReached(page, 1);
    await stepWallClockBack(page, 10000);
    await advanceClock(page, 31000);
    await tapCard(page, 2);

    await expect(page.locator("#private-view")).toBeVisible();
    await expect(page.locator("#priv-uid-display")).toHaveText(uidText(2));

    hung.resolve();
    await quiesced(page);

    await expect(page.locator("#priv-uid-display")).toHaveText(uidText(2));
    await expect(page.locator("#priv-balance")).toHaveText("200");
  });

  for (const kind of ["url", "uid", "wipe"] as const) {
    const label = { url: "URL validation", uid: "UID lookup", wipe: "wipe confirmation" }[kind];

    test(`a superseded flow's failed ${label} renders nothing and is not reported`, async ({ page }) => {
      await installMockNdef(page);
      const hungCard = kind === "url" ? 1 : 4;
      const newerCard = 2;
      const hung = gate();
      await mockLogin(page, async ({ payload, route }) => {
        const isHung =
          kind === "url"
            ? payload.p === "1".repeat(32)
            : kind === "uid"
              ? payload.uid === uid(hungCard)
              : isTerminate(payload);
        if (isHung) {
          await hung.promise;
          await route.abort();
          return;
        }
        if (isValidation(payload)) {
          await json(route, privateCard(newerCard, 200));
          return;
        }
        const isHungCard = payload.uid === uid(hungCard);
        // hung card: "wipe" needs its wipe_requested answer to trigger the held terminate;
        // newer card: "wipe" lands on the wiped-detection view, "uid" on the terminated view.
        const cardState = isHungCard
          ? kind === "wipe"
            ? "wipe_requested"
            : "terminated"
          : kind === "wipe"
            ? "active"
            : "terminated";
        await json(route, uidCard(isHungCard ? hungCard : newerCard, cardState));
      });

      await openLogin(page);
      if (kind === "url") await tapCard(page, hungCard);
      else await tapBlank(page, hungCard);
      await loginPostsReached(page, kind === "wipe" ? 2 : 1);

      await advanceClock(page, 31000);
      if (kind === "wipe") await rescan(page);
      if (kind === "url") await tapCard(page, newerCard);
      else await tapBlank(page, newerCard);

      const view = kind === "url" ? "#private-view" : kind === "uid" ? "#terminated-view" : "#wiped-detection-view";
      const uidLine = kind === "url" ? "#priv-uid-display" : kind === "uid" ? "#term-uid-display" : "#wiped-uid-display";
      await expect(page.locator(view)).toBeVisible();
      await expect(page.locator(uidLine)).toHaveText(uidText(newerCard));

      hung.resolve();
      await quiesced(page);

      expect(await clientErrors(page), "a superseded flow's failure must not be reported as a client error").toBe(0);
      await expect(page.locator(view)).toBeVisible();
      await expect(page.locator(uidLine)).toHaveText(uidText(newerCard));
      await expect(page.locator("#private-error-box")).toBeHidden();
      await expect(page.locator("#private-error-msg")).toHaveText("");
      await expect(page.locator("#error-msg")).toHaveText("");
    });
  }

  for (const kind of ["url", "uid"] as const) {
    const label = kind === "url" ? "validation" : "UID lookup";

    test(`a failed ${label} releases the flow so the next tap succeeds`, async ({ page }) => {
      await installMockNdef(page);
      await mockLogin(page, async ({ payload, route }) => {
        if (isValidation(payload)) {
          // first card (p = 1…) is refused, the second (p = 2…) succeeds
          if (payload.p === "1".repeat(32)) await json(route, { success: false, reason: "Card not found" }, 403);
          else await json(route, privateCard(2, 999));
          return;
        }
        if (payload.uid === uid(4)) await json(route, { success: false, reason: "Card not found" }, 403);
        else await json(route, uidCard(2, "terminated"));
      });

      await openLogin(page);
      if (kind === "url") await tapCard(page, 1);
      else await tapBlank(page, 4);
      await loginPostsReached(page, 1);
      await expect(page.locator("#error-box")).toContainText("Card not found");

      await advanceClock(page, 4000);
      if (kind === "url") await tapCard(page, 2);
      else await tapBlank(page, 2);

      const view = kind === "url" ? "#private-view" : "#terminated-view";
      const uidLine = kind === "url" ? "#priv-uid-display" : "#term-uid-display";
      await expect(page.locator(view)).toBeVisible();
      await expect(page.locator(uidLine)).toHaveText(uidText(2));
    });
  }

  // ─── Follow-ups of the guard (#145, #146) ──────────────────────────────────

  test.describe("follow-ups of the guard (#145, #146)", () => {
    test("an ignored tap leaves the debounce window as it was: the retry right after the flow fails is taken (#145)", async ({
      page,
    }) => {
      await installMockNdef(page);
      const first = gate();
      const calls = await mockLogin(page, async ({ payload, route }) => {
        if (calls.length === 1) {
          await first.promise;
          await json(route, { success: false, error: "Card not found" }, 403);
          return;
        }
        await json(route, privateCard(1, 500));
      });

      await openLogin(page);
      await tapCard(page, 1);
      await loginPostsReached(page, 1);

      // 3.5 s in: an impatient second tap of the same card. The page ignores it.
      await advanceClock(page, 3500);
      await tapCard(page, 1);
      expect(await loginPosts(page), "a tap during a running flow starts no request").toBe(1);
      await expect(page.locator("#scan-status")).toHaveText(BUSY_NOTICE);

      // The flow fails, and the page says to tap again. The operator does, one second later.
      first.resolve();
      await quiesced(page);
      await expect(page.locator("#scan-status")).toHaveText("Failed. Tap card to retry.");
      await advanceClock(page, 1000);
      await tapCard(page, 1);

      // 4.5 s after the first tap, 1 s after the ignored one: taken. The ignored tap did not
      // restart the scanner's 3 s window.
      await loginPostsReached(page, 2);
      await expect(page.locator("#private-view")).toBeVisible();
      await expect(page.locator("#priv-uid-display")).toHaveText(uidText(1));
      expect(count(calls, isValidation)).toBe(2);
    });

    test("a blank tap posts no client-error report of its own (#145)", async ({ page }) => {
      await installMockNdef(page);
      await mockLogin(page, async ({ route }) => {
        await json(route, uidCard(2, "active"));
      });

      await openLogin(page);
      await tapBlank(page, 2);

      await loginPostsReached(page, 1);
      await quiesced(page);
      // A card without an NDEF URL is read by its serial number: a supported input, not a failure.
      expect(await scannerErrors(page), "a blank tap must not be reported as a failed URL extraction").toBe(0);
      await expect(page.locator("#wiped-detection-view")).toBeVisible();
      await expect(page.locator("#wiped-uid-display")).toHaveText(uidText(2));
    });

    test("a blank tap of a card that a tap discovered is asked to confirm the wipe as an active one is, and the view names that state (issue #208)", async ({ page }) => {
      await installMockNdef(page);
      await mockLogin(page, async ({ route }) => {
        await json(route, uidCard(3, "discovered"));
      });

      await openLogin(page);
      await tapBlank(page, 3);

      await loginPostsReached(page, 1);
      await quiesced(page);
      await expect(page.locator("#wiped-detection-view")).toBeVisible();
      await expect(page.locator("#wiped-uid-display")).toHaveText(uidText(3));
      await expect(page.locator("#wiped-state")).toHaveText("discovered");
      await expect(page.locator("#wiped-state-detail")).toHaveText("discovered");
    });

    test("the delayed terminated view of a confirmed card does not land over a newly scanned card (#146)", async ({
      page,
    }) => {
      await installMockNdef(page);
      const calls = await mockLogin(page, async ({ payload, route }) => {
        if (isTerminate(payload)) {
          await json(route, { success: true, keyVersion: 2 });
          return;
        }
        await json(route, uidCard(payload.uid === uid(4) ? 4 : 5, "active"));
      });

      await openLogin(page);
      await tapBlank(page, 4);
      await loginPostsReached(page, 1);
      await expect(page.locator("#wiped-uid-display")).toHaveText(uidText(4));

      // The operator says the card has been wiped. The page terminates it and shows the
      // terminated view a second and a half later.
      await page.click('[data-action="confirm-wiped"]');
      await loginPostsReached(page, 2);
      await quiesced(page);
      await expect(page.locator("#wiped-confirm-status")).toContainText("Card terminated");

      // Inside that second and a half: scan again, and another card comes.
      await rescan(page);
      await advanceClock(page, 3000);
      await tapBlank(page, 5);
      await loginPostsReached(page, 3);
      await quiesced(page);
      await expect(page.locator("#wiped-detection-view")).toBeVisible();
      await expect(page.locator("#wiped-uid-display")).toHaveText(uidText(5));

      // The page's own timer (1,500 ms of real time) fires here: it must change nothing.
      await page.waitForTimeout(1800);
      await expect(page.locator("#terminated-view")).toBeHidden();
      await expect(page.locator("#wiped-detection-view")).toBeVisible();
      await expect(page.locator("#wiped-uid-display")).toHaveText(uidText(5));
      expect(count(calls, isTerminate), "the second card is not terminated by the first card's confirmation").toBe(1);
    });

    test("a late top-up answer after a rescan changes nothing on the new card's view (#146)", async ({ page }) => {
      await installMockNdef(page);
      const topUp = gate();
      const calls = await mockLogin(page, async ({ payload, route }) => {
        if (payload.action === "top-up") {
          await topUp.promise;
          await json(route, { success: true, balance: 1500, message: "Top-up successful" });
          return;
        }
        await json(route, privateCard(payload.p === "1".repeat(32) ? 1 : 2, payload.p === "1".repeat(32) ? 500 : 700));
      });

      await openLogin(page);
      await tapCard(page, 1);
      await expect(page.locator("#private-view")).toBeVisible();
      await expect(page.locator("#priv-balance")).toHaveText("500");

      await page.fill("#topup-amount", "1000");
      await page.click('[data-action="topup"]');
      await loginPostsReached(page, 2);
      await expect(page.locator('[data-action="topup"]')).toBeDisabled();

      // Scan again while the top-up is in flight: another card, its own balance. (The held top-up
      // keeps one request open, so the page is not quiesced here; the view is the barrier.)
      await rescan(page);
      // Nothing of the first card's top-up is left, before any card is scanned.
      await expect(page.locator("#topup-status")).toHaveText("");
      await expect(page.locator("#topup-amount")).toHaveValue("");
      await advanceClock(page, 3000);
      await tapCard(page, 2);
      await loginPostsReached(page, 3);
      await expect(page.locator("#priv-uid-display")).toHaveText(uidText(2));
      await expect(page.locator("#priv-balance")).toHaveText("700");
      topUp.resolve();
      await quiesced(page);

      await expect(page.locator("#priv-uid-display")).toHaveText(uidText(2));
      await expect(page.locator("#priv-balance")).toHaveText("700");
      await expect(page.locator("#topup-status")).toBeHidden();
      await expect(page.locator('[data-action="topup"]')).toBeEnabled();
      expect(count(calls, (p) => p.action === "top-up")).toBe(1);
    });

    for (const answer of [
      { what: "an error page", status: 502, contentType: "text/html", body: "<html><body>bad gateway</body></html>" },
      { what: "an empty body", status: 200, contentType: "application/json", body: "" },
      { what: "a bare value", status: 200, contentType: "application/json", body: "42" },
    ]) {
      test(`a top-up answered with ${answer.what} is reported, and shown as an error (#146)`, async ({ page }) => {
        await installMockNdef(page);
        await mockLogin(page, async ({ payload, route }) => {
          if (payload.action === "top-up") {
            await route.fulfill({ status: answer.status, contentType: answer.contentType, body: answer.body });
            return;
          }
          await json(route, privateCard(1, 500));
        });

        await openLogin(page);
        await tapCard(page, 1);
        await expect(page.locator("#private-view")).toBeVisible();

        await page.fill("#topup-amount", "100");
        await page.click('[data-action="topup"]');
        await quiesced(page);

        expect(await clientErrors(page), "an answer the page could not read is worth a report").toBe(1);
        await expect(page.locator("#topup-status")).toHaveText(`Error: The server sent no JSON object (HTTP ${answer.status})`);
        await expect(page.locator('[data-action="topup"]')).toBeEnabled();
        await expect(page.locator("#priv-balance")).toHaveText("500");
      });
    }

    test("the terminated view is not shown for a confirmed card whose terminate answered after a rescan (#146)", async ({
      page,
    }) => {
      await installMockNdef(page);
      const terminate = gate();
      const calls = await mockLogin(page, async ({ payload, route }) => {
        if (isTerminate(payload)) {
          await terminate.promise;
          await json(route, { success: true, keyVersion: 2 });
          return;
        }
        await json(route, uidCard(payload.uid === uid(4) ? 4 : 5, "active"));
      });

      await openLogin(page);
      await tapBlank(page, 4);
      await loginPostsReached(page, 1);
      await expect(page.locator("#wiped-uid-display")).toHaveText(uidText(4));

      // The terminate is slow; inside it the operator scans again, and another card comes.
      await page.click('[data-action="confirm-wiped"]');
      await loginPostsReached(page, 2);
      await rescan(page);
      await advanceClock(page, 3000);
      await tapBlank(page, 5);
      await loginPostsReached(page, 3);
      await expect(page.locator("#wiped-uid-display")).toHaveText(uidText(5));

      // The first card's terminate answers now: neither its status nor its delayed view may show.
      terminate.resolve();
      await quiesced(page);
      await page.waitForTimeout(1800);
      await expect(page.locator("#terminated-view")).toBeHidden();
      await expect(page.locator("#wiped-detection-view")).toBeVisible();
      await expect(page.locator("#wiped-uid-display")).toHaveText(uidText(5));
      // No "Card terminated" line of the first card appears on the second card's view.
      await expect(page.locator("#wiped-confirm-status")).toBeHidden();
      await expect(page.locator("#wiped-confirm-status")).not.toContainText("Card terminated");
      expect(count(calls, isTerminate)).toBe(1);
    });

    test("a JSON answer that is not an object on a confirmed wipe is said as what it is (#146)", async ({ page }) => {
      await installMockNdef(page);
      await mockLogin(page, async ({ payload, route }) => {
        if (isTerminate(payload)) {
          await json(route, null);
          return;
        }
        await json(route, uidCard(6, "active"));
      });

      await openLogin(page);
      await tapBlank(page, 6);
      await loginPostsReached(page, 1);
      await expect(page.locator("#wiped-uid-display")).toHaveText(uidText(6));

      await page.click('[data-action="confirm-wiped"]');
      await quiesced(page);

      await expect(page.locator("#wiped-confirm-status")).toHaveText("Error: The server sent no JSON object (HTTP 200)");
      await expect(page.locator("#wiped-confirm-btn")).toBeEnabled();
      expect(await clientErrors(page), "an answer the page could not read is worth a report").toBe(1);
    });

    test("a JSON answer that is not an object on a wipe confirmation recovers with a message, not a TypeError (#146)", async ({
      page,
    }) => {
      await installMockNdef(page);
      await mockLogin(page, async ({ payload, route }) => {
        if (isTerminate(payload)) {
          await json(route, null);
          return;
        }
        await json(route, uidCard(3, "wipe_requested"));
      });

      await openLogin(page);
      await tapBlank(page, 3);
      await loginPostsReached(page, 2);
      await quiesced(page);

      await expect(page.locator("#login-view")).toBeVisible();
      await expect(page.locator("#error-box")).toContainText("Wipe confirmation error: The server sent no JSON object (HTTP 200)");
      await expect(page.locator("#error-box")).not.toContainText("Cannot read properties");
      await expect(page.locator("#scan-status")).toHaveText("Error. Tap to retry.");
    });
  });
});
