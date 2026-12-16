/**
 * nfc-ui.spec.ts
 *
 * Tests the NFC scanning UI flow on pages that use WebNFC.
 * Uses the NDEFReader mock from support/mock-ndef-reader.ts to
 * simulate NFC taps without requiring physical hardware or Android Chrome.
 *
 * Provider: virtual (default) or USB (TEST_PROVIDER=usb)
 * Runs against live production: https://boltcardpoc.psbt.me
 */

import { type Page } from "@playwright/test";
import { test, expect } from "./support/nfc-test-fixtures.js";
import { setupNFCTestCard, setupNFCTestCardWithBalance } from "./support/nfc-test-fixtures.js";
import { MOCK_NDEF_READER_SCRIPT } from "./support/mock-ndef-reader.js";

async function simulateBlankNdefTap(page: Page, serialNumber: string): Promise<number> {
  return page.evaluate((serial: string) => {
    const mock = (
      window as unknown as {
        __mockNFC?: {
          _readers?: Array<{ _active?: boolean; onreading?: (event: unknown) => void }>;
        };
      }
    ).__mockNFC;
    const readers = (mock?._readers ?? []).slice();
    const event = {
      serialNumber: serial,
      message: { records: [] },
    };
    let delivered = 0;
    for (const reader of readers) {
      if (reader._active && typeof reader.onreading === "function") {
        delivered += 1;
        reader.onreading(event);
      }
    }
    return delivered;
  }, serialNumber);
}

function makeUidLookupPayload(
  uidHex: string,
  overrides: { deployed: boolean; cardState: string },
): Record<string, unknown> {
  return {
    success: true,
    uidHex,
    counterValue: null,
    cardType: "fakewallet",
    cmacValid: false,
    deployed: overrides.deployed,
    cardState: overrides.cardState,
    awaitingProgramming: false,
    balance: 0,
    keysDeliveredAt: null,
    keyVersion: 1,
    k0: "0".repeat(32),
    k1: "0".repeat(32),
    k2: "0".repeat(32),
    k3: "0".repeat(32),
    k4: "0".repeat(32),
    ndef: null,
    compromised: false,
    public: false,
    timestamp: Date.now(),
    tapHistory: [],
  };
}

