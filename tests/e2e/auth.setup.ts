import { chromium, type FullConfig, type LaunchOptions } from "@playwright/test";

async function globalSetup(config: FullConfig) {
  const baseURL = config.projects[0]?.use.baseURL;
  if (!baseURL) throw new Error("Playwright config has no baseURL");
  // The same browser options the tests get: against a loopback Worker this browser
  // reaches no other host either (playwright.config.ts).
  const browser = await chromium.launch(config.projects[0]?.use.launchOptions as LaunchOptions | undefined);
  const page = await browser.newPage();

  await page.goto(`${baseURL}/operator/login`, { waitUntil: "domcontentloaded" });
  await page.locator('input[name="pin"]').fill("1234");
  await page.locator('button[type="submit"]').click();
  await page.waitForURL("**/operator/pos**", { timeout: 15000 });

  await page.context().storageState({ path: "test-results/.auth/operator.json" });
  await browser.close();
}

export default globalSetup;
