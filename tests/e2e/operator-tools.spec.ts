import { test, expect, type Page } from "@playwright/test";
import { createProvider, type CardProvider } from "./providers/index.js";
import { operatorLogin, makeApiHelpers } from "./helpers.js";

interface AuditDownload {
  events: Array<{ uid: string | null; action: string; details: Record<string, unknown> }>;
  truncated: boolean;
  reason: string | null;
  pages: number;
}

// Three operator tools that had no test in a browser (docs/USER-STORIES.md, "Stories without a test"):
// the till menu editor, the per-card analytics page and the wipe page. Each is checked against the
// endpoint that serves it, in the same browser session, so the page and its data are compared, not assumed.

const provider = createProvider();

/** Mirrors `_formatMsat` in static/js/analytics.js: what the analytics page writes for a figure. */
function formatMsat(msat: number | undefined): string {
  if (!msat || msat === 0) return "0 sats";
  const sats = msat / 1000;
  if (sats < 1) return `${msat} msat`;
  if (sats < 1000) return `${sats % 1 === 0 ? sats : sats.toFixed(3)} sats`;
  return `${(sats / 1e8).toFixed(8)} BTC`;
}

async function menuItems(page: Page, terminal: string): Promise<Array<[string, number]>> {
  const response = await page.request.get(`/api/pos/menu?t=${encodeURIComponent(terminal)}`);
  expect(response.status()).toBe(200);
  const menu = (await response.json()) as { items: Array<{ name: string; price: number | string }> };
  return menu.items.map((item) => [item.name, Number(item.price)]);
}

test.describe("the till menu editor in a browser", () => {
  test("edits the menu on its page, and the till is served what the page saved", async ({ page }) => {
    await operatorLogin(page);
    // The menu belongs to a till named by `?t=`; a fresh name leaves the till the other tests use alone.
    const terminal = `e2e-editor-${Date.now().toString(36)}`;
    await page.goto(`/operator/pos/menu?t=${terminal}`);
    await expect(page.locator("#items-list")).toContainText("No items");

    const names = page.locator('#items-list input[data-field="name"]');
    const prices = page.locator('#items-list input[data-field="price"]');
    await page.locator("#add-item-btn").click();
    await names.last().fill("Coffee");
    await prices.last().fill("250");
    await page.locator("#add-item-btn").click();
    await names.last().fill("Tea");
    await prices.last().fill("150");
    await page.locator("#save-btn").click();
    await expect(page.locator("#status")).toHaveText("Saved 2 items");
    expect(await menuItems(page, terminal)).toEqual([["Coffee", 250], ["Tea", 150]]);

    await page.locator("#items-list > div:nth-child(2) > button").click();
    await expect(names).toHaveCount(1);
    await page.locator("#save-btn").click();
    await expect(page.locator("#status")).toHaveText("Saved 1 items");
    expect(await menuItems(page, terminal)).toEqual([["Coffee", 250]]);

    await page.locator("#clear-btn").click();
    await expect(names).toHaveCount(0);
    await page.locator("#save-btn").click();
    await expect(page.locator("#status")).toHaveText("Saved 0 items");
    expect(await menuItems(page, terminal)).toEqual([]);
  });

  test("an item left without a name is not saved, and the page says how many were", async ({ page }) => {
    await operatorLogin(page);
    const terminal = `e2e-editor-${Date.now().toString(36)}-blank`;
    await page.goto(`/operator/pos/menu?t=${terminal}`);
    await page.locator("#add-item-btn").click();
    await page.locator('#items-list input[data-field="name"]').last().fill("Water");
    await page.locator('#items-list input[data-field="price"]').last().fill("100");
    await page.locator("#add-item-btn").click();
    await page.locator("#save-btn").click();
    await expect(page.locator("#status")).toHaveText("Saved 1 items");
    expect(await menuItems(page, terminal)).toEqual([["Water", 100]]);
  });

  test("a reload shows the page what was saved", async ({ page }) => {
    await operatorLogin(page);
    const terminal = `e2e-editor-${Date.now().toString(36)}-reload`;
    // The save goes around the page, with the session's CSRF pair, so the page starts from stored data.
    const csrf = (await page.context().cookies()).find((cookie) => cookie.name === "op_csrf")?.value ?? "";
    const saved = await page.request.put(`/operator/pos/menu?t=${encodeURIComponent(terminal)}`, {
      headers: { "X-CSRF-Token": csrf },
      data: { items: [{ name: "Juice", price: 300 }] },
    });
    expect(saved.ok()).toBe(true);
    await page.goto(`/operator/pos/menu?t=${terminal}`);
    await expect(page.locator('#items-list input[data-field="name"]')).toHaveValue("Juice");
    await expect(page.locator('#items-list input[data-field="price"]')).toHaveValue("300");
  });
});