test.describe("NFC Scanning UI", () => {
  test.beforeEach(async ({ nfcSetupPage, nfcProvider }) => {
    await setupNFCTestCard(nfcSetupPage, nfcProvider);
  });

  // ─── /card — Cardholder Dashboard ─────────────────────────────

  test("/card — NFC tap shows card info with state and balance", async ({
    page,
    nfcSetupPage,
    nfcProvider,
    simulateNFCTap,
  }) => {
    // Top up so the card has a non-zero balance to display
    await setupNFCTestCardWithBalance(nfcSetupPage, nfcProvider, 5000);

    // Navigate to card dashboard (mock NDEFReader is auto-installed)
    await page.goto("/card", { waitUntil: "domcontentloaded" });

    // Wait for NFC scanner to become ready (status text changes)
    await expect(page.locator("#scan-status")).toContainText("tap your card", {
      timeout: 5000,
    });

    // Simulate an NFC tap
    await simulateNFCTap();

    // Card info panel should become visible
    await expect(page.locator("#card-info")).toBeVisible({ timeout: 10000 });

    await page.screenshot({ path: "test-results/card-dashboard-after-tap.png" });

    await expect(page.locator("#card-state")).toHaveText(/Active|Discovered/);

    // Balance should show the top-up amount (formatted as "5000 credits")
    await expect(page.locator("#card-balance")).toContainText("5,000");

    // UID should be displayed (masked or full)
    const uid = await page.locator("#card-uid").textContent();
    expect(uid).toBeTruthy();
    expect(uid!.length).toBeGreaterThan(0);
  });

  // ─── /card — re-scan ──────────────────────────────────────────

  test("/card — re-scan button resets to scanner view", async ({
    page,
    nfcSetupPage,
    nfcProvider,
    simulateNFCTap,
  }) => {
    const tap = await nfcProvider.tap(nfcSetupPage);

    await page.goto("/card", { waitUntil: "domcontentloaded" });
    await page.evaluate(({ p, c }) => {
      localStorage.setItem("boltcard_params", JSON.stringify({ p, c, savedAt: Date.now() }));
    }, tap);

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator("#saved-card")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#card-info")).toBeVisible({ timeout: 15000 });

    await page.locator("#btn-scan-different").click();

    await expect(page.locator("#scan-section")).toBeVisible();
    await expect(page.locator("#saved-card")).toBeHidden();
    await expect(page.locator("#scan-status")).toContainText("tap your card", {
      timeout: 5000,
    });
  });

  // ─── /identity — Identity Verification ────────────────────────

  test("/identity — refused NFC tap shows denied state with reason and no emoji saving", async ({
    page,
    nfcSetupPage,
    nfcProvider,
    simulateNFCTap,
  }) => {
    const profileRequests: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("/api/identity/profile")) {
        profileRequests.push(req.method() + " " + req.url());
      }
    });

    await page.goto("/identity", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#state-scanning")).toBeVisible({ timeout: 5000 });

    const tap = await nfcProvider.tap(nfcSetupPage);
    const pageUrl = new URL(page.url());
    const wrongCmacUrl =
      `https://${pageUrl.hostname}${pageUrl.port ? ":" + pageUrl.port : ""}/?p=` +
      encodeURIComponent(tap.p) +
      "&c=0000000000000000";

    await simulateNFCTap(wrongCmacUrl);

    await expect(page.locator("#state-denied")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#error-reason")).toContainText("Card authentication failed");
    await expect(page.locator("#state-verified")).toBeHidden();
    await expect(page.locator("#emoji-save-button")).toBeHidden();
    await expect(page.locator("#emoji-save-button")).toBeDisabled();
    expect(profileRequests).toEqual([]);

    await page.screenshot({ path: "test-results/identity-denied.png" });
  });

  test("/identity — refusal after verified state clears verification and blocks emoji saving", async ({
    page,
    simulateNFCTap,
  }) => {
    const profileRequests: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("/api/identity/profile")) {
        profileRequests.push(req.method() + " " + req.url());
      }
    });

    let verifyCalls = 0;
    await page.route("**/api/verify-identity*", async (route) => {
      verifyCalls += 1;
      if (verifyCalls === 1) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            verified: true,
            uid: "04b10000000001",
            maskedUid: "04B1···0001",
            profile: {
              emoji: "🦊",
              name: "Operator-04B1",
              role: "Specialist",
              dept: "Engineering",
              level: "Level 2",
            },
            keyProvenance: "env_issuer",
            programmingRecommended: false,
          }),
        });
        return;
      }
      await route.abort("failed");
    });

    await page.goto("/identity", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#state-scanning")).toBeVisible({ timeout: 5000 });

    await simulateNFCTap();

    await expect(page.locator("#state-verified")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#emoji-save-button")).toBeEnabled();

    await page.locator("#btn-reset").click();
    await expect(page.locator("#state-scanning")).toBeVisible({ timeout: 5000 });

    await simulateNFCTap();

    await expect(page.locator("#state-denied")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#state-verified")).toBeHidden();

    const disabledAfterRefusal = await page.locator("#emoji-save-button").isDisabled();
    await page.locator("#emoji-save-button").evaluate((el) => {
      (el as unknown as { click: () => void }).click();
    });
    await page.locator("#emoji-save-button").dispatchEvent("click");
    await page.evaluate(() => new Promise((r) => setTimeout(r, 150)));

    expect({ disabledAfterRefusal, profileRequests }).toEqual({
      disabledAfterRefusal: true,
      profileRequests: [],
    });
    await expect(page.locator("#emoji-save-button")).toBeDisabled();
  });

  test("/identity — tap during in-flight emoji save does not throw null dereference", async ({
    page,
    simulateNFCTap,
  }) => {
    const clientErrors: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("/api/client-error")) {
        clientErrors.push(req.postData() ?? "client-error");
      }
    });

    let verifyCalls = 0;
    await page.route("**/api/verify-identity*", async (route) => {
      verifyCalls += 1;
      if (verifyCalls === 1) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            verified: true,
            uid: "04b10000000001",
            maskedUid: "04B1···0001",
            profile: {
              emoji: "🦊",
              name: "Operator-04B1",
              role: "Specialist",
              dept: "Engineering",
              level: "Level 2",
            },
            keyProvenance: "env_issuer",
            programmingRecommended: false,
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          verified: false,
          reason: "Card authentication failed",
        }),
      });
    });

    let saveStarted!: () => void;
    const saveStartedPromise = new Promise<void>((resolve) => {
      saveStarted = resolve;
    });
    let releaseSave!: () => void;
    const releaseSavePromise = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });

    await page.route("**/api/identity/profile", async (route) => {
      saveStarted();
      await releaseSavePromise;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          uid: "04b10000000001",
          maskedUid: "04B1···0001",
          profile: {
            emoji: "🚀",
            name: "Operator-04B1",
            role: "Specialist",
            dept: "Engineering",
            level: "Level 2",
          },
        }),
      });
    });

    await page.goto("/identity", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#state-scanning")).toBeVisible({ timeout: 5000 });

    await simulateNFCTap();
    await expect(page.locator("#state-verified")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#emoji-save-button")).toBeEnabled();

    const saveResponsePromise = page.waitForResponse((r) => r.url().includes("/api/identity/profile"));
    await page.locator("#emoji-save-button").click();
    await saveStartedPromise;

    await page.locator("#btn-reset").click();
    await expect(page.locator("#state-scanning")).toBeVisible({ timeout: 5000 });
    await simulateNFCTap();
    await expect(page.locator("#state-denied")).toBeVisible({ timeout: 10000 });

    releaseSave();
    await saveResponsePromise;
    await page.evaluate(() => new Promise((r) => setTimeout(r, 150)));

    await expect(page.locator("#state-denied")).toBeVisible();
    await expect(page.locator("#state-verified")).toBeHidden();
    await expect(page.locator("#emoji-save-button")).toBeDisabled();
    await expect(page.locator("#emoji-save-status")).not.toContainText(/Cannot read properties of null/i);
    expect(clientErrors).toEqual([]);
  });

  test("/?p=<valid>&c=<wrong> — browser entry serves identity page in denied state", async ({
    page,
    nfcSetupPage,
    nfcProvider,
  }) => {
    const tap = await nfcProvider.tap(nfcSetupPage);

    await page.goto(
      `/?p=${encodeURIComponent(tap.p)}&c=0000000000000000`,
      { waitUntil: "domcontentloaded" },
    );

    await expect(page.locator("#state-denied")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#error-reason")).toContainText("Card authentication failed");
    await expect(page.locator("#state-verified")).toBeHidden();
    await expect(page.locator("#emoji-save-button")).toBeDisabled();
  });

  // ─── /2fa — Two-Factor Authentication ─────────────────────────

  test("/2fa — NFC tap on landing page redirects to OTP view", async ({
    page,
    simulateNFCTap,
  }) => {
    await page.goto("/2fa", { waitUntil: "domcontentloaded" });

    // Wait for the NFC scanner to start (the landing page auto-starts
    // and shows "Scanning for boltcard payload" text)
    await expect(page.locator("#scan-status")).toContainText("Scanning", {
      timeout: 5000,
    });

    // Simulate NFC tap — this should trigger a redirect to /2fa?p=...&c=...
    await simulateNFCTap();

    // Wait for navigation to the OTP page (URL now has p and c params)
    await page.waitForURL(/\/2fa\?p=.+&c=.+/, { timeout: 10000 });

    // OTP page should be rendered with TOTP timer
    await expect(page.locator("#otp-root")).toBeVisible({ timeout: 10000 });

    // TOTP code should be displayed
    const code = await page.locator("#totp-code").textContent();
    expect(code).toBeTruthy();
    // TOTP codes are 6 digits
    expect(code!.trim().replace(/\s/g, "").length).toBeGreaterThanOrEqual(6);

    await page.screenshot({ path: "test-results/2fa-otp-codes.png" });
  });

  // ─── /login — Key Recovery ────────────────────────────────────

  test("/login — NFC tap shows card key recovery info", async ({
    page,
    nfcProvider,
    simulateNFCTap,
  }) => {
    await page.goto("/login", { waitUntil: "domcontentloaded" });

    // Wait for NFC scanner to start
    await expect(page.locator("#scan-status")).toContainText("tap your card", {
      timeout: 5000,
    });

    const loginResponsePromise = page.waitForResponse(
      (r) => r.url().endsWith("/login") && r.request().method() === "POST",
    );

    // Simulate NFC tap
    await simulateNFCTap();

    const loginResponse = await loginResponsePromise;
    expect(loginResponse.status()).toBe(200);
    const loginData = (await loginResponse.json()) as {
      success?: boolean;
      cmacValid?: boolean;
      deployed?: boolean;
      public?: boolean;
    };
    expect(loginData.success).toBe(true);
    expect(loginData.cmacValid).toBe(true);
    expect(loginData.deployed).toBe(true);
    if (nfcProvider.name === "virtual") {
      expect(loginData.public).toBe(false);
    }

    const publicView = page.locator("#public-view");
    const privateView = page.locator("#private-view");
    const undeployedView = page.locator("#undeployed-view");

    const expectedView = loginData.public ? publicView : privateView;
    const otherView = loginData.public ? privateView : publicView;

    await expect(expectedView).toBeVisible({ timeout: 10000 });
    await expect(otherView).toBeHidden();
    await expect(undeployedView).toBeHidden();

    const ndefSelector = loginData.public ? "#pub-ndef" : "#priv-ndef";
    const ndef = await page.locator(ndefSelector).textContent();
    expect(ndef).toBeTruthy();

    await page.screenshot({ path: "test-results/login-key-recovery.png" });
  });

  // ─── /login — NDEF display ────────────────────────────────────

  test("/login — a card that a tap discovered is offered its wipe section, as an active card is (issue #208)", async ({
    page,
    simulateNFCTap,
  }) => {
    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#scan-status")).toContainText("tap your card", {
      timeout: 5000,
    });
    await simulateNFCTap();

    await expect(page.locator("#private-view")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#priv-state")).toHaveText("discovered");
    await expect(page.locator("#priv-wipe-section")).toBeVisible();
    const wipeBtn = page.locator("#priv-fetch-wipe-btn");
    await expect(wipeBtn).toHaveText("GET WIPE KEYS");
    await expect(wipeBtn).toBeEnabled();

    // The button asks the Worker for the wipe keys of that card. (The suite's Worker is started without
    // an issuer key, so that request is answered with an error here; the request is what this case checks.)
    const asked = page.waitForRequest((request) => {
      if (!request.url().endsWith("/login") || request.method() !== "POST") return false;
      return (request.postDataJSON() as { action?: string }).action === "request-wipe";
    });
    await wipeBtn.click();
    expect((await asked).postDataJSON()).toMatchObject({ action: "request-wipe" });
  });

  test("/login — scanned card displays UID and card state", async ({
    page,
    simulateNFCTap,
  }) => {
    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#scan-status")).toContainText("tap your card", {
      timeout: 5000,
    });

    await simulateNFCTap();

    // Wait for a card view to appear
    const publicView = page.locator("#public-view");
    const privateView = page.locator("#private-view");
    await expect(publicView.or(privateView).filter({ visible: true })).toBeVisible({ timeout: 10000 });

    // Card state should be shown (discovered or active)
    const stateText = await page
      .locator("#pub-state, #priv-state")
      .filter({ visible: true })
      .textContent();
    expect(stateText).toMatch(/discovered|active/i);
  });

  // ─── /login — Unverified tap refused (issue #133) ──────────────

  test("/login — tap that no key can verify is refused and never shows unprogrammed card", async ({
    page,
    nfcSetupPage,
    nfcProvider,
    simulateNFCTap,
  }) => {
    const validTap = await nfcProvider.tap(nfcSetupPage);
    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#scan-status")).toContainText("tap your card", {
      timeout: 5000,
    });

    const loginResponsePromise = page.waitForResponse(
      (r) => r.url().endsWith("/login") && r.request().method() === "POST",
    );
    const badCmacUrl = `https://${new URL(page.url()).host}/?p=${validTap.p}&c=0000000000000000`;
    await simulateNFCTap(badCmacUrl);

    const loginResponse = await loginResponsePromise;
    expect(loginResponse.status()).toBe(403);
    const postedBody = JSON.parse(loginResponse.request().postData() ?? "{}") as Record<string, unknown>;
    expect(postedBody.p).toBe(validTap.p);
    expect(postedBody.c).toBe("0000000000000000");

    await expect(page.locator("#error-box")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#scan-status")).toContainText(/tap card to retry/i);
    await expect(page.locator("#undeployed-view")).toBeHidden();
    await expect(page.locator("#public-view")).toBeHidden();
    await expect(page.locator("#private-view")).toBeHidden();
  });

  test("/login — double-clicking top-up submits once and re-enables on failure (#146)", async ({
    page,
    simulateNFCTap,
  }) => {
    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#scan-status")).toContainText("tap your card", {
      timeout: 5000,
    });

    await simulateNFCTap();
    await expect(page.locator("#private-view")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#priv-balance")).toHaveText("0");

    const topupRequests: Array<Record<string, unknown>> = [];
    let holdFirstTopup = true;
    let failNextTopup = false;
    let firstTopupStarted!: () => void;
    const firstTopupStartedPromise = new Promise<void>((resolve) => {
      firstTopupStarted = resolve;
    });
    let releaseFirstTopup!: () => void;
    const releaseFirstTopupPromise = new Promise<void>((resolve) => {
      releaseFirstTopup = resolve;
    });

    await page.route("**/login", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      const body = route.request().postDataJSON() as Record<string, unknown> | null;
      if (body?.action !== "top-up") {
        await route.continue();
        return;
      }
      topupRequests.push(body);
      if (failNextTopup) {
        failNextTopup = false;
        await route.abort("failed");
        return;
      }
      if (holdFirstTopup) {
        holdFirstTopup = false;
        firstTopupStarted();
        await releaseFirstTopupPromise;
      }
      await route.continue();
    });

    const topupBtn = page.locator('button[data-action="topup"]');
    await page.locator("#topup-amount").fill("250");

    const firstRespPromise = page.waitForResponse(
      (r) =>
        r.url().endsWith("/login") &&
        r.request().method() === "POST" &&
        (r.request().postData() ?? "").includes('"top-up"'),
    );

    let disabledWhileInFlight = false;
    try {
      await topupBtn.click();
      await firstTopupStartedPromise;
      disabledWhileInFlight = await topupBtn.isDisabled();
      await topupBtn.click({ force: true });
      await topupBtn.dispatchEvent("click");
      await page.waitForTimeout(150);
    } finally {
      releaseFirstTopup();
    }

    const firstResp = await firstRespPromise;
    expect(firstResp.status()).toBe(200);
    await expect(page.locator("#topup-status")).toContainText("Credited 250 units", {
      timeout: 10000,
    });
    expect(topupRequests).toHaveLength(1);
    expect(disabledWhileInFlight).toBe(true);
    await expect(page.locator("#priv-balance")).toHaveText("250");
    await expect(page.locator("#topup-amount")).toHaveValue("");
    await expect(topupBtn).toBeEnabled();

    failNextTopup = true;
    await page.locator("#topup-amount").fill("100");
    await topupBtn.click();
    await expect(page.locator("#topup-status")).toContainText(/Error:/i, {
      timeout: 10000,
    });
    await expect(topupBtn).toBeEnabled();

    await topupBtn.click();
    await expect(page.locator("#topup-status")).toContainText("Credited 100 units", {
      timeout: 10000,
    });
    await expect(page.locator("#priv-balance")).toHaveText("350");
    expect(topupRequests).toHaveLength(3);
  });

  // ─── /operator/refund — Honest credit-mode wording (FINDING-1) ──

  test("/operator/refund — NFC tap and partial refund shows honest balance addition", async ({
    page,
    nfcSetupPage,
    nfcProvider,
    simulateNFCTap,
  }) => {
    await setupNFCTestCardWithBalance(nfcSetupPage, nfcProvider, 1000);

    await page.goto("/operator/refund", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#refund-mode-notice")).toContainText(
      "balance 1000 + refund 300 = 1300 on the card",
    );

    await page.locator("#nfc-tap-btn").click();
    await simulateNFCTap();

    await expect(page.locator("#card-info")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#card-balance")).toHaveText("1000");
    await expect(page.locator("#refund-options")).toBeVisible();

    await page.locator("#partial-amount").fill("300");
    await page.locator("#partial-refund-btn").click();

    await expect(page.locator("#result-box")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#result-title")).toHaveText("Refund credited to card");
    await expect(page.locator("#result-message")).toHaveText(
      "Balance 1000 + refund 300 = 1300 on the card",
    );
    await expect(page.locator("#card-balance")).toHaveText("1300");
  });
});

