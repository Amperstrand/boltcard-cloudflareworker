// Pages that used to carry inline event handlers and inline script blocks, which
// the page policy (script-src 'self') refuses: /nfc-uid and /test-error.
import { test, expect, type Page } from "@playwright/test";

interface CspViolation {
  violatedDirective: string;
  effectiveDirective: string;
  blockedURI: string;
}

type ReadProbe = () => Promise<{ cspViolations: CspViolation[]; consoleCspErrors: string[] }>;

interface NdefReading {
  serialNumber: string;
  message: { records: unknown[] };
}

interface NdefLike {
  scan: (options?: unknown) => Promise<void>;
  onreading: ((e: NdefReading) => void) | null;
  onreadingerror: (() => void) | null;
}

declare global {
  interface Window {
    __cspViolations?: CspViolation[];
    __ndefReaders?: NdefLike[];
    NDEFReader?: unknown;
  }
}

async function armCspProbe(page: Page): Promise<ReadProbe> {
  const consoleCspErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && /content security policy/i.test(msg.text())) {
      consoleCspErrors.push(msg.text());
    }
  });
  await page.addInitScript(() => {
    const violations: CspViolation[] = [];
    window.__cspViolations = violations;
    document.addEventListener("securitypolicyviolation", (event: Event) => {
      const violation = event as Event & CspViolation;
      violations.push({
        violatedDirective: violation.violatedDirective,
        effectiveDirective: violation.effectiveDirective,
        blockedURI: violation.blockedURI,
      });
    });
  });
  return async () => ({
    cspViolations: await page.evaluate(() => window.__cspViolations ?? []),
    consoleCspErrors,
  });
}

test.describe("/nfc-uid", () => {
  test("START SCAN reports that Web NFC is unavailable when the browser has no NDEFReader, with no CSP violation", async ({ page }) => {
    const read = await armCspProbe(page);
    await page.goto("/nfc-uid", { waitUntil: "load" });
    await expect(page.getByRole("heading", { name: "NFC UID Reader" })).toBeVisible();

    await page.getByRole("button", { name: "START SCAN" }).click();
    await expect(page.locator("#status")).toHaveText("Web NFC not supported");

    await expect(page.locator("[onclick]")).toHaveCount(0);
    await expect(page.locator("script:not([src])")).toHaveCount(0);
    const probe = await read();
    expect(probe.cspViolations).toEqual([]);
    expect(probe.consoleCspErrors).toEqual([]);
  });

  test("START SCAN reads a UID from an NDEF tag, shows it without separators, and reports a failed read", async ({ page }) => {
    await page.addInitScript(() => {
      const readers: NdefLike[] = [];
      window.__ndefReaders = readers;
      window.NDEFReader = function MockNDEFReader() {
        const reader: NdefLike = { scan: () => Promise.resolve(), onreading: null, onreadingerror: null };
        readers.push(reader);
        return reader;
      };
    });
    await page.goto("/nfc-uid", { waitUntil: "load" });
    // The page never constructs its own reader: nfc.js owns the NFC hardware and runs first.
    await expect
      .poll(() =>
        page.locator("script[src]").evaluateAll((els) => els.map((el) => el.getAttribute("src") ?? "")),
      )
      .toEqual([expect.stringMatching(/\/static\/js\/nfc\.js\?v=/), expect.stringMatching(/\/static\/js\/nfc-uid\.js\?v=/)]);

    await page.getByRole("button", { name: "START SCAN" }).click();
    await expect(page.locator("#status")).toHaveText("Scanning... tap a card");

    const fireReading = (serialNumber: string): Promise<void> =>
      page.evaluate((sn) => {
        const reader = window.__ndefReaders?.[0];
        if (reader && reader.onreading) reader.onreading({ serialNumber: sn, message: { records: [] } });
      }, serialNumber);

    await fireReading("04:b1:00:00:00:00:01");
    await expect(page.locator("#uid")).toHaveText("04B10000000001");
    await expect(page.locator("#status")).toContainText("UID read!");

    await fireReading("04:22:00:00:00:00:02");
    await expect(page.locator("#uid")).toHaveText("04220000000002");

    await page.evaluate(() => {
      const reader = window.__ndefReaders?.[0];
      if (reader && reader.onreadingerror) reader.onreadingerror();
    });
    await expect(page.locator("#status")).toHaveText("Read error, try again");
    await expect(page.locator("#uid")).toHaveText("04220000000002");
  });
});

