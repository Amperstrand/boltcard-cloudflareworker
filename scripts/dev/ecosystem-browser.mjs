#!/usr/bin/env node
// npm run test:e2e:ecosystem — the ecosystem journey (ECO-03, ECO-04, ECO-05) in
// the browser tier, on wrangler's createTestHarness() (DECISIONS.md M-001,
// ADR-M1): the executor that closed the gap named at point 3 of
// docs/engineering-campaign/ecosystem/E2E-MATRIX.md, with first-party tooling
// only.
//
// Two harnesses, each with one job:
//   - the RUNNER starts one here (throwaway storage, 127.0.0.1, ephemeral port)
//     for Playwright's globalSetup (the operator login that writes the suite's
//     storage state) and hands its URL to Playwright as PLAYWRIGHT_BASE_URL;
//   - the SPEC (tests/e2e/ecosystem.spec.ts) starts its own in the test-worker
//     process and installs the journey's settlement stubs as that process's
//     fetch: the harness routes the Worker's outbound calls through the Node
//     process's globalThis.fetch, read when each call is made
//     (scripts/dev/harness-outbound-probe.mjs holds that property). The
//     journey's pages run against THAT harness, so settlement calls are
//     answered in process.
//
// While each harness is up no outbound call of its Worker can reach a network:
// the spec's stubs answer two stand-in hosts and refuse every other, and the
// runner's harness refuses and records every call (the login makes none). A run
// that recorded one on the runner's harness fails.
//
// The run cannot be green without having run. Playwright exits 0 for a skipped
// test and for a flaky one, so its exit code is not the verdict: after it exits
// 0 the JSON report is checked with scripts/ci/check-test-results.mjs against
// the `ecosystem-browser` tier — one test must pass, none may be skipped or
// flaky. A skipped spec (a lost ECOSYSTEM_BROWSER flag) fails there, and so
// does a passthrough argument that suppresses the JSON report.
//
// Usage: node scripts/dev/ecosystem-browser.mjs [--headed] [passthrough args]
//        npm run test:e2e:ecosystem

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTestHarness } from "wrangler";
import { evaluateReports } from "../ci/check-test-results.mjs";
import { PlaywrightTargetError, resolvePlaywrightTarget, resolveResultsDir } from "./playwright-target.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const ALLOWLIST_PATH = path.join(REPO_ROOT, "scripts", "ci", "skip-allowlist.json");

/** Report and artifacts of the run, relative to the repository root. */
export const ECOSYSTEM_RESULTS_DIR = "test-results/ecosystem-browser";
/** The one spec this executor runs. */
export const ECOSYSTEM_SPEC = "tests/e2e/ecosystem.spec.ts";
/** The allow-list tier the report is checked against: one pass, no skip, no flake. */
export const ECOSYSTEM_TIER = "ecosystem-browser";
/** How long Playwright gets to exit on its own after a signal before it is killed. */
export const SIGNAL_GRACE_MS = 5000;
/** What a signal ends the run with, as a shell would report it. */
const SIGNAL_EXIT_CODE = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
const SIGNALS = Object.keys(SIGNAL_EXIT_CODE);

/**
 * The argument vector, environment and report location Playwright is invoked
 * with. The target goes through the same fail-closed resolver the Playwright
 * config uses, and must come out loopback with no Playwright-managed server.
 * @param {{ baseURL: string, passthroughArgs?: string[] }} options
 * @returns {{ args: string[], env: Record<string, string>, resultsDir: string, reportPath: string }}
 */
export function buildInvocation({ baseURL, passthroughArgs = [] }) {
  const target = resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: baseURL, PLAYWRIGHT_WEB_SERVER: "none" });
  if (!target.isLoopback || target.webServer !== null) {
    throw new PlaywrightTargetError(
      `the ecosystem browser executor runs only against a loopback harness it started itself (got "${target.baseURL}").`
    );
  }
  // Refuses a results directory outside the repository.
  resolveResultsDir({ PLAYWRIGHT_RESULTS_DIR: ECOSYSTEM_RESULTS_DIR });
  return {
    args: ["test", ECOSYSTEM_SPEC, "--fail-on-flaky-tests", ...passthroughArgs],
    env: {
      PLAYWRIGHT_BASE_URL: target.baseURL,
      PLAYWRIGHT_WEB_SERVER: "none",
      PLAYWRIGHT_RESULTS_DIR: ECOSYSTEM_RESULTS_DIR,
      ECOSYSTEM_BROWSER: "1",
    },
    resultsDir: ECOSYSTEM_RESULTS_DIR,
    reportPath: `${ECOSYSTEM_RESULTS_DIR}/report.json`,
  };
}

/**
 * The fetch a harness gets when nothing makes stubs for it: every call is
 * recorded and refused, before a packet leaves the process.
 * @returns {{ fetch: typeof globalThis.fetch, recorded: string[] }}
 */