test.describe("/login wipe confirmation failure (#144)", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test.beforeEach(async ({ page }) => {
    await page.addInitScript({ content: MOCK_NDEF_READER_SCRIPT });
    await page.addInitScript({
      content: `if(navigator.serviceWorker){navigator.serviceWorker.register=function(){return Promise.resolve()};navigator.serviceWorker.getRegistrations=function(){return Promise.resolve([])};}`,
    });
    await page.route(/\/sw\.js(\?|$)/, (route) => route.abort());
    await page.route(/\/sw-register\.js(\?|$)/, (route) => route.abort());
  });

  test("failed wipe confirmation (401 without operator session) keeps view and error visible and accepts a new tap", async ({
    page,
  }) => {
    const wipeUid = "04c10000000005";
    const nextUid = "04c10000000006";
    let terminateRequests = 0;

    await page.route("**/login", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      const body = route.request().postDataJSON() as Record<string, unknown> | null;
      if (body?.uid === wipeUid && !body?.action) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(makeUidLookupPayload(wipeUid, { deployed: true, cardState: "wipe_requested" })),
        });
        return;
      }
      if (body?.uid === nextUid && !body?.action) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(makeUidLookupPayload(nextUid, { deployed: false, cardState: "new" })),
        });
        return;
      }
      if (body?.uid === wipeUid && body?.action === "terminate") {
        terminateRequests += 1;
      }
      await route.continue();
    });

    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#scan-status")).toContainText("tap your card", {
      timeout: 5000,
    });

    const terminateResponsePromise = page.waitForResponse(
      (r) =>
        r.url().endsWith("/login") &&
        r.request().method() === "POST" &&
        (r.request().postData() ?? "").includes('"terminate"'),
    );

    const delivered1 = await simulateBlankNdefTap(page, "04:c1:00:00:00:00:05");
    expect(delivered1).toBe(1);

    const terminateResponse = await terminateResponsePromise;
    expect(terminateResponse.status()).toBe(401);
    expect(terminateRequests).toBe(1);

    await expect(page.locator("#login-view")).toBeVisible({ timeout: 5000 });
    await expect(page.locator("#error-box")).toBeVisible({ timeout: 5000 });
    await expect(page.locator("#error-msg")).toContainText("Operator authentication required");
    await expect(page.locator("#last-ndef")).toBeVisible();
    await expect(page.locator("#ndef-raw")).toContainText(wipeUid.toUpperCase());
    await expect(page.locator("#nfc-indicator")).toBeVisible({ timeout: 5000 });

    await page.waitForTimeout(3200);

    const nextLookupPromise = page.waitForResponse(
      (r) =>
        r.url().endsWith("/login") &&
        r.request().method() === "POST" &&
        (r.request().postData() ?? "").includes(nextUid),
    );
    const delivered2 = await simulateBlankNdefTap(page, "04:c1:00:00:00:00:06");
    expect(delivered2).toBe(1);

    const nextLookup = await nextLookupPromise;
    expect(nextLookup.status()).toBe(200);
    await expect(page.locator("#undeployed-view")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#undep-uid-display")).toContainText(nextUid.toUpperCase());
    await expect(page.locator("#error-box")).toBeHidden();
  });

  test("failed wipe confirmation (network error) keeps view and error visible and accepts a new tap", async ({
    page,
  }) => {
    const wipeUid = "04c10000000008";
    const nextUid = "04c10000000009";

    await page.route("**/login", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      const body = route.request().postDataJSON() as Record<string, unknown> | null;
      if (body?.uid === wipeUid && !body?.action) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(makeUidLookupPayload(wipeUid, { deployed: true, cardState: "wipe_requested" })),
        });
        return;
      }
      if (body?.uid === nextUid && !body?.action) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(makeUidLookupPayload(nextUid, { deployed: false, cardState: "new" })),
        });
        return;
      }
      if (body?.uid === wipeUid && body?.action === "terminate") {
        await route.abort("failed");
        return;
      }
      await route.continue();
    });

    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#scan-status")).toContainText("tap your card", {
      timeout: 5000,
    });

    const delivered1 = await simulateBlankNdefTap(page, "04:c1:00:00:00:00:08");
    expect(delivered1).toBe(1);

    await expect(page.locator("#login-view")).toBeVisible({ timeout: 5000 });
    await expect(page.locator("#error-box")).toBeVisible({ timeout: 5000 });
    await expect(page.locator("#error-msg")).toContainText(/Wipe confirmation error:/i);
    await expect(page.locator("#nfc-indicator")).toBeVisible({ timeout: 5000 });

    await page.waitForTimeout(3200);

    const nextLookupPromise = page.waitForResponse(
      (r) =>
        r.url().endsWith("/login") &&
        r.request().method() === "POST" &&
        (r.request().postData() ?? "").includes(nextUid),
    );
    const delivered2 = await simulateBlankNdefTap(page, "04:c1:00:00:00:00:09");
    expect(delivered2).toBe(1);

    const nextLookup = await nextLookupPromise;
    expect(nextLookup.status()).toBe(200);
    await expect(page.locator("#undeployed-view")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#undep-uid-display")).toContainText(nextUid.toUpperCase());
    await expect(page.locator("#error-box")).toBeHidden();
  });
});
