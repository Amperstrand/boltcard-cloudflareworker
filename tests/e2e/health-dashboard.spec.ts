import { test, expect, type Page } from "@playwright/test";
import { operatorLogin } from "./helpers.js";

interface HealthData {
  system: { kv: string; durableObject: string; overall: string };
  latency: { kvMs: number; doMs: number | null };
  // The cards are counted by their own request, one index page at a time (issue #168).
  cards: null;
  cardsPath: string;
  version: string;
}

interface CardFigures {
  cards: Record<string, number>;
  seen: { last1h: number; last24h: number; last7d: number };
  topBalances: { uid: string; balance: number; state: string; updatedAt: number }[];
  read: { listed: number; unread: number };
}

async function fetchHealthData(page: Page): Promise<HealthData> {
  const resp = await page.request.get("/operator/health/data");
  expect(resp.status()).toBe(200);
  return (await resp.json()) as HealthData;
}

/** Every page of the cards request, added up the way the page adds them up. */
async function fetchCardFigures(page: Page): Promise<CardFigures> {
  const figures: CardFigures = {
    cards: {},
    seen: { last1h: 0, last24h: 0, last7d: 0 },
    topBalances: [],
    read: { listed: 0, unread: 0 },
  };
  let cursor: string | null = null;
  let requests = 0;
  do {
    const resp = await page.request.get(`/operator/health/cards${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
    expect(resp.status()).toBe(200);
    const body = (await resp.json()) as CardFigures & { nextCursor: string | null };
    requests += 1;
    for (const [key, value] of Object.entries(body.cards)) figures.cards[key] = (figures.cards[key] ?? 0) + value;
    figures.seen.last1h += body.seen.last1h;
    figures.seen.last24h += body.seen.last24h;
    figures.seen.last7d += body.seen.last7d;
    figures.read.listed += body.read.listed;
    figures.read.unread += body.read.unread;
    figures.topBalances = figures.topBalances
      .concat(body.topBalances)
      .sort((a, b) => b.balance - a.balance)
      .slice(0, 10);
    cursor = body.nextCursor;
    expect(requests).toBeLessThan(1000);
  } while (cursor);
  return figures;
}

test.describe("/operator/health dashboard (#38)", () => {
  test.describe("Auth Protection", () => {
    test.use({ storageState: { cookies: [], origins: [] } });

    test("unauthenticated page access redirects to login", async ({ page }) => {
      await page.goto("/operator/health", { waitUntil: "domcontentloaded" });
      await page.waitForURL("**/operator/login**", { timeout: 15000 });
      await expect(page.locator('input[name="pin"]')).toBeVisible();
    });

    async function expectRefusedWithoutSession(
      playwright: Pick<typeof import("@playwright/test"), "request">,
      baseURL: string | undefined,
      path: string,
    ) {
      const ctx = await playwright.request.newContext({
        baseURL,
      });
      const resp = await ctx.get(path, { maxRedirects: 0 });
      expect([401, 302, 403]).toContain(resp.status());
      await ctx.dispose();
    }

    test("unauthenticated /operator/health/data is rejected", async ({ playwright, baseURL }) => {
      await expectRefusedWithoutSession(playwright, baseURL, "/operator/health/data");
    });

    test("unauthenticated /operator/health/cards is rejected", async ({ playwright, baseURL }) => {
      await expectRefusedWithoutSession(playwright, baseURL, "/operator/health/cards");
    });
  });

  test.describe("Data endpoint", () => {
    test.beforeEach(async ({ page }) => {
      await operatorLogin(page);
    });

    test("returns latency and the figures that need no card, and names the cards request", async ({ page }) => {
      const data = await fetchHealthData(page);

      expect(["ok", "error"]).toContain(data.system.kv);
      expect(["healthy", "degraded", "down"]).toContain(data.system.overall);
      expect(typeof data.latency.kvMs).toBe("number");
      expect(data.latency.kvMs).toBeGreaterThanOrEqual(0);

      // The figures that need every card are not here: an absent figure must not read as a zero one.
      expect(data.cards).toBeNull();
      expect(data.cardsPath).toBe("/operator/health/cards");
      expect(data).not.toHaveProperty("seen");
      expect(data).not.toHaveProperty("topBalances");
    });

    test("counts the cards one page per request, across every page", async ({ page }) => {
      const figures = await fetchCardFigures(page);

      for (const bucket of [figures.seen.last1h, figures.seen.last24h, figures.seen.last7d]) {
        expect(Number.isInteger(bucket)).toBe(true);
      }
      expect(figures.seen.last24h).toBeGreaterThanOrEqual(figures.seen.last1h);
      expect(figures.seen.last7d).toBeGreaterThanOrEqual(figures.seen.last24h);

      expect(Array.isArray(figures.topBalances)).toBe(true);
      expect(figures.topBalances.length).toBeLessThanOrEqual(10);
      const balances = figures.topBalances.map((c) => c.balance);
      const sorted = [...balances].sort((a, b) => b - a);
      expect(balances).toEqual(sorted);
      for (const card of figures.topBalances) {
        expect(card.balance).toBeGreaterThan(0);
        expect(card.uid).toMatch(/^[0-9a-f]{14}$/);
      }

      expect(figures.read.unread).toBe(0);
      expect(figures.cards.total).toBe(figures.read.listed);
      expect(figures.cards.total).toBeGreaterThanOrEqual(figures.topBalances.length);
    });
  });

  test.describe("Page rendering", () => {
    test.beforeEach(async ({ page }) => {
      await operatorLogin(page);
    });

    test("renders status, latency, activity, and top balances consistent with the API", async ({ page }) => {
      await page.goto("/operator/health", { waitUntil: "domcontentloaded" });

      const badge = page.locator("#status-badge");
      await expect(badge).not.toHaveText("CHECKING", { timeout: 20000 });
      await expect(badge).toHaveText(/HEALTHY|DEGRADED|DOWN/);

      await expect(page.locator("#kv-status")).toHaveText(/OK|ERROR/);
      await expect(page.locator("#kv-latency")).toHaveText(/\d+ ms/);
      await expect(page.locator("#do-latency")).toHaveText(/(\d+ ms|n\/a)/);

      // The cards are counted after the rest; every figure is a number once the count is in.
      await expect(page.locator("#card-total")).toHaveText(/^\d[\d,]*$/, { timeout: 20000 });
      await expect(page.locator("#cards-note")).toHaveText(/^Cards counted at \d{2}:\d{2}:\d{2}\.$/);
      // Every figure was read: nothing is shown as unread.
      await expect(page.locator("#figures-note")).toBeHidden();
      await expect(page.locator("#fin-topup-total")).toHaveText(/^[\d,]+$/);

      for (const id of ["seen-1h", "seen-24h", "seen-7d"]) {
        await expect(page.locator(`#${id}`)).toHaveText(/^\d[\d,]*$/);
      }

      const figures = await fetchCardFigures(page);
      await expect(page.locator("#card-total")).toHaveText(figures.cards.total!.toLocaleString("en-US"));
      const rows = page.locator("#top-balances-tbody tr");
      if (figures.topBalances.length === 0) {
        await expect(page.locator("#no-top-balances")).toBeVisible();
        await expect(rows).toHaveCount(0);
      } else {
        await expect(page.locator("#no-top-balances")).toBeHidden();
        await expect(rows).toHaveCount(figures.topBalances.length, { timeout: 15000 });
        await expect(rows.first()).toContainText(figures.topBalances[0]!.balance.toLocaleString("en-US"));
        await expect(rows.first().locator("td").first()).toContainText(
          figures.topBalances[0]!.uid.slice(0, 10),
        );
      }

      await expect(page.locator("#version")).not.toHaveText("—");
    });

    test("manual refresh reloads data without errors", async ({ page }) => {
      await page.goto("/operator/health", { waitUntil: "domcontentloaded" });
      await expect(page.locator("#status-badge")).not.toHaveText("CHECKING", { timeout: 20000 });
      await expect(page.locator("#card-total")).toHaveText(/^\d[\d,]*$/, { timeout: 20000 });

      await page.locator("#refresh-btn").click();
      await expect(page.locator("#status-badge")).not.toHaveText("CHECKING");
      await expect(page.locator("#card-total")).toHaveText(/^\d[\d,]*$/, { timeout: 20000 });
      await expect(page.locator("#last-updated")).toHaveText(/^Updated \d{2}:\d{2}:\d{2}$/);
      await expect(page.locator("#error-box")).toBeHidden();
    });
  });

  test.describe("Card pages (issue #168)", () => {
    test.beforeEach(async ({ page }) => {
      await operatorLogin(page);
    });

    /** One answer of the cards request, as the Worker shapes it. */
    function pageBody(
      counts: Record<string, number>,
      listed: number,
      nextCursor: string | null,
      unread: number,
    ): CardFigures & { nextCursor: string | null } {
      return {
        cards: counts,
        seen: { last1h: 0, last24h: 0, last7d: 0 },
        topBalances: [],
        read: { listed, unread },
        nextCursor,
      };
    }

    test("adds the pages up and says how many cards could not be read", async ({ page }) => {
      const cursors: string[] = [];
      await page.route("**/operator/health/cards*", async (route) => {
        const cursor = new URL(route.request().url()).searchParams.get("cursor");
        cursors.push(cursor ?? "");
        if (cursor === null) {
          await route.fulfill({
            json: pageBody({ active: 1000, total: 1000 }, 1000, "page-2", 0),
          });
        } else {
          await route.fulfill({
            json: pageBody({ active: 499, terminated: 1, total: 500 }, 503, null, 3),
          });
        }
      });

      await page.goto("/operator/health", { waitUntil: "domcontentloaded" });

      await expect(page.locator("#card-total")).toHaveText("1,500", { timeout: 20000 });
      await expect(page.locator("#card-active")).toHaveText("1,499");
      await expect(page.locator("#card-terminated")).toHaveText("1");
      await expect(page.locator("#cards-note")).toBeVisible();
      await expect(page.locator("#cards-note")).toHaveText(
        /^3 cards could not be read\. The counts are short by that many\. Counted at \d{2}:\d{2}:\d{2}\.$/,
      );
      expect(cursors).toEqual(["", "page-2"]);
    });

    test("keeps what it counted and says when a page could not be read", async ({ page }) => {
      await page.route("**/operator/health/cards*", async (route) => {
        const cursor = new URL(route.request().url()).searchParams.get("cursor");
        if (cursor === null) {
          await route.fulfill({ json: pageBody({ active: 1000, total: 1000 }, 1000, "page-2", 0) });
        } else {
          await route.fulfill({ status: 500, body: "Failed to list cards" });
        }
      });

      await page.goto("/operator/health", { waitUntil: "domcontentloaded" });

      await expect(page.locator("#card-total")).toHaveText("1,000", { timeout: 20000 });
      await expect(page.locator("#cards-note")).toBeVisible();
      await expect(page.locator("#cards-note")).toHaveText(
        "The cards could not be counted (HTTP 500). What is shown is incomplete.",
      );
      // The rest of the page is not held back by it.
      await expect(page.locator("#status-badge")).toHaveText(/HEALTHY|DEGRADED|DOWN/);
      await expect(page.locator("#error-box")).toBeHidden();
    });

    test("shows nothing as counted when the first page could not be read", async ({ page }) => {
      await page.route("**/operator/health/cards*", (route) => route.fulfill({ status: 500, body: "Failed to list cards" }));

      await page.goto("/operator/health", { waitUntil: "domcontentloaded" });

      // Absent figures are a dash, never a zero and never "no cards with balance".
      for (const id of ["card-total", "card-active", "card-discovered", "card-pending", "card-keys-delivered", "card-terminated", "seen-1h", "seen-24h", "seen-7d"]) {
        await expect(page.locator(`#${id}`)).toHaveText("\u2014", { timeout: 20000 });
      }
      await expect(page.locator("#no-top-balances")).toBeHidden();
      await expect(page.locator("#cards-note")).toBeVisible();
      await expect(page.locator("#cards-note")).toHaveText("The cards could not be counted (HTTP 500).");
      await expect(page.locator("#status-badge")).toHaveText(/HEALTHY|DEGRADED|DOWN/);
      await expect(page.locator("#error-box")).toBeHidden();
    });

    test("shows the financial figures as unread when they could not be read", async ({ page }) => {
      await page.route("**/operator/health/data", async (route) => {
        const resp = await route.fetch();
        const data = (await resp.json()) as Record<string, unknown>;
        await route.fulfill({ response: resp, json: { ...data, financials: null, recentEvents: null } });
      });

      await page.goto("/operator/health", { waitUntil: "domcontentloaded" });

      for (const id of ["fin-topup-count", "fin-charge-count", "fin-refund-count", "fin-void-count"]) {
        await expect(page.locator(`#${id}`)).toHaveText("\u2014 txns", { timeout: 20000 });
      }
      for (const id of ["fin-topup-total", "fin-charge-total", "fin-refund-total", "fin-void-total", "fin-outstanding", "fin-net-cash"]) {
        await expect(page.locator(`#${id}`)).toHaveText("\u2014");
      }
      await expect(page.locator("#figures-note")).toBeVisible();
      await expect(page.locator("#figures-note")).toHaveText("The financial summary could not be read. It is not zero.");
      await expect(page.locator("#no-events")).toBeVisible();
      await expect(page.locator("#no-events")).toHaveText("The recent activity could not be read.");
      // The rest of the page is not held back by it.
      await expect(page.locator("#card-total")).toHaveText(/^\d[\d,]*$/, { timeout: 20000 });
    });

    test("keeps the last complete count, and names its time, when the next count fails at its first page", async ({ page }) => {
      let fail = false;
      await page.route("**/operator/health/cards*", async (route) => {
        if (fail) {
          await route.fulfill({ status: 500, body: "Failed to list cards" });
          return;
        }
        await route.fulfill({ json: pageBody({ active: 12, total: 12 }, 12, null, 0) });
      });

      await page.goto("/operator/health", { waitUntil: "domcontentloaded" });
      await expect(page.locator("#card-total")).toHaveText("12", { timeout: 20000 });
      await expect(page.locator("#cards-note")).toHaveText(/^Cards counted at \d{2}:\d{2}:\d{2}\.$/);
      const countedAt = (await page.locator("#cards-note").textContent())!.match(/\d{2}:\d{2}:\d{2}/)![0];

      fail = true;
      await page.locator("#refresh-btn").click();
      await expect(page.locator("#cards-note")).toHaveText(
        `The cards could not be counted again (HTTP 500). Shown: the count of ${countedAt}.`,
      );
      await expect(page.locator("#card-total")).toHaveText("12");
    });

    test("shows dashes, not a half count, once a count has failed half way", async ({ page }) => {
      let calls = 0;
      await page.route("**/operator/health/cards*", async (route) => {
        calls += 1;
        if (calls === 1) {
          await route.fulfill({ json: pageBody({ active: 12, total: 12 }, 12, null, 0) });
        } else if (calls === 2) {
          await route.fulfill({ json: pageBody({ active: 1000, total: 1000 }, 1000, "page-2", 0) });
        } else {
          await route.fulfill({ status: 500, body: "Failed to list cards" });
        }
      });

      await page.goto("/operator/health", { waitUntil: "domcontentloaded" });
      await expect(page.locator("#card-total")).toHaveText("12", { timeout: 20000 });
      await expect(page.locator("#cards-note")).toHaveText(/^Cards counted at \d{2}:\d{2}:\d{2}\.$/);

      // Half way: the pages that came in stay, and are said to be incomplete.
      await page.locator("#refresh-btn").click();
      await expect(page.locator("#card-total")).toHaveText("1,000", { timeout: 20000 });
      await expect(page.locator("#cards-note")).toHaveText("The cards could not be counted (HTTP 500). What is shown is incomplete.");

      // The next count gets no page: nothing is shown as counted, and no time of a count is named.
      await page.locator("#refresh-btn").click();
      await expect(page.locator("#cards-note")).toHaveText("The cards could not be counted (HTTP 500).", { timeout: 20000 });
      await expect(page.locator("#card-total")).toHaveText("\u2014");
    });

    test("counts once when several refreshes arrive while a count is running", async ({ page }) => {
      let cardRequests = 0;
      let hold = false;
      let release = () => {};
      await page.route("**/operator/health/cards*", async (route) => {
        cardRequests += 1;
        if (hold) await new Promise<void>((resolve) => { release = resolve; });
        await route.fulfill({ json: pageBody({ active: 7, total: 7 }, 7, null, 0) });
      });

      await page.goto("/operator/health", { waitUntil: "domcontentloaded" });
      await expect(page.locator("#card-total")).toHaveText("7", { timeout: 20000 });
      await expect(page.locator("#cards-note")).toHaveText(/^Cards counted at \d{2}:\d{2}:\d{2}\.$/);
      expect(cardRequests).toBe(1);

      // Three refreshes while the count they ask for is held: one count serves them all.
      hold = true;
      for (let i = 0; i < 3; i++) {
        await page.locator("#refresh-btn").click();
      }
      await expect.poll(() => cardRequests).toBe(2);
      await page.waitForTimeout(500);
      release();
      await expect(page.locator("#cards-note")).toHaveText(/^Cards counted at \d{2}:\d{2}:\d{2}\.$/, { timeout: 20000 });
      await expect(page.locator("#card-total")).toHaveText("7");
      expect(cardRequests).toBe(2);
    });
    test("says the session ended, for the cards request that is sent to the login page", async ({ page }) => {
      await page.route("**/operator/health/cards*", (route) =>
        route.fulfill({ status: 302, headers: { location: "/operator/login" } }),
      );

      await page.goto("/operator/health", { waitUntil: "domcontentloaded" });

      await expect(page.locator("#cards-note")).toHaveText("The session has ended. Reload the page to sign in again.", {
        timeout: 20000,
      });
      await expect(page.locator("#card-total")).toHaveText("\u2014");
    });
  });

  test.describe("Card pages, counted again in time (issue #168)", () => {
    test.use({ timezoneId: "UTC" });

    test.beforeEach(async ({ page }) => {
      await operatorLogin(page);
    });

    test("counts the cards again after five minutes, and says when it counted them", async ({ page }) => {
      await page.clock.install({ time: new Date("2026-12-15T10:00:00Z") });
      let cardRequests = 0;
      await page.route("**/operator/health/cards*", async (route) => {
        cardRequests += 1;
        await route.continue();
      });

      await page.goto("/operator/health", { waitUntil: "domcontentloaded" });
      await expect(page.locator("#card-total")).toHaveText(/^\d[\d,]*$/, { timeout: 20000 });
      await expect(page.locator("#cards-note")).toHaveText(/^Cards counted at \d{2}:\d{2}:\d{2}\.$/);
      const firstCount = cardRequests;
      expect(firstCount).toBeGreaterThan(0);

      // Four minutes of automatic refreshes: the same count stays, and no card is read again.
      await page.clock.runFor("04:00");
      await expect(page.locator("#last-updated")).toHaveText(/^Updated \d{2}:04:\d{2}$/);
      await expect(page.locator("#cards-note")).toHaveText(/^Cards counted at \d{2}:\d{2}:\d{2}\.$/);
      expect(cardRequests).toBe(firstCount);

      // Six minutes after the first count: counted once more, in full, whatever the number of
      // refreshes that fall due together.
      await page.clock.runFor("02:00");
      await expect(page.locator("#last-updated")).toHaveText(/^Updated \d{2}:06:\d{2}$/);
      await expect(page.locator("#cards-note")).toHaveText(/^Cards counted at \d{2}:06:\d{2}\.$/, { timeout: 20000 });
      await expect(page.locator("#card-total")).toHaveText(/^\d[\d,]*$/);
      expect(cardRequests).toBe(2 * firstCount);
    });
  });

  test.describe("Data endpoint, session ended", () => {
    test.beforeEach(async ({ page }) => {
      await operatorLogin(page);
    });

    test("says the session ended, for a data request that is sent to the login page", async ({ page }) => {
      await page.route("**/operator/health/data", (route) =>
        route.fulfill({ status: 302, headers: { location: "/operator/login" } }),
      );

      await page.goto("/operator/health", { waitUntil: "domcontentloaded" });

      await expect(page.locator("#error-message")).toHaveText("The session has ended. Reload the page to sign in again.", {
        timeout: 20000,
      });
      await expect(page.locator("#error-box")).toBeVisible();
    });
  });
});