test.describe("/test-error", () => {
  test.describe("Auth Protection", () => {
    test.use({ storageState: { cookies: [], origins: [] } });

    test("unauthenticated access redirects to login", async ({ page }) => {
      await page.goto("/test-error", { waitUntil: "domcontentloaded" });
      await page.waitForURL("**/operator/login**", { timeout: 15000 });
      await expect(page.locator('input[name="pin"]')).toBeVisible();
    });
  });

  test("the buttons drive the error pipeline from a static script: every step is logged and reported, no CSP violation", async ({ page }) => {
    const read = await armCspProbe(page);
    const reported: Array<{ source: string; message: string }> = [];
    await page.route("**/api/client-error", async (route) => {
      const body = JSON.parse(route.request().postData() ?? "null") as { source?: string; message?: string };
      reported.push({ source: body.source ?? "", message: body.message ?? "" });
      await route.fulfill({ status: 204, body: "" });
    });

    await page.goto("/test-error", { waitUntil: "load" });
    await expect(page.getByRole("heading", { name: "Error Reporting Smoke Test" })).toBeVisible();

    await page.getByRole("button", { name: "Fire reportClientError" }).click();
    await expect(page.locator("#log")).toContainText('TEST 1: Firing reportClientError("smoke-test", ...) ...');
    await expect(page.locator("#log")).toContainText("TEST 1: /api/client-error responded 204 OK");

    await page.getByRole("button", { name: "Fire unhandled Error" }).click();
    await expect(page.locator("#log")).toContainText("TEST 2: Error thrown.");
    await page.getByRole("button", { name: "Fire unhandled rejection" }).click();
    await expect(page.locator("#log")).toContainText("TEST 3: Rejection fired.");

    const kinds = () =>
      reported.map((r) => (r.source.startsWith("onerror:") ? "onerror" : r.source)).sort();
    await expect.poll(kinds).toEqual(["onerror", "smoke-test", "smoke-test-verify", "unhandledrejection"]);
    expect(reported.find((r) => r.source === "smoke-test")?.message).toBe(
      "Intentional smoke test error #1 - reportClientError direct",
    );
    expect(reported.find((r) => r.source === "smoke-test-verify")?.message).toBe(
      "Intentional smoke test error #1 - verify direct",
    );
    expect(reported.find((r) => r.source === "unhandledrejection")?.message).toBe(
      "Intentional smoke test error #3 - unhandled rejection",
    );
    const fromOnerror = reported.find((r) => r.source.startsWith("onerror:"));
    expect(fromOnerror?.message).toBe("Intentional smoke test error #2 - unhandled exception");
    expect(fromOnerror?.source).toMatch(/^onerror:.*\/static\/js\/test-error\.js/);

    await page.getByRole("button", { name: "Run all" }).click();
    await expect(page.locator("#log")).toContainText("=== Running all smoke tests ===");
    await expect(page.locator("#log")).toContainText(
      "=== All tests fired. Verify 3 client-error entries in wrangler tail ===",
    );
    await expect(page.locator("#log")).toContainText(
      "Expected: source=smoke-test, source=onerror:..., source=unhandledrejection",
    );
    await expect.poll(() => reported.length).toBe(8);

    await expect(page.locator("[onclick]")).toHaveCount(0);
    await expect(page.locator("script:not([src])")).toHaveCount(0);
    await expect(page.locator('script[src*="cdn.tailwindcss.com"]')).toHaveCount(0);
    await expect(page.locator('link[rel="stylesheet"][href^="/static/css/tailwind.css"]')).toHaveCount(1);
    // gray-950 as the Worker's compiled sheet defines it: proof the local stylesheet, not the removed CDN script, styles the page.
    await expect(page.locator("div.min-h-screen")).toHaveCSS("background-color", "oklch(0.13 0.028 261.692)");
    const probe = await read();
    expect(probe.cspViolations).toEqual([]);
    expect(probe.consoleCspErrors).toEqual([]);
  });
});
