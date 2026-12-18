import { defineConfig } from "@playwright/test";
import {
  buildWebServer,
  loopbackOnlyUseOptions,
  resolvePlaywrightTarget,
  resolveResultsDir,
} from "./scripts/dev/playwright-target.mjs";

// FAIL CLOSED: this throws when PLAYWRIGHT_BASE_URL is unset, malformed, or names a
// non-loopback host without PLAYWRIGHT_ALLOW_REMOTE=1 — before any test runs. The
// suite performs financial operations, so it has no default target any more (it used
// to fall back to the production deployment). Logic + unit tests: scripts/dev/, tests/dev/.
const target = resolvePlaywrightTarget({
  PLAYWRIGHT_BASE_URL: process.env.PLAYWRIGHT_BASE_URL,
  PLAYWRIGHT_ALLOW_REMOTE: process.env.PLAYWRIGHT_ALLOW_REMOTE,
  PLAYWRIGHT_PORT: process.env.PLAYWRIGHT_PORT,
  PLAYWRIGHT_WEB_SERVER: process.env.PLAYWRIGHT_WEB_SERVER,
});
const results = resolveResultsDir({
  PLAYWRIGHT_RESULTS_DIR: process.env.PLAYWRIGHT_RESULTS_DIR,
});

export default defineConfig({
  testDir: "./tests/e2e",
  globalSetup: "./tests/e2e/auth.setup.ts",
  testMatch: [
    "operator-ui.spec.ts",
    "virtual-card.spec.ts",
    "financial-flows.spec.ts",
    "hardware-lifecycle.spec.ts",
    "cardholder-selfservice.spec.ts",
    "identity-2fa.spec.ts",
    "nfc-ui.spec.ts",
    "hardware-financial.spec.ts",
    "hardware-selfservice.spec.ts",
    "user-stories.spec.ts",
    "credential-flows.spec.ts",
    "dashboard.spec.ts",
    "nostr-pairing.spec.ts",
    "health-dashboard.spec.ts",
    "idempotency.spec.ts",
    "login-topup-idempotency.spec.ts",
    "pos-keyboard-wedge.spec.ts",
    "pos-menu-items.spec.ts",
    "nfc-hold.spec.ts",
    "card-tap-url.spec.ts",
    "card-audit-method.spec.ts",
    "login-tap-race.spec.ts",
    "journeys.spec.ts",
    "ecosystem.spec.ts",
    "link-attributes.spec.ts",
    "shift-report.spec.ts",
    "inline-script-pages.spec.ts",
    "loopback-only.spec.ts",
    "script-versioning.spec.ts",
    "operator-tools.spec.ts",
  ],
  fullyParallel: false,
  retries: target.isLoopback ? 1 : 2,
  timeout: 60000,
  expect: { timeout: 10000 },
  outputDir: results.outputDir,
  reporter: [
    ["list"],
    ["json", { outputFile: results.jsonReport }],
    ["html", { outputFolder: results.htmlReport, open: "never" }],
  ],
  use: {
    baseURL: target.baseURL,
    headless: true,
    screenshot: "on",
    video: "on",
    trace: "retain-on-failure",
    storageState: "test-results/.auth/operator.json",
    // A loopback run reaches nothing but the Worker under test. A page that names
    // another host (issue #157: the production route host) fails where it stands
    // instead of sending this suite's taps and operator actions to that host.
    ...(target.isLoopback ? loopbackOnlyUseOptions(target.hostname) : {}),
  },
  projects: [
    {
      name: "chromium",
      use: { browserName: "chromium" },
    },
  ],
  // workerd deadlocks under parallel DO load against a single local dev server
  // ("all goroutines are asleep - deadlock!" → wrangler exit 1 — issue #64).
  // Serialize loopback runs; remote runs stay parallel.
  ...(target.isLoopback ? { workers: 1 } : {}),
  // The webServer follows the base URL's port (or PLAYWRIGHT_PORT) — never a
  // hard-coded one. It is only configured for a loopback target, and never when the
  // server is managed elsewhere (npm run dev, npm run test:e2e:local).
  webServer: target.webServer ? buildWebServer(target.webServer.port, target.webServer.hostname) : undefined,
});
