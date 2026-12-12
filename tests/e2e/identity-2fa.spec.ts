import { test, expect } from "@playwright/test";
import { createProvider } from "./providers/index.js";
import { operatorLogin, makeApiHelpers } from "./helpers.js";

const provider = createProvider();

interface ApiResult {
  ok: boolean;
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: Record<string, any>;
}

test.describe(`Identity & 2FA (${provider.name} provider)`, () => {
  test.beforeEach(async ({ page }) => {
    await operatorLogin(page);
    await provider.setup(page);
    const api = makeApiHelpers(provider, page);
    const disc = await api.discoverCard();
    expect(disc.ok).toBeTruthy();
  });

  // ─── Identity Verification ───

  test("identity verify API refuses unenrolled card by default", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    const tap = await api.tap();

    const result = await page.evaluate(
      async (url: string): Promise<ApiResult> => {
        const r = await fetch(url);
        return { ok: r.ok, status: r.status, data: await r.json() };
      },
      "/api/verify-identity?p=" + encodeURIComponent(tap.p) + "&c=" + encodeURIComponent(tap.c),
    );

    expect(result.status).toBe(200);
    expect(result.data.verified).toBe(false);
    expect(result.data.reason).toMatch(/not enrolled/i);
    expect(result.data.demoMode).toBeUndefined();
    expect(result.data.profile).toBeUndefined();
    expect(result.data.uid).toBeUndefined();
  });

  test("identity page renders with status indicators", async ({ page }) => {
    await page.goto("/identity", { waitUntil: "domcontentloaded" });

    await expect(page.locator("#nfc-status")).toBeVisible({ timeout: 15000 });
  });

  // ─── 2FA ───

  test("2FA page renders with code display area", async ({ page }) => {
    await page.goto("/2fa", { waitUntil: "domcontentloaded" });

    await expect(page.locator("#scan-status")).toBeVisible({ timeout: 15000 });

    await page.screenshot({ path: "test-results/twofa-page.png" });
  });

  test("2FA endpoint with valid p/c returns OTP codes", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    const tap = await api.tap();

    const result = await page.evaluate(
      async (url: string): Promise<ApiResult> => {
        const r = await fetch(url, { headers: { Accept: "application/json" } });
        return { ok: r.ok, status: r.status, data: await r.json() };
      },
      "/2fa?p=" + encodeURIComponent(tap.p) + "&c=" + encodeURIComponent(tap.c),
    );

    expect(result.ok).toBeTruthy();
    expect(result.data.totpCode).toBeDefined();
    expect(result.data.totpCode.length).toBeGreaterThanOrEqual(6);
  });

  // ─── Card Identification (operator) ───

  test("identify-card API returns card details", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    const tap = await api.tap();

    const result = await page.evaluate(
      async (body: { p: string; c: string }): Promise<ApiResult> => {
        const r = await fetch("/api/identify-card", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { ok: r.ok, status: r.status, data: await r.json() };
      },
      tap,
    );

    expect(result.ok).toBeTruthy();
    expect(result.data.uid).toBeDefined();
    expect(result.data.card_state).toBeDefined();
    expect(["discovered", "active"]).toContain(result.data.card_state);
  });

  test("identify-issuer-key API detects card issuer", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    const tap = await api.tap();

    const result = await page.evaluate(
      async (body: { p: string; c: string }): Promise<ApiResult> => {
        const r = await fetch("/api/identify-issuer-key", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { ok: r.ok, status: r.status, data: await r.json() };
      },
      tap,
    );

    expect(result.ok).toBeTruthy();
    expect(result.data.matched).toBe(true);
    expect(result.data.issuerKeyFingerprint).toBeDefined();
  });
});

test.describe(`Identity Edge Cases (${provider.name} provider)`, () => {
  test.beforeEach(async ({ page }) => {
    await operatorLogin(page);
    await provider.setup(page);
    const api = makeApiHelpers(provider, page);
    const disc = await api.discoverCard();
    expect(disc.ok).toBeTruthy();
  });

  test("identity verify fails closed on invalid p, wrong CMAC, and missing params", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    const tap = await api.tap();

    const invalidResult = await page.evaluate(async (): Promise<ApiResult> => {
      const r = await fetch("/api/verify-identity?p=invalid&c=invalid");
      return { ok: r.ok, status: r.status, data: await r.json() };
    });
    expect(invalidResult.status).toBe(400);
    expect(invalidResult.data.verified).toBe(false);
    expect(invalidResult.data.reason).toMatch(/Invalid card data/i);
    expect(invalidResult.data.demoMode).toBeUndefined();
    expect(invalidResult.data.profile).toBeUndefined();

    const wrongCmacResult = await page.evaluate(
      async (pHex: string): Promise<ApiResult> => {
        const r = await fetch("/api/verify-identity?p=" + encodeURIComponent(pHex) + "&c=0000000000000000");
        return { ok: r.ok, status: r.status, data: await r.json() };
      },
      tap.p,
    );
    expect(wrongCmacResult.status).toBe(200);
    expect(wrongCmacResult.data.verified).toBe(false);
    expect(wrongCmacResult.data.reason).toMatch(/authentication failed/i);
    expect(wrongCmacResult.data.demoMode).toBeUndefined();
    expect(wrongCmacResult.data.profile).toBeUndefined();

    const missingResult = await page.evaluate(async (): Promise<ApiResult> => {
      const r = await fetch("/api/verify-identity");
      return { ok: r.ok, status: r.status, data: await r.json() };
    });
    expect(missingResult.status).toBe(400);
    expect(missingResult.data.verified).toBe(false);
    expect(missingResult.data.reason).toMatch(/Missing card parameters/i);
    expect(missingResult.data.demoMode).toBeUndefined();
    expect(missingResult.data.profile).toBeUndefined();
  });

  test("identify-card with tampered c returns error", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    const tap = await api.tap();
    // Tamper with the CMAC
    const tampered = { p: tap.p, c: "deadbeefdeadbeef" };

    const result = await page.evaluate(
      async (body: { p: string; c: string }): Promise<ApiResult> => {
        const r = await fetch("/api/identify-card", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { ok: r.ok, status: r.status, data: await r.json() };
      },
      tampered,
    );

    expect(result.ok).toBeTruthy();
    const matched = result.data.matched;
    expect(matched).toBeNull();
  });
});
