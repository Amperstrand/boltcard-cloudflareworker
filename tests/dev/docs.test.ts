import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

describe("CONTRIBUTING.md setup instructions", () => {
  it("uses the actual repository name boltcard-cloudflareworker in clone and cd commands", () => {
    const content = readFileSync(path.join(REPO_ROOT, "CONTRIBUTING.md"), "utf8");
    expect(content).toContain("git clone https://github.com/your-username/boltcard-cloudflareworker.git");
    expect(content).toContain("cd boltcard-cloudflareworker");
    expect(content).not.toContain("boltcard-cloudflare-worker");
  });
});

describe("Playwright specs — single source of truth for baseURL (Finding 7)", () => {
  const SPEC_FILES = [
    "tests/e2e/auth.setup.ts",
    "tests/e2e/dashboard.spec.ts",
    "tests/e2e/hardware-lifecycle.spec.ts",
    "tests/e2e/health-dashboard.spec.ts",
  ];

  it("never reads raw process.env.PLAYWRIGHT_BASE_URL or falls back to production", () => {
    for (const rel of SPEC_FILES) {
      const content = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      expect(content, rel).not.toContain("PLAYWRIGHT_BASE_URL");
      expect(content, rel).not.toContain("boltcardpoc.psbt.me");
    }
  });

  it("derives local-skip in dashboard.spec.ts from the shared isLoopbackHostname helper", () => {
    const content = readFileSync(path.join(REPO_ROOT, "tests/e2e/dashboard.spec.ts"), "utf8");
    expect(content).toContain("isLoopbackHostname");
    expect(content).toContain("scripts/dev/playwright-target.mjs");
    expect(content).toContain("isLoopbackHostname(new URL(baseURL).hostname)");
  });

  it("uses auto-retrying expectation in Card Audit Page visibility test (FLAKY-1)", () => {
    const content = readFileSync(path.join(REPO_ROOT, "tests/e2e/operator-ui.spec.ts"), "utf8");
    const start = content.indexOf('test("Card Audit Page - renders filter buttons and table area"');
    const end = content.indexOf('test("Debug Console', start);
    const block = content.slice(start, end);
    expect(block).not.toContain("hasTable || hasEmpty || hasLoading");
    expect(block).toMatch(/expect\s*\.poll\(/);
  });
});
