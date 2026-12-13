import { test, expect, type BrowserContext } from "@playwright/test";
import { createProvider } from "./providers/index.js";
import { makeApiHelpers } from "./helpers.js";

const TERMINAL = "pos-menu-items";
const MENU = [
  { name: "Coffee", price: 250 },
  { name: "Tea", price: 125 },
];

/** Saves this terminal's menu through its API. The CSRF pair is the context's own cookie. */
async function saveMenu(context: BrowserContext, base: string): Promise<void> {
  const csrf = (await context.cookies()).find((cookie) => cookie.name === "op_csrf")?.value ?? "";
  const response = await context.request.put(`${base}/operator/pos/menu?t=${TERMINAL}`, {
    headers: { "X-CSRF-Token": csrf },
    data: { items: MENU },
  });
  expect(response.status()).toBe(200);
}

test.describe("POS menu mode: what a charge line carries (C3FR-8)", () => {
  test("each line is sent with its unit price, and the note and the receipt record it", async ({ browser, context }, testInfo) => {
    const provider = createProvider();
    const setupPage = await context.newPage();
    let cleanContext: BrowserContext | null = null;
    try {
      await setupPage.goto("/", { waitUntil: "domcontentloaded" });
      await setupPage.evaluate(() => {
        try {
          localStorage.clear();
        } catch {
          /* ignore */
        }
      });
      await provider.setup(setupPage);
      const { uid } = await provider.getCardInfo(setupPage);
      const api = makeApiHelpers(provider, setupPage);
      const discovered = await api.discoverCard();
      expect(discovered.ok).toBeTruthy();
      expect(discovered.data.tag).toBe("withdrawRequest");
      expect((await api.topUp(2000)).ok).toBeTruthy();
      const tap = await provider.tap(setupPage);

      const base = String(testInfo.project.use.baseURL);
      cleanContext = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
      await cleanContext.addCookies(await context.cookies());
      const page = await cleanContext.newPage();
      const pageErrors: Error[] = [];
      page.on("pageerror", (error) => pageErrors.push(error));
      // The terminal opens in menu mode on this terminal's menu.
      await page.addInitScript((terminal) => {
        localStorage.setItem("pos_mode", "menu");
        localStorage.setItem("terminal_id", terminal);
      }, TERMINAL);

      await page.goto("/operator/pos", { waitUntil: "domcontentloaded" });
      await saveMenu(cleanContext, base);
      await page.reload({ waitUntil: "domcontentloaded" });
      const buttons = page.locator("#menu-items button");
      await expect(buttons).toHaveCount(2);
      await expect(buttons.nth(0)).toContainText("Coffee");
      await expect(buttons.nth(0)).toContainText("250");
      await expect(buttons.nth(1)).toContainText("Tea");
      await expect(buttons.nth(1)).toContainText("125");

      // Two coffees and one tea: 625.
      await buttons.nth(0).click();
      await buttons.nth(0).click();
      await buttons.nth(1).click();
      // The cart bar carries the total in menu mode.
      await expect(page.locator("#cart-total")).toContainText("625");
      await expect(page.locator("#cart-count")).toHaveText("3 items");

      const sent: Record<string, unknown>[] = [];
      await page.route("**/operator/pos/charge", async (route) => {
        sent.push(route.request().postDataJSON() as Record<string, unknown>);
        await route.continue();
      });
      const answered = page.waitForResponse(
        (response) => response.request().method() === "POST" && response.url().includes("/operator/pos/charge"),
      );

      await page.locator("#charge-btn").click();
      await expect(page.locator("#tap-overlay")).toHaveClass(/visible/);
      // This browser has no Web NFC: the terminal takes the tap as a reader string.
      await expect(page.locator("#wedge-input")).toBeEnabled();
      const origin = new URL(page.url()).origin;
      await page.locator("#wedge-input").fill(`${origin}/?p=${encodeURIComponent(tap.p)}&c=${encodeURIComponent(tap.c)}`);
      await page.locator("#wedge-input").press("Enter");

      const response = await answered;
      expect(response.status()).toBe(200);
      const body = (await response.json()) as { amount?: number; note?: string; txnId?: number | null };

      await expect(page.locator("#tap-overlay")).not.toHaveClass(/visible/, { timeout: 10000 });
      await expect(page.locator("#result-title")).toHaveText("Payment approved");
      await expect(page.locator("#result-message")).toHaveText("625 charged. Balance: 1375");

      // What the terminal sent.
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ p: tap.p, c: tap.c, amount: 625, terminalId: TERMINAL });
      expect(sent[0]?.items).toEqual([
        { name: "Coffee", qty: 2, price: 250 },
        { name: "Tea", qty: 1, price: 125 },
      ]);

      // What the server answered, and what it stored.
      expect(body.amount).toBe(625);
      expect(body.note).toMatch(/Coffee:2@250,Tea:1@125$/);
      const receipt = await page.request.get(`/api/receipt/${body.txnId}?uid=${encodeURIComponent(uid)}`);
      expect(receipt.status()).toBe(200);
      expect(await receipt.text()).toContain(`Reference:    ${body.note}`);
      expect(pageErrors).toEqual([]);

      const balance = await api.balanceCheck();
      expect(balance.ok).toBeTruthy();
      expect(balance.data.balance).toBe(1375);
    } finally {
      await cleanContext?.close();
      await setupPage.close();
    }
  });
});
