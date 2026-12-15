import { test, expect, type Page } from "@playwright/test";
import { isLoopbackHostname } from "../../scripts/dev/playwright-target.mjs";

// Issue #157. A run against a loopback Worker reaches nothing but that Worker: the browser is
// launched with a resolver rule under which no other name resolves. These cases read that rule
// back through the browser itself, so a configuration that stops passing it (Playwright reads
// `use.launchOptions` and ignores a bare `use.args`) fails here, with its own name on it, and not
// as a "Failed to fetch" inside some other case.
//
// A navigation is the only request whose reason the browser reports: a request that fails to
// resolve never reaches the page, which sees "Failed to fetch" either way, and neither Playwright
// nor the browser's own network events carry it. Address literals are used because the rule maps
// them too: without it the browser tries to connect, and fails with another reason or none inside
// the timeout.

/** What became of a navigation: an HTTP answer, or the browser's own reason for not getting one. */
async function navigationOutcome(page: Page, url: string): Promise<string> {
  return page.goto(url, { timeout: 15_000 }).then(
    (response) => `loaded HTTP ${response?.status() ?? "?"}`,
    (error: Error) => `blocked: ${error.message.split("\n")[0]}`,
  );
}

test.describe("The suite's browser reaches nothing but the Worker under it", () => {
  test.skip(
    ({ baseURL }) => !baseURL || !isLoopbackHostname(new URL(baseURL).hostname),
    "only a run against a loopback Worker is cut off",
  );

  test("a navigation to an address outside loopback does not resolve", async ({ page }) => {
    // 192.0.2.0/24 and 2001:db8::/32 are reserved for documentation and route nowhere.
    expect(await navigationOutcome(page, "http://192.0.2.1/")).toMatch(/net::ERR_NAME_NOT_RESOLVED/);
    expect(await navigationOutcome(page, "http://[2001:db8::1]/")).toMatch(/net::ERR_NAME_NOT_RESOLVED/);
  });

  test("and the Worker under it still answers", async ({ page }) => {
    // The control for the case above: a browser that resolved nothing at all would pass it too.
    const own = await page.goto("/status");
    expect(own?.status()).toBe(200);
    expect(own && (await own.json())).toMatchObject({ status: "OK" });
  });
});
