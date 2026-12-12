import { test, expect, type Page, type BrowserContext } from "@playwright/test";
import { test as nfcTest, setupNFCTestCardWithBalance } from "./support/nfc-test-fixtures.js";
import { createProvider, type CardProvider } from "./providers/index.js";
import { makeApiHelpers } from "./helpers.js";

async function setupFundedCard(setupPage: Page, provider: CardProvider, initialBalance: number): Promise<void> {
  await setupPage.goto("/", { waitUntil: "domcontentloaded" });
  await setupPage.evaluate(() => {
    try {
      localStorage.clear();
    } catch {
      /* ignore */
    }
  });
  await provider.setup(setupPage);
  const api = makeApiHelpers(provider, setupPage);
  const disc = await api.discoverCard();
  expect(disc.ok).toBeTruthy();
  expect(disc.data.tag).toBe("withdrawRequest");
  const topup = await api.topUp(initialBalance);
  expect(topup.ok).toBeTruthy();
}

async function enterKeypad(page: Page, digits: string): Promise<void> {
  for (const ch of digits) {
    await page.locator(`#keypad button[data-key="${ch}"]`).click();
  }
}

function buildTapUrl(origin: string, p: string, c: string): string {
  return `${origin}/?p=${encodeURIComponent(p)}&c=${encodeURIComponent(c)}`;
}

function tamperHex(hex: string): string {
  const last = hex.slice(-1).toLowerCase();
  return hex.slice(0, -1) + (last === "a" ? "b" : "a");
}

function collectPageErrors(page: Page): Error[] {
  const errors: Error[] = [];
  page.on("pageerror", (err) => errors.push(err));
  return errors;
}

async function selectUsbReader(page: Page): Promise<void> {
  const toggle = page.locator("#toggle-wedge");
  if (await toggle.isVisible()) {
    if ((await toggle.getAttribute("aria-pressed")) !== "true") {
      await toggle.click();
    }
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
  }
  await expect(page.locator("#wedge-mode-status")).toBeVisible();
}

async function expectWedgeArmed(page: Page, amount: string): Promise<void> {
  await expect(page.locator("#tap-overlay")).toHaveClass(/visible/);
  await expect(page.locator("#overlay-status")).toHaveText("TAP CARD TO PAY");
  await expect(page.locator("#overlay-amount")).toContainText(amount);
  await expect(page.locator("#wedge-area")).toBeVisible();
  await expect(page.locator("#overlay-nfc-icon")).toBeHidden();
  await expect(page.locator("#overlay-mode-badge")).toHaveText("USB READER");
  await expect(page.locator("#wedge-input")).toBeEnabled();
  await expect(page.locator("#wedge-input")).toBeFocused();
  await expect(page.locator("#wedge-input")).toHaveValue("");
  await expect(page.locator("#wedge-status")).toHaveAttribute("aria-live", "polite");
  await expect(page.locator("#wedge-status")).toContainText("USB reader ready");
}

async function startWedgeCharge(page: Page, amount: string): Promise<void> {
  await enterKeypad(page, amount);
  await page.locator("#charge-btn").click();
  await expectWedgeArmed(page, amount);
}

