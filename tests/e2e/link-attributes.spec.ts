import { test, expect, type Page } from "@playwright/test";

// Issue #152. templates/activatePage.ts and templates/menuEditorPage.ts wrote their
// data attributes as a quoted JavaScript string, so a browser read them back empty and
// the activation page built its links without the address of the service. These cases
// read the attributes back the way the page scripts do, through the browser's own HTML
// parser, on pages served by a local Worker.

const PROGRAM_PREFIX = "boltcard://program?url=";
const RESET_PREFIX = "boltcard://reset?url=";

function collectPageErrors(page: Page): Error[] {
  const errors: Error[] = [];
  page.on("pageerror", (err) => errors.push(err));
  return errors;
}

/** The named attributes of one element, as the browser parsed them. */
function readAttributes(page: Page, elementId: string, names: string[]): Promise<Record<string, string | null>> {
  return page.evaluate(
    ({ elementId, names }) => {
      type HasAttribute = { getAttribute?: (name: string) => string | null } | null;
      const doc = (globalThis as unknown as { document: { getElementById: (id: string) => unknown | null } }).document;
      const el = doc.getElementById(elementId) as HasAttribute;
      const read: Record<string, string | null> = {};
      for (const name of names) {
        read[name] = el && typeof el.getAttribute === "function" ? el.getAttribute(name) : null;
      }
      return read;
    },
    { elementId, names },
  );
}

/** The menu editor's own save request, sent from an operator page that holds the CSRF cookie. */
function saveMenuFromPage(
  page: Page,
  terminalId: string,
  items: Array<{ name: string; price: number }>,
): Promise<{ status: number; body: unknown }> {
  return page.evaluate(
    async ({ terminalId, items }) => {
      const cookie = (globalThis as unknown as { document: { cookie: string } }).document.cookie
        .split("; ")
        .find((part: string) => part.startsWith("op_csrf="));
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (cookie) headers["X-CSRF-Token"] = decodeURIComponent(cookie.slice("op_csrf=".length));
      const response = await fetch(`/operator/pos/menu?t=${encodeURIComponent(terminalId)}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ items }),
      });
      return { status: response.status, body: await response.json() };
    },
    { terminalId, items },
  );
}

test.describe("Activation page: the links carry the address of the service (issue #152)", () => {
  test("the programming, reset, POS and 2FA links are built on the address the page names", async ({ page }) => {
    const pageErrors = collectPageErrors(page);
    await page.goto("/experimental/activate", { waitUntil: "load" });

    // The address the Worker names for its own keys endpoint, rendered into the page.
    const apiUrl = ((await page.locator("#api-url").textContent()) ?? "").trim();
    expect(apiUrl).toMatch(/^https?:\/\/[^/\s]+\/api\/v1\/pull-payments\/[^/\s]+\/boltcards$/);
    // Issue #157: the page names the address it was served from. A local Worker
    // started without `--host` named the production route host here, so a
    // developer who followed the link pointed the programmer app at production.
    expect(new URL(apiUrl).origin).toBe(new URL(page.url()).origin);
    const programUrl = `${apiUrl}?onExisting=UpdateVersion`;
    const resetUrl = `${apiUrl}?onExisting=KeepVersion`;
    test.info().annotations.push({
      type: "service-address",
      description: `The page names ${new URL(apiUrl).origin} as the address of the service; it was served from ${new URL(page.url()).origin}.`,
    });

    // What static/js/activate.js builds the QR codes and the POS and 2FA links from.
    expect(
      await readAttributes(page, "activate-config", ["data-api-url", "data-program-url", "data-reset-url"]),
    ).toEqual({
      "data-api-url": apiUrl,
      "data-program-url": programUrl,
      "data-reset-url": resetUrl,
    });

    await expect(page.locator("#link-program")).toHaveText(PROGRAM_PREFIX + encodeURIComponent(programUrl));
    await expect(page.getByRole("link", { name: "PROGRAM WITHDRAW CARD", exact: true })).toHaveAttribute(
      "href",
      PROGRAM_PREFIX + encodeURIComponent(programUrl),
    );
    await expect(page.locator("#link-reset")).toHaveText(RESET_PREFIX + encodeURIComponent(resetUrl));
    await expect(page.locator("#link-2fa")).toHaveText(
      PROGRAM_PREFIX + encodeURIComponent(`${apiUrl}&card_type=2fa`),
    );

    // The POS link follows the lightning address and the amount typed into the fields.
    const address = "merchant@example.com";
    await page.locator("#pos-lightning-address").fill(address);
    await page.locator("#pos-amount").fill("3");
    const posUrl = `${apiUrl}&card_type=pos&lightning_address=${encodeURIComponent(address)}&min_sendable=3000&max_sendable=3000`;
    await expect(page.locator("#link-pos")).toHaveText(PROGRAM_PREFIX + encodeURIComponent(posUrl));
    await expect(page.locator("#pos-deeplink")).toHaveAttribute("href", PROGRAM_PREFIX + encodeURIComponent(posUrl));

    expect(pageErrors).toEqual([]);
  });
});

test.describe("Menu editor page: the terminal id and the saved items are read back (issue #152)", () => {
  test("shows the saved menu of the terminal in the URL and saves back to that terminal", async ({ page }) => {
    const pageErrors = collectPageErrors(page);
    // One fixed terminal: a run against a long-lived Worker reuses a single menu key and leaves it empty.
    const terminalId = "c10-link-attributes";
    const items = [
      { name: 'Coffee "Special" & Tea', price: 50 },
      { name: "Plain & Simple", price: 25 },
    ];
    const editorUrl = `/operator/pos/menu?t=${encodeURIComponent(terminalId)}`;

    // The first visit is an operator page: it sets the CSRF cookie the save request carries.
    await page.goto(editorUrl, { waitUntil: "domcontentloaded" });
    expect(await saveMenuFromPage(page, terminalId, items)).toEqual({
      status: 200,
      body: { success: true, terminalId, itemCount: 2 },
    });

    try {
      await page.goto(editorUrl, { waitUntil: "domcontentloaded" });

      // What static/js/menu-editor.js reads the terminal id and the items from.
      expect(await readAttributes(page, "menu-editor-config", ["data-terminal-id"])).toEqual({
        "data-terminal-id": terminalId,
      });

      const names = page.locator('#items-list [data-field="name"]');
      const prices = page.locator('#items-list [data-field="price"]');
      await expect(names).toHaveCount(2);
      await expect(names.nth(0)).toHaveValue(items[0]!.name);
      await expect(names.nth(1)).toHaveValue(items[1]!.name);
      await expect(prices.nth(0)).toHaveValue("50");
      await expect(prices.nth(1)).toHaveValue("25");

      // A save from the page reaches the terminal in the URL, not the default one.
      await page.locator("#add-item-btn").click();
      await names.nth(2).fill("Added on the page");
      await prices.nth(2).fill("7");
      await page.locator("#save-btn").click();
      await expect(page.locator("#status")).toHaveText("Saved 3 items");

      const stored = await page.evaluate(async (t) => {
        const response = await fetch(`/api/pos/menu?t=${encodeURIComponent(t)}`);
        return { status: response.status, body: await response.json() };
      }, terminalId);
      expect(stored).toEqual({ status: 200, body: { items: [...items, { name: "Added on the page", price: 7 }] } });

      expect(pageErrors).toEqual([]);
    } finally {
      await saveMenuFromPage(page, terminalId, []).catch(() => undefined);
    }
  });
});
