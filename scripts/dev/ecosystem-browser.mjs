#!/usr/bin/env node
// P1 spike: the ecosystem journey in the BROWSER tier, on wrangler's
// createTestHarness() — closing the ECO-03/ECO-04/ECO-05 browser-executor gap
// of docs/engineering-campaign/ecosystem/E2E-MATRIX.md point 3 with
// first-party tooling only (no bespoke mock HTTP infrastructure).
//
// Two harnesses, each with one job:
//   - the RUNNER starts one here (throwaway storage, 127.0.0.1, ephemeral
//     port) and hands its URL to Playwright as PLAYWRIGHT_BASE_URL, so the
//     suite's globalSetup (operator login -> storageState) has a Worker to
//     log into before any test runs;
//   - the SPEC starts its own harness in the test-worker process and installs
//     the journey's settlement stubs as that process's fetch (the harness
//     routes the Worker's outbound calls through it). The journey's pages run
//     against THAT harness, so ECO-03/ECO-04 settlement calls are answered
//     in-process and nothing can leave.
//
// The standard suite is untouched: the spec skips itself unless
// ECOSYSTEM_BROWSER=1, and this runner resolves the target through the same
// fail-closed resolver the local suite uses.
//
// Usage: node scripts/dev/ecosystem-browser.mjs
//        node scripts/dev/ecosystem-browser.mjs --headed

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTestHarness } from "wrangler";
import { resolvePlaywrightTarget, resolveResultsDir } from "./playwright-target.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const passthrough = process.argv.slice(2);

// 1. The globalSetup harness: a plain Worker with no stubs (login performs no
//    outbound call). Up before Playwright starts, closed when it exits.
const server = createTestHarness({ workers: [{ configPath: "./wrangler.toml" }] });
const { url } = await server.listen();
console.log(`[ecosystem-browser] globalSetup harness listening on ${url.href}`);

// 2. Resolve the Playwright target through the fail-closed resolver.
const target = resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: url.href, PLAYWRIGHT_WEB_SERVER: "none" });
if (!target.isLoopback) {
  await server.close();
  throw new Error("the harness must be loopback");
}
const results = resolveResultsDir({ PLAYWRIGHT_RESULTS_DIR: "test-results/ecosystem-browser" });

function playwrightCli() {
  return createRequire(import.meta.url).resolve("@playwright/test/cli");
}

/** @type {import("node:child_process").ChildProcess | null} */
let playwright = null;
async function shutdown(code) {
  playwright?.kill("SIGTERM");
  await server.close().catch(() => {});
  process.exit(code);
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => shutdown(signal === "SIGINT" ? 130 : 143));
}

try {
  playwright = spawn(
    process.execPath,
    [playwrightCli(), "test", "tests/e2e/ecosystem.spec.ts", `--output=${results.outputDir}`, "--reporter=list", ...passthrough],
    {
      cwd: REPO_ROOT,
      stdio: "inherit",
      env: {
        ...process.env,
        ECOSYSTEM_BROWSER: "1",
        PLAYWRIGHT_BASE_URL: url.href,
        PLAYWRIGHT_WEB_SERVER: "none",
      },
    },
  );
  const code = await new Promise((resolve, reject) => {
    playwright.once("error", reject);
    playwright.once("exit", (code, signal) => resolve(signal ? (signal === "SIGINT" ? 130 : 143) : (code ?? 1)));
  });
  await server.close();
  process.exitCode = code;
} catch (error) {
  console.error("[ecosystem-browser] failed:", error instanceof Error ? error.message : error);
  await server.close().catch(() => {});
  process.exit(1);
}