async function cardWithHistory(page: Page): Promise<CardProvider> {
  await operatorLogin(page);
  await provider.setup(page);
  const api = makeApiHelpers(provider, page);
  expect((await api.discoverCard()).ok).toBeTruthy();
  expect((await api.topUp(10000)).ok).toBeTruthy();
  expect((await api.charge(3000)).ok).toBeTruthy();
  return provider;
}

/** A settled fakewallet withdrawal, in the three steps a wallet takes, so the card's figures are not all zero. */
async function settleWithdrawal(page: Page, msat: number): Promise<void> {
  const tap = await provider.tap(page);
  const step1 = await page.evaluate(async (reading: { p: string; c: string }) => {
    const response = await fetch(`/?p=${encodeURIComponent(reading.p)}&c=${encodeURIComponent(reading.c)}`);
    return { status: response.status, body: (await response.json()) as { callback?: string; k1?: string } };
  }, tap);
  expect(step1.status).toBe(200);
  expect(step1.body.callback).toBeTruthy();
  expect(step1.body.k1).toBeTruthy();

  const invoice = await page.evaluate(async (amount: number) => {
    const response = await fetch(`/api/fake-invoice?amount=${amount}`);
    return { status: response.status, body: (await response.json()) as { pr?: string } };
  }, msat);
  expect(invoice.status).toBe(200);
  expect(invoice.body.pr).toMatch(/^lnbc/);

  const callback = new URL(step1.body.callback!);
  callback.searchParams.set("k1", step1.body.k1!);
  callback.searchParams.set("pr", invoice.body.pr!);
  callback.searchParams.set("amount", String(msat));
  const settled = await page.request.get(callback.toString());
  expect(settled.status(), await settled.text()).toBe(200);
}

test.describe(`per-card analytics in a browser (${provider.name} provider)`, () => {
  test("the page shows, for a card, the figures its data endpoint answers", async ({ page }) => {
    await cardWithHistory(page);
    await settleWithdrawal(page, 5000);
    const card = await provider.getCardInfo(page);
    const data = (await (await page.request.get(`/experimental/analytics/data?uid=${card.uid}`)).json()) as Record<string, number>;
    // The figures compared below are not all zero: one withdrawal of 5000 msat settled.
    expect(data.completedMsat).toBe(5000);
    expect(data.completedTaps).toBe(1);
    expect(data.totalTaps).toBeGreaterThan(1);

    await page.goto(`/experimental/analytics?uid=${card.uid}`);
    await expect(page.locator("#analytics-content")).toBeVisible();
    await expect(page.locator("#stat-completed")).toHaveText("5 sats");
    await expect(page.locator("#breakdown-completed-amount")).toHaveText("5 sats");
    expect(await page.locator("#display-uid").textContent()).toBe(card.uid.toUpperCase());
    expect(await page.locator("#stat-taps").textContent()).toBe(String(data.totalTaps ?? 0));
    expect(await page.locator("#stat-completed").textContent()).toBe(formatMsat(data.completedMsat));
    expect(await page.locator("#stat-failed").textContent()).toBe(formatMsat(data.failedMsat));
    expect(await page.locator("#stat-pending").textContent()).toBe(formatMsat(data.pendingMsat));
    expect(await page.locator("#breakdown-completed-count").textContent()).toBe(`${data.completedTaps ?? 0} taps`);
    expect(await page.locator("#breakdown-failed-amount").textContent()).toBe(formatMsat(data.failedMsat));

    const completed = data.completedTaps ?? 0;
    const total = data.totalTaps ?? 0;
    const rate = total > 0 ? Math.round((completed / total) * 100) : 0;
    expect(await page.locator("#success-rate").textContent()).toBe(`${completed} / ${total} (${rate}%)`);
  });

  test("a UID that is not a UID is refused on the page, with a reason", async ({ page }) => {
    await operatorLogin(page);
    await page.goto("/experimental/analytics");
    await page.locator("#uid-input").fill("not-a-uid");
    await page.locator('[data-action="load-analytics"]').click();
    await expect(page.locator("#lookup-error")).toBeVisible();
    await expect(page.locator("#lookup-error")).toContainText("Invalid UID");
    await expect(page.locator("#analytics-content")).toBeHidden();
  });
});