export function makeOutboundGuard() {
  /** @type {string[]} */
  const recorded = [];
  const guard = async (input) => {
    const raw = input instanceof Request ? input.url : String(input);
    let where = raw;
    try {
      where = new URL(raw).host;
    } catch {
      // Not a URL: recorded as written.
    }
    recorded.push(where);
    throw new TypeError(`no outbound call may leave the ecosystem browser runner: ${where}`);
  };
  return { fetch: guard, recorded };
}

/**
 * Whether the run happened and passed: the JSON report against the executor's
 * tier. The lines are what the runner prints.
 * @param {string} reportPath
 * @returns {{ ok: boolean, lines: string[] }}
 */
export function checkRun(reportPath) {
  const result = evaluateReports({
    reports: [{ tier: ECOSYSTEM_TIER, path: path.resolve(REPO_ROOT, reportPath) }],
    allowlist: JSON.parse(readFileSync(ALLOWLIST_PATH, "utf8")),
    repoRoot: REPO_ROOT,
  });
  return {
    ok: result.ok,
    lines: [
      ...result.summaries.map(
        (s) => `[${s.tier}] total=${s.total} passed=${s.passed} failed=${s.failed} skipped=${s.skipped} flaky=${s.flaky}`
      ),
      ...result.errors.map((e) => `  ${e}`),
    ],
  };
}

function playwrightCli() {
  return createRequire(import.meta.url).resolve("@playwright/test/cli");
}

/** @param {string[]} argv passthrough arguments */
async function main(argv) {
  process.chdir(REPO_ROOT);
  rmSync(path.join(REPO_ROOT, ECOSYSTEM_RESULTS_DIR), { recursive: true, force: true });
  mkdirSync(path.join(REPO_ROOT, ECOSYSTEM_RESULTS_DIR), { recursive: true });

  /** @type {import("node:child_process").ChildProcess | null} */
  let playwright = null;
  /** @type {NodeJS.Signals | null} */
  let interrupted = null;
  const exitCodeFor = (signal) => SIGNAL_EXIT_CODE[signal] ?? 1;
  const kill = (child, signal) => {
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  };
  const forwardSignal = (signal) => {
    if (interrupted === null) interrupted = signal;
    if (!playwright || playwright.exitCode !== null || playwright.signalCode !== null) return;
    kill(playwright, signal);
    const force = setTimeout(() => playwright && kill(playwright, "SIGKILL"), SIGNAL_GRACE_MS);
    force.unref();
  };
  const onSignal = (signal) => forwardSignal(signal);
  // Registered before the harness exists, so they run ahead of its own.
  for (const signal of SIGNALS) process.on(signal, onSignal);

  // With root: the config is this repository's wherever the command ran from.
  const server = createTestHarness({ root: REPO_ROOT, workers: [{ configPath: "./wrangler.toml" }] });
  const guard = makeOutboundGuard();
  const realFetch = globalThis.fetch;
  // Until the harness is closed: no outbound call it makes may leave.
  globalThis.fetch = guard.fetch;

  let code = 1;
  try {
    const { url } = await server.listen();
    // Miniflare answers SIGINT itself by exiting this process, which would leave
    // Playwright running and skip the close below. From here the runner owns the
    // signals: each one stops Playwright first, then the harness. Miniflare's
    // exit hook stays registered: it kills workerd if this process dies anyway.
    for (const signal of SIGNALS) {
      for (const listener of process.listeners(signal)) {
        if (listener !== onSignal) process.removeListener(signal, listener);
      }
    }
    console.error(`[ecosystem-browser] globalSetup harness listening on ${url.href}`);
    if (interrupted !== null) {
      code = exitCodeFor(interrupted);
    } else {
      const invocation = buildInvocation({ baseURL: url.href, passthroughArgs: argv });
      playwright = spawn(process.execPath, [playwrightCli(), ...invocation.args], {
        cwd: REPO_ROOT,
        stdio: "inherit",
        env: { ...process.env, ...invocation.env },
      });
      code = await new Promise((resolve, reject) => {
        playwright.once("error", reject);
        playwright.once("exit", (exitCode, signal) => resolve(signal ? exitCodeFor(signal) : (exitCode ?? 1)));
      });
      if (code === 0) {
        const check = checkRun(invocation.reportPath);
        for (const line of check.lines) console.error(`[ecosystem-browser] ${line}`);
        code = check.ok ? 0 : 1;
      }
    }
  } finally {
    // Closed before the fetch is restored: a call the Worker still makes while
    // it shuts down is refused too.
    await server.close().catch(() => {});
    globalThis.fetch = realFetch;
  }

  if (guard.recorded.length > 0) {
    console.error(`[ecosystem-browser] the globalSetup harness attempted an outbound call: ${guard.recorded.join(", ")}`);
    code = code === 0 ? 1 : code;
  }
  if (interrupted !== null) code = exitCodeFor(interrupted);
  return code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error("[ecosystem-browser] failed:", error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  );
}
