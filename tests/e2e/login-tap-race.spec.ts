import { test, expect, type Page } from "@playwright/test";
import { MOCK_NDEF_READER_SCRIPT, buildNfcUrl } from "./support/mock-ndef-reader.js";

const CLOCK_OFFSET_SCRIPT = `
(function() {
  var origNow = Date.now.bind(Date);
  window.__testClockOffsetMs = 0;
  Date.now = function() { return origNow() + (window.__testClockOffsetMs || 0); };
})();
`;

async function installMockNdef(page: Page): Promise<void> {
  await page.addInitScript({ content: CLOCK_OFFSET_SCRIPT });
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

async function simulateTap(page: Page, url: string, serial: string): Promise<void> {
  await page.evaluate(
    ({ u, s }) => {
      (window as unknown as { __mockNFC: { simulateTap: (url: string, serial?: string) => void } }).__mockNFC.simulateTap(u, s);
    },
    { u: url, s: serial }
  );
}

async function simulateBlankTap(page: Page, serial: string): Promise<void> {
  await page.evaluate((s) => {
    const readers = (window as unknown as {
      __mockNFC: {
        _readers: Array<{ _active: boolean; onreading?: (ev: unknown) => void }>;
      };
    }).__mockNFC._readers.slice();
    const event = {
      serialNumber: s,
      message: { records: [] },
    };
    for (const reader of readers) {
      if (reader._active && typeof reader.onreading === "function") {
        reader.onreading(event);
      }
    }
  }, serial);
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

test.describe("Login page concurrent tap race & duplicate wipe guard (issue #140)", () => {
  test("second URL tap during in-flight validation does not start a second POST /login or race shared state", async ({ page }) => {
    await installMockNdef(page);

    const loginPayloads: Array<Record<string, unknown>> = [];
    let releaseFirst!: () => void;
    const firstReleased = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstSeenResolve!: () => void;
    const firstSeen = new Promise<void>((resolve) => {
      firstSeenResolve = resolve;
    });

    await page.route("**/login", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      const payload = route.request().postDataJSON() as Record<string, unknown>;
      loginPayloads.push(payload);
      if (loginPayloads.length === 1) {
        firstSeenResolve();
        await firstReleased;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            success: true,
            uidHex: "04c10000000001",
            counterValue: 1,
            cardType: "fakewallet",
            cmacValid: true,
            issuerKey: "dev-01",
            k0: "11".repeat(16),
            k1: "22".repeat(16),
            k2: "33".repeat(16),
            k3: "44".repeat(16),
            k4: "55".repeat(16),
            ndef: "https://example.com/?p=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&c=1111111111111111",
            compromised: false,
            public: false,
            deployed: true,
            cardState: "active",
            balance: 500,
            keyVersion: 1,
            tapHistory: [],
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          uidHex: "04c10000000002",
          counterValue: 2,
          cardType: "fakewallet",
          cmacValid: true,
          issuerKey: "dev-01",
          k0: "aa".repeat(16),
          k1: "bb".repeat(16),
          k2: "cc".repeat(16),
          k3: "dd".repeat(16),
          k4: "ee".repeat(16),
          ndef: "https://example.com/?p=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb&c=2222222222222222",
          compromised: false,
          public: false,
          deployed: true,
          cardState: "active",
          balance: 999,
          keyVersion: 1,
          tapHistory: [],
        }),
      });
    });

    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#scan-status")).toContainText(/Scanning/i);

    const urlA = buildNfcUrl("https://example.com", "a".repeat(32), "1".repeat(16));
    const urlB = buildNfcUrl("https://example.com", "b".repeat(32), "2".repeat(16));

    await simulateTap(page, urlA, "04:c1:00:00:00:00:01");
    await firstSeen;

    await page.evaluate(() => {
      (window as unknown as { __testClockOffsetMs: number }).__testClockOffsetMs += 4000;
    });

    await simulateTap(page, urlB, "04:c1:00:00:00:00:02");
    await page.waitForTimeout(150);

    expect(loginPayloads.length, "second tap while first is in flight must not fire a second POST /login").toBe(1);

    releaseFirst();
    await page.waitForLoadState("networkidle");

    await expect(page.locator("#private-view")).toBeVisible({ timeout: 5000 });
    await expect(page.locator("#priv-uid-display")).toHaveText("UID: 04C10000000001");
    await expect(page.locator("#priv-balance")).toHaveText("500");
    expect(loginPayloads.length).toBe(1);
  });

  test("second blank-NDEF tap during in-flight wipe_requested lookup does not confirm wipe twice", async ({ page }) => {
    await installMockNdef(page);

    const uidLookups: Array<Record<string, unknown>> = [];
    const terminateCalls: Array<Record<string, unknown>> = [];
    let releaseFirstLookup!: () => void;
    const firstLookupReleased = new Promise<void>((resolve) => {
      releaseFirstLookup = resolve;
    });
    let firstLookupSeenResolve!: () => void;
    const firstLookupSeen = new Promise<void>((resolve) => {
      firstLookupSeenResolve = resolve;
    });

    await page.route("**/login", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      const payload = route.request().postDataJSON() as Record<string, unknown>;
      if (payload.action === "terminate") {
        terminateCalls.push(payload);
        if (terminateCalls.length === 1) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              success: true,
              uidHex: "04c10000000003",
              cardState: "terminated",
              keyVersion: 2,
              programmingEndpoint: "https://example.com/api/v1/pull-payments/default/boltcards?onExisting=UpdateVersion",
            }),
          });
        } else {
          await route.fulfill({
            status: 400,
            contentType: "application/json",
            body: JSON.stringify({
              error: "Card is in 'terminated' state, cannot terminate.",
            }),
          });
        }
        return;
      }

      uidLookups.push(payload);
      if (uidLookups.length === 1) {
        firstLookupSeenResolve();
        await firstLookupReleased;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          uidHex: "04c10000000003",
          deployed: true,
          cardState: "wipe_requested",
          keyVersion: 1,
          programmingEndpoint: "https://example.com/api/v1/pull-payments/default/boltcards?onExisting=UpdateVersion",
        }),
      });
    });

    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#scan-status")).toContainText(/Scanning/i);

    await simulateBlankTap(page, "04:c1:00:00:00:00:03");
    await firstLookupSeen;

    await page.evaluate(() => {
      (window as unknown as { __testClockOffsetMs: number }).__testClockOffsetMs += 4000;
    });

    await simulateBlankTap(page, "04:c1:00:00:00:00:03");
    await page.waitForTimeout(150);

    releaseFirstLookup();

    await page.waitForLoadState("networkidle");
    expect(terminateCalls.length, "wipe_requested card must receive exactly one terminate request").toBe(1);
    expect(uidLookups.length, "overlapping blank tap must not start a second UID lookup").toBe(1);
    await expect(page.locator("#terminated-view")).toBeVisible({ timeout: 5000 });
    await expect(page.locator("#term-uid-display")).toHaveText("UID: 04C10000000003");
    await expect(page.locator("#error-box")).toBeHidden();
  });

  test("guard spans the follow-up request: a blank tap while the wipe confirmation is in flight starts nothing", async ({ page }) => {
    await installMockNdef(page);

    const uidLookups: Array<Record<string, unknown>> = [];
    const terminateCalls: Array<Record<string, unknown>> = [];
    let releaseTerminate!: () => void;
    const terminateReleased = new Promise<void>((resolve) => {
      releaseTerminate = resolve;
    });
    let terminateSeenResolve!: () => void;
    const terminateSeen = new Promise<void>((resolve) => {
      terminateSeenResolve = resolve;
    });

    await page.route("**/login", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      const payload = route.request().postDataJSON() as Record<string, unknown>;
      if (payload.action === "terminate") {
        terminateCalls.push(payload);
        terminateSeenResolve();
        await terminateReleased;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            success: true,
            uidHex: "04c10000000005",
            cardState: "terminated",
            keyVersion: 2,
          }),
        });
        return;
      }
      uidLookups.push(payload);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          uidHex: "04c10000000005",
          deployed: true,
          cardState: "wipe_requested",
          keyVersion: 1,
        }),
      });
    });

    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#scan-status")).toContainText(/Scanning/i);

    await simulateBlankTap(page, "04:c1:00:00:00:00:05");
    await terminateSeen;

    await rescan(page);
    await page.evaluate(() => {
      (window as unknown as { __testClockOffsetMs: number }).__testClockOffsetMs += 4000;
    });
    await simulateBlankTap(page, "04:c1:00:00:00:00:05");
    await page.waitForTimeout(400);

    expect(uidLookups.length, "tap during the in-flight wipe confirmation must not start a lookup").toBe(1);
    expect(terminateCalls.length, "the wipe confirmation must not be sent twice").toBe(1);

    releaseTerminate();

    await page.waitForLoadState("networkidle");
    expect(terminateCalls.length).toBe(1);
    await expect(page.locator("#terminated-view")).toBeVisible({ timeout: 5000 });
    await expect(page.locator("#term-uid-display")).toHaveText("UID: 04C10000000005");
    await expect(page.locator("#error-box")).toBeHidden();
  });

  test("a hung wipe confirmation is superseded: its late answer does not render over the newer card", async ({ page }) => {
    await installMockNdef(page);

    const terminateCalls: Array<Record<string, unknown>> = [];
    let releaseTerminate!: () => void;
    const terminateReleased = new Promise<void>((resolve) => {
      releaseTerminate = resolve;
    });
    let terminateSeenResolve!: () => void;
    const terminateSeen = new Promise<void>((resolve) => {
      terminateSeenResolve = resolve;
    });

    await page.route("**/login", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      const payload = route.request().postDataJSON() as Record<string, unknown>;
      if (payload.action === "terminate") {
        terminateCalls.push(payload);
        terminateSeenResolve();
        await terminateReleased;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ success: true, uidHex: "04c10000000005", cardState: "terminated", keyVersion: 2 }),
        });
        return;
      }
      const wiping = payload.uid === "04c10000000005";
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          uidHex: wiping ? "04c10000000005" : "04c10000000008",
          deployed: true,
          cardState: wiping ? "wipe_requested" : "active",
          keyVersion: 1,
        }),
      });
    });

    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#scan-status")).toContainText(/Scanning/i);

    await simulateBlankTap(page, "04:c1:00:00:00:00:05");
    await terminateSeen;

    await page.evaluate(() => {
      (window as unknown as { __testClockOffsetMs: number }).__testClockOffsetMs += 31000;
    });
    await rescan(page);
    await simulateBlankTap(page, "04:c1:00:00:00:00:08");
    await expect(page.locator("#wiped-detection-view")).toBeVisible({ timeout: 5000 });
    await expect(page.locator("#wiped-uid-display")).toHaveText("UID: 04C10000000008");

    releaseTerminate();
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(200);

    expect(terminateCalls.length).toBe(1);
    await expect(page.locator("#wiped-detection-view")).toBeVisible();
    await expect(page.locator("#wiped-uid-display")).toHaveText("UID: 04C10000000008");
    await expect(page.locator("#terminated-view")).toBeHidden();
  });

  test("a hung validation does not brick the page: after the bound a new tap supersedes it and its late answer is dropped", async ({ page }) => {
    await installMockNdef(page);

    const loginPayloads: Array<Record<string, unknown>> = [];
    let releaseFirst!: () => void;
    const firstReleased = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstSeenResolve!: () => void;
    const firstSeen = new Promise<void>((resolve) => {
      firstSeenResolve = resolve;
    });
    const card = (n: string, balance: number) => ({
      success: true,
      uidHex: `04c1000000000${n}`,
      counterValue: 1,
      cardType: "fakewallet",
      cmacValid: true,
      issuerKey: "dev-01",
      k0: "11".repeat(16),
      k1: "22".repeat(16),
      k2: "33".repeat(16),
      k3: "44".repeat(16),
      k4: "55".repeat(16),
      ndef: "https://example.com/?p=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&c=1111111111111111",
      compromised: false,
      public: false,
      deployed: true,
      cardState: "active",
      balance,
      keyVersion: 1,
      tapHistory: [],
    });

    await page.route("**/login", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      const payload = route.request().postDataJSON() as Record<string, unknown>;
      loginPayloads.push(payload);
      if (loginPayloads.length === 1) {
        firstSeenResolve();
        await firstReleased;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(card("6", 100)),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(card("7", 700)),
      });
    });

    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#scan-status")).toContainText(/Scanning/i);

    // Hung first request: beyond the bound a new tap must be accepted.
    await simulateTap(page, buildNfcUrl("https://example.com", "d".repeat(32), "4".repeat(16)), "04:c1:00:00:00:00:06");
    await firstSeen;
    await page.evaluate(() => {
      (window as unknown as { __testClockOffsetMs: number }).__testClockOffsetMs += 31000;
    });

    await simulateTap(page, buildNfcUrl("https://example.com", "e".repeat(32), "5".repeat(16)), "04:c1:00:00:00:00:07");
    await expect(page.locator("#private-view")).toBeVisible({ timeout: 5000 });
    await expect(page.locator("#priv-uid-display")).toHaveText("UID: 04C10000000007");
    expect(loginPayloads.length).toBe(2);

    // The hung request's answer arrives last: it must not overwrite the newer card.
    releaseFirst();
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(200);

    await expect(page.locator("#private-view")).toBeVisible();
    await expect(page.locator("#priv-uid-display")).toHaveText("UID: 04C10000000007");
    await expect(page.locator("#priv-balance")).toHaveText("700");
    expect(loginPayloads.length).toBe(2);
  });

  test("failed validation releases in-flight lock so the next tap succeeds", async ({ page }) => {
    await installMockNdef(page);

    let attempts = 0;
    await page.route("**/login", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      attempts++;
      if (attempts === 1) {
        await route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({ success: false, error: "Card authentication failed" }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          uidHex: "04c10000000004",
          counterValue: 5,
          cardType: "fakewallet",
          cmacValid: true,
          issuerKey: "dev-01",
          k0: "11".repeat(16),
          k1: "22".repeat(16),
          k2: "33".repeat(16),
          k3: "44".repeat(16),
          k4: "55".repeat(16),
          ndef: "https://example.com/?p=cccccccccccccccccccccccccccccccc&c=3333333333333333",
          compromised: false,
          public: false,
          deployed: true,
          cardState: "active",
          balance: 250,
          keyVersion: 1,
          tapHistory: [],
        }),
      });
    });

    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#scan-status")).toContainText(/Scanning/i);

    const urlBad = buildNfcUrl("https://example.com", "c".repeat(32), "0".repeat(16));
    const urlGood = buildNfcUrl("https://example.com", "c".repeat(32), "3".repeat(16));

    await simulateTap(page, urlBad, "04:c1:00:00:00:00:04");
    await expect(page.locator("#error-box")).toBeVisible({ timeout: 5000 });
    await expect(page.locator("#error-msg")).toContainText("Card authentication failed");

    await page.evaluate(() => {
      (window as unknown as { __testClockOffsetMs: number }).__testClockOffsetMs += 4000;
    });

    await simulateTap(page, urlGood, "04:c1:00:00:00:00:04");
    await expect(page.locator("#private-view")).toBeVisible({ timeout: 5000 });
    await expect(page.locator("#priv-uid-display")).toHaveText("UID: 04C10000000004");
    expect(attempts).toBe(2);
  });
});