test.describe(`wiping one card from its page (${provider.name} provider)`, () => {
  test("the page answers the wipe keys for the card, and the card is terminated", async ({ page }) => {
    await cardWithHistory(page);
    const card = await provider.getCardInfo(page);

    await page.goto("/experimental/wipe");
    await page.locator("#manual-uid").fill(card.uid);
    await page.locator("#btn-wipe-manual").click();
    await expect(page.locator("#output-section")).toBeVisible();
    expect(await page.locator("#output-uid-badge").textContent()).toBe(`UID: ${card.uid.toUpperCase()}`);
    const shown = JSON.parse((await page.locator("#api-response").textContent()) ?? "{}") as Record<string, unknown>;
    expect(shown.PROTOCOL_NAME).toBe("NEW_BOLT_CARD_RESPONSE");
    for (const name of ["K0", "K1", "K2", "K3", "K4"]) expect(String(shown[name])).toMatch(/^[0-9A-F]{32}$/);
    await expect(page.locator("#link-wipe-btn")).toHaveAttribute("href", /^boltcard:\/\/reset\?url=/);

    const tap = await provider.tap(page);
    const info = (await (await page.request.get(`/card/info?p=${encodeURIComponent(tap.p)}&c=${encodeURIComponent(tap.c)}`)).json()) as { state: string };
    expect(info.state).toBe("terminated");
    expect((await makeApiHelpers(provider, page).discoverCard()).status).toBe(403);
  });

  test("the login page's terminate stops a card that a tap discovered, as the wipe page does, and the audit export says so", async ({ page }) => {
    await operatorLogin(page);
    await provider.setup(page);
    expect((await makeApiHelpers(provider, page).discoverCard()).ok).toBeTruthy();
    const card = await provider.getCardInfo(page);
    const stateOf = async (): Promise<string> => {
      const tap = await provider.tap(page);
      const info = (await (await page.request.get(`/card/info?p=${encodeURIComponent(tap.p)}&c=${encodeURIComponent(tap.c)}`)).json()) as { state: string };
      return info.state;
    };
    const loginAction = (action: string): Promise<{ status: number; data: Record<string, unknown> }> =>
      page.evaluate(
        async ({ uid, action }: { uid: string; action: string }) => {
          const csrfMatch = (globalThis as any).document?.cookie?.match(/op_csrf=([^;]+)/);
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (csrfMatch) headers["X-CSRF-Token"] = csrfMatch[1];
          const r = await fetch("/login", { method: "POST", headers, body: JSON.stringify({ uid, action }) });
          return { status: r.status, data: await r.json() };
        },
        { uid: card.uid, action },
      );

    // A card nobody provisioned: its first tap found it, and it is served like an active one.
    expect(await stateOf()).toBe("discovered");

    // The page's own section and button for such a card are checked in nfc-ui.spec.ts; the suite's Worker
    // is started without an issuer key, so the action that asks for the wipe keys is not made here.
    const terminated = await loginAction("terminate");
    expect(terminated.status).toBe(200);
    expect(terminated.data.cardState).toBe("terminated");
    expect(await stateOf()).toBe("terminated");

    // The download is an object that says of itself whether it is whole (issue #216).
    const download = (await (await page.request.get("/operator/audit/export?format=json")).json()) as AuditDownload;
    expect(download.truncated).toBe(false);
    expect(download.reason).toBeNull();
    const exported = download.events;
    const own = exported.filter((event) => event.uid === card.uid && event.action === "terminate");
    expect(own.map((event) => [event.action, event.details.via, event.details.previous_state])).toEqual([
      ["terminate", "login_page", "discovered"],
    ]);
  });

  test("a UID of the wrong length is refused on the page, before anything is asked of the Worker", async ({ page }) => {
    await operatorLogin(page);
    await page.goto("/experimental/wipe");
    let asked = 0;
    page.on("request", (request) => {
      if (request.url().includes("/wipe?uid=")) asked++;
    });
    page.once("dialog", (dialog) => dialog.dismiss());
    await page.locator("#manual-uid").fill("12345");
    await page.locator("#btn-wipe-manual").click();
    await expect(page.locator("#output-section")).toBeHidden();
    expect(asked).toBe(0);
  });
});