test.describe("POS USB keyboard-wedge input (issue #33)", () => {
  test("typed wedge URL charges the card exactly like a tap, in a browser without Web NFC", async ({
    browser,
    context,
  }, testInfo) => {
    const provider = createProvider();
    const setupPage = await context.newPage();
    let cleanContext: BrowserContext | null = null;
    try {
      await setupFundedCard(setupPage, provider, 1000);
      const api = makeApiHelpers(provider, setupPage);
      const tap = await provider.tap(setupPage);

      cleanContext = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
      await cleanContext.addCookies(await context.cookies());
      const page = await cleanContext.newPage();
      const pageErrors = collectPageErrors(page);

      await page.goto("/operator/pos", { waitUntil: "domcontentloaded" });
      await expect(page.locator("#pos-root")).toBeVisible();
      expect(await page.evaluate(() => "NDEFReader" in window)).toBe(false);

      await expect(page.locator("#toggle-wedge")).toBeHidden();
      await expect(page.locator("#wedge-mode-status")).toBeVisible();
      await expect(page.locator("#wedge-input")).toBeDisabled();

      const sentPayloads: Record<string, unknown>[] = [];
      await page.route("**/operator/pos/charge", async (route) => {
        sentPayloads.push(route.request().postDataJSON() as Record<string, unknown>);
        await route.continue();
      });

      await enterKeypad(page, "250");
      await expect(page.locator("#amount-display")).toHaveText("250");

      const origin = new URL(page.url()).origin;
      const tapUrl = buildTapUrl(origin, tap.p, tap.c);

      await page.keyboard.type(tapUrl);
      await page.keyboard.press("Enter");
      await expect(page.locator("#amount-display")).toHaveText("250");
      expect(sentPayloads).toHaveLength(0);

      await page.locator("#charge-btn").click();
      await expectWedgeArmed(page, "250");

      await page.screenshot({ path: "test-results/pos-wedge-mode.png" });

      await page.keyboard.type(tapUrl);
      await page.keyboard.press("Enter");

      await expect(page.locator("#tap-overlay")).not.toHaveClass(/visible/, { timeout: 10000 });
      await expect(page.locator("#result-box")).toBeVisible();
      await expect(page.locator("#result-title")).toHaveText("Payment approved");
      await expect(page.locator("#result-message")).toHaveText("250 charged. Balance: 750");
      await expect(page.locator("#amount-display")).toHaveText("250");

      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0]).toMatchObject({ p: tap.p, c: tap.c, amount: 250 });
      expect(typeof sentPayloads[0]?.idempotencyKey).toBe("string");
      expect(pageErrors).toEqual([]);

      const bal = await api.balanceCheck();
      expect(bal.ok).toBeTruthy();
      expect(bal.data.balance).toBe(750);
    } finally {
      await cleanContext?.close();
      await setupPage.close();
    }
  });

  test("tampered c is refused like a tap is: visible error, one rejected request, no balance change", async ({
    page,
    context,
  }) => {
    const pageErrors = collectPageErrors(page);
    const provider = createProvider();
    const setupPage = await context.newPage();
    try {
      await setupFundedCard(setupPage, provider, 1000);
      const api = makeApiHelpers(provider, setupPage);

      let chargeRequests = 0;
      let chargeStatus = 0;
      page.on("response", (resp) => {
        if (resp.request().method() === "POST" && resp.url().includes("/operator/pos/charge")) {
          chargeRequests++;
          chargeStatus = resp.status();
        }
      });

      await page.goto("/operator/pos", { waitUntil: "domcontentloaded" });
      await selectUsbReader(page);
      await startWedgeCharge(page, "300");

      const tap = await provider.tap(setupPage);
      await page.keyboard.type(buildTapUrl(new URL(page.url()).origin, tap.p, tamperHex(tap.c)));
      await page.keyboard.press("Enter");

      await expect(page.locator("#tap-overlay")).not.toHaveClass(/visible/, { timeout: 10000 });
      await expect(page.locator("#result-box")).toBeVisible();
      await expect(page.locator("#result-title")).toHaveText("Payment failed");
      await expect(page.locator("#result-message")).not.toHaveText("");
      await expect(page.locator("#amount-display")).toHaveText("300");

      await expect.poll(() => chargeStatus).toBeGreaterThanOrEqual(400);
      expect(chargeRequests).toBe(1);

      const bal = await api.balanceCheck();
      expect(bal.ok).toBeTruthy();
      expect(bal.data.balance).toBe(1000);
      expect(pageErrors).toEqual([]);
    } finally {
      await setupPage.close();
    }
  });

  test("unparseable scans show a specific error, send nothing, and keep the typed amount", async ({
    page,
    context,
  }) => {
    const pageErrors = collectPageErrors(page);
    const provider = createProvider();
    const setupPage = await context.newPage();
    try {
      await setupFundedCard(setupPage, provider, 1000);
      const api = makeApiHelpers(provider, setupPage);

      await page.goto("/operator/pos", { waitUntil: "domcontentloaded" });
      await selectUsbReader(page);

      let chargeRequests = 0;
      await page.route("**/operator/pos/charge", async (route) => {
        chargeRequests++;
        await route.continue();
      });

      await startWedgeCharge(page, "175");
      const origin = new URL(page.url()).origin;
      const errorBox = page.locator("#wedge-error");
      const wedgeInput = page.locator("#wedge-input");

      await page.keyboard.type(`${origin}/`);
      await page.keyboard.press("Enter");
      await expect(errorBox).toBeVisible();
      await expect(errorBox).toHaveAttribute("aria-live", "assertive");
      await expect(errorBox).toContainText("missing p or c");

      await page.keyboard.type("not-a-valid-card-url");
      await page.keyboard.press("Enter");
      await expect(errorBox).toContainText("Invalid card URL");

      await page.keyboard.type("javascript:alert(1)?p=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&c=BBBBBBBBBBBBBBBB");
      await page.keyboard.press("Enter");
      await expect(errorBox).toContainText("Unsupported URL scheme");

      await page.keyboard.type(`${origin}/?p=PARTIAL`);
      await expect(page.locator("#wedge-status")).toContainText("Reading card data");
      await page.keyboard.press("Escape");
      await expect(wedgeInput).toHaveValue("");
      await expect(page.locator("#tap-overlay")).toHaveClass(/visible/);

      await wedgeInput.evaluate((el, badUrl) => {
        (el as unknown as { value: string }).value = badUrl;
      }, `${origin}/?p=AAAA\x07BBBB&c=CCCC`);
      await wedgeInput.press("Enter");
      await expect(errorBox).toContainText("control characters");

      await wedgeInput.fill(`${origin}/?p=${"A".repeat(2200)}&c=BBBB`);
      await wedgeInput.press("Enter");
      await expect(errorBox).toContainText("too long");

      await wedgeInput.press("Enter");
      await expect(errorBox).toContainText("too long");

      expect(chargeRequests).toBe(0);
      await expect(page.locator("#amount-display")).toHaveText("175");
      await expect(page.locator("#overlay-amount")).toContainText("175");
      await expect(wedgeInput).toBeFocused();

      const tap = await provider.tap(setupPage);
      await page.keyboard.type(buildTapUrl(origin, tap.p, tap.c));
      await expect(errorBox).toBeHidden();
      await page.keyboard.press("Enter");

      await expect(page.locator("#tap-overlay")).not.toHaveClass(/visible/, { timeout: 10000 });
      await expect(page.locator("#result-title")).toHaveText("Payment approved");
      await expect(page.locator("#result-message")).toHaveText("175 charged. Balance: 825");
      await expect(page.locator("#amount-display")).toHaveText("175");
      expect(chargeRequests).toBe(1);

      const bal = await api.balanceCheck();
      expect(bal.data.balance).toBe(825);
      expect(pageErrors).toEqual([]);
    } finally {
      await setupPage.close();
    }
  });

  test("reader prefix/suffix are configurable; a scan during processing is dropped, not queued", async ({
    page,
    context,
  }) => {
    const pageErrors = collectPageErrors(page);
    const provider = createProvider();
    const setupPage = await context.newPage();
    try {
      await setupFundedCard(setupPage, provider, 1000);
      const api = makeApiHelpers(provider, setupPage);

      let chargeRequests = 0;
      let delayNext = false;
      await page.route("**/operator/pos/charge", async (route) => {
        chargeRequests++;
        if (delayNext) {
          delayNext = false;
          await new Promise((r) => setTimeout(r, 400));
        }
        await route.continue();
      });

      await page.goto("/operator/pos", { waitUntil: "domcontentloaded" });
      await selectUsbReader(page);
      const origin = new URL(page.url()).origin;
      const errorBox = page.locator("#wedge-error");

      await startWedgeCharge(page, "100");
      const tap1 = await provider.tap(setupPage);
      const tap2 = await provider.tap(setupPage);
      const framed = (p: string, c: string) => `B${buildTapUrl(origin, p, c)};`;

      await page.keyboard.type(framed(tap1.p, tap1.c));
      await page.keyboard.press("Enter");
      await expect(errorBox).toContainText("Unsupported URL scheme");
      expect(chargeRequests).toBe(0);

      await page.locator("#wedge-settings summary").click();
      await page.locator("#wedge-prefix").fill("B");
      await page.locator("#wedge-suffix").fill(";");
      await page.locator("#wedge-suffix").press("Enter");
      await expect(page.locator("#wedge-input")).toBeFocused();

      delayNext = true;
      await page.keyboard.type(framed(tap1.p, tap1.c));
      await page.keyboard.press("Enter");
      await expect(page.locator("#overlay-status")).toHaveText("PROCESSING...");
      await page.keyboard.type(framed(tap2.p, tap2.c));
      await page.keyboard.press("Enter");

      await expect(page.locator("#result-title")).toHaveText("Payment approved", { timeout: 10000 });
      await expect(page.locator("#result-message")).toHaveText("100 charged. Balance: 900");
      expect(chargeRequests).toBe(1);

      await page.locator("#new-sale-btn").click();
      await startWedgeCharge(page, "150");
      await page.keyboard.type(framed(tap2.p, tap2.c));
      await page.keyboard.press("Enter");

      await expect(page.locator("#result-title")).toHaveText("Payment approved", { timeout: 10000 });
      await expect(page.locator("#result-message")).toHaveText("150 charged. Balance: 750");
      expect(chargeRequests).toBe(2);

      const bal = await api.balanceCheck();
      expect(bal.data.balance).toBe(750);
      expect(pageErrors).toEqual([]);
    } finally {
      await setupPage.close();
    }
  });

  nfcTest("a wedge charge sends the same request and shows the same result as a Web NFC tap", async ({
    page,
    nfcSetupPage,
    nfcProvider,
    simulateNFCTap,
  }) => {
    const bodies: Record<string, unknown>[] = [];
    page.on("request", (req) => {
      if (req.method() === "POST" && req.url().includes("/operator/pos/charge")) {
        bodies.push(req.postDataJSON() as Record<string, unknown>);
      }
    });

    await setupNFCTestCardWithBalance(nfcSetupPage, nfcProvider, 600);

    await page.goto("/operator/pos", { waitUntil: "domcontentloaded" });
    await enterKeypad(page, "200");
    await page.locator("#charge-btn").click();
    await expect(page.locator("#tap-overlay")).toHaveClass(/visible/);
    await expect(page.locator("#overlay-status")).toHaveText("TAP CARD TO PAY");
    await expect(page.locator("#overlay-nfc-icon")).toBeVisible();
    await expect(page.locator("#wedge-area")).toBeHidden();
    await page.waitForFunction(() => {
      const mock = (globalThis as unknown as { __mockNFC?: { _readers?: unknown[] } }).__mockNFC;
      return Array.isArray(mock?._readers) && mock._readers.length > 0;
    });
    const nfcTap = await simulateNFCTap();
    await expect(page.locator("#tap-overlay")).not.toHaveClass(/visible/, { timeout: 10000 });
    await expect(page.locator("#result-title")).toHaveText("Payment approved");
    const nfcTitle = await page.locator("#result-title").textContent();
    const nfcMessage = await page.locator("#result-message").textContent();
    expect(nfcMessage).toContain("200 charged. Balance: 400");

    await page.locator("#new-sale-btn").click();
    await selectUsbReader(page);
    await startWedgeCharge(page, "200");
    const wedgeTap = await nfcProvider.tap(nfcSetupPage);
    await page.keyboard.type(buildTapUrl(new URL(page.url()).origin, wedgeTap.p, wedgeTap.c));
    await page.keyboard.press("Enter");
    await expect(page.locator("#tap-overlay")).not.toHaveClass(/visible/, { timeout: 10000 });
    await expect(page.locator("#result-box")).toBeVisible();
    await expect(page.locator("#result-title")).toHaveText("Payment approved");
    const wedgeTitle = await page.locator("#result-title").textContent();
    const wedgeMessage = await page.locator("#result-message").textContent();

    expect(bodies).toHaveLength(2);
    expect(Object.keys(bodies[1]!).sort()).toEqual(Object.keys(bodies[0]!).sort());
    expect(bodies[0]).toMatchObject({ p: nfcTap.p, c: nfcTap.c, amount: 200 });
    expect(bodies[1]).toMatchObject({ p: wedgeTap.p, c: wedgeTap.c, amount: 200 });
    expect(bodies[1]!.terminalId).toBe(bodies[0]!.terminalId);
    expect(typeof bodies[0]!.idempotencyKey).toBe("string");
    expect(typeof bodies[1]!.idempotencyKey).toBe("string");
    expect(bodies[1]!.idempotencyKey).not.toBe(bodies[0]!.idempotencyKey);
    expect(wedgeTitle).toBe(nfcTitle);
    expect(wedgeMessage).toContain("200 charged. Balance: 200");
    expect(wedgeMessage!.replace(/\d+$/, "")).toBe(nfcMessage!.replace(/\d+$/, ""));
  });

  test("keyboard-only operation: the mode button and the charge flow work without a pointer", async ({
    page,
    context,
  }) => {
    const pageErrors = collectPageErrors(page);
    const provider = createProvider();
    const setupPage = await context.newPage();
    try {
      await setupFundedCard(setupPage, provider, 1000);

      await page.goto("/operator/pos", { waitUntil: "domcontentloaded" });
      const toggle = page.locator("#toggle-wedge");
      await expect(toggle).toHaveAttribute("aria-pressed", "false");
      await toggle.focus();
      await page.keyboard.press("Enter");
      await expect(toggle).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator("#wedge-mode-status")).toBeVisible();

      const a11y = await page.evaluate(() => {
        const doc = (globalThis as unknown as { document: { getElementById: (id: string) => unknown | null } }).document;
        const input = doc.getElementById("wedge-input") as { labels?: { length: number } | null } | null;
        const attr = (id: string, name: string): string | null => {
          const el = doc.getElementById(id) as { getAttribute?: (n: string) => string | null } | null;
          return el && typeof el.getAttribute === "function" ? el.getAttribute(name) : null;
        };
        return {
          labelCount: input && input.labels ? input.labels.length : 0,
          statusLive: attr("wedge-status", "aria-live"),
          errorRole: attr("wedge-error", "role"),
          errorLive: attr("wedge-error", "aria-live"),
        };
      });
      expect(a11y).toEqual({ labelCount: 1, statusLive: "polite", errorRole: "alert", errorLive: "assertive" });

      for (const key of "120") {
        await page.locator(`#keypad button[data-key="${key}"]`).focus();
        await page.keyboard.press("Enter");
      }
      await expect(page.locator("#amount-display")).toHaveText("120");
      await page.locator("#charge-btn").focus();
      await page.keyboard.press("Enter");
      await expectWedgeArmed(page, "120");

      const tap = await provider.tap(setupPage);
      await page.keyboard.type(buildTapUrl(new URL(page.url()).origin, tap.p, tap.c));
      await page.keyboard.press("Enter");
      await expect(page.locator("#result-title")).toHaveText("Payment approved", { timeout: 10000 });
      await expect(page.locator("#result-message")).toHaveText("120 charged. Balance: 880");
      expect(pageErrors).toEqual([]);
    } finally {
      await setupPage.close();
    }
  });
});
