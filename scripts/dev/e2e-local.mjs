#!/usr/bin/env node
// npm run test:e2e:local — the Playwright suite against an ISOLATED, throwaway local Worker.
//
// Starts its own ephemeral Worker through worker.mjs (fresh storage, own port, own
// state file), runs the whole suite against it, writes the JSON report and the
// artifacts to test-results/e2e-local/, and ALWAYS stops the Worker again — on
// success, on failure and on Ctrl-C. Exits with the Playwright exit code.
//
// It never reuses a server it did not start: Playwright is told not to manage a
// web server at all (PLAYWRIGHT_WEB_SERVER=none), so it can neither adopt nor
// launch one behind this runner's back.
//
// Extra arguments are passed to Playwright:
//   npm run test:e2e:local -- tests/e2e/operator-ui.spec.ts
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DevEnvError, DEV_HOST, resolvePortPolicy } from "./lib.mjs";
import { resolvePlaywrightTarget, resolveResultsDir } from "./playwright-target.mjs";
import { startEnvironment, stopEnvironment } from "./worker.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
/** DEV_ENV name of the runner's own environment. */
export const E2E_ENV_NAME = "e2e-local";
/** Report + artifacts of the last run (repo-relative). */
export const E2E_RESULTS_DIR = "test-results/e2e-local";
/** How long Playwright gets to exit on its own after a Ctrl-C before it is killed. */
const SIGNAL_GRACE_MS = 5000;

/**
 * The environment, argument vector and output locations Playwright is invoked with.
 * The target is re-validated through the same fail-closed resolver the config uses,
 * and must come out loopback with no Playwright-managed server.
 * @param {{ baseURL: string, resultsDir?: string, passthroughArgs?: string[] }} options
 * @returns {{ args: string[], env: Record<string, string>, resultsDir: string }}
 */
export function buildPlaywrightInvocation({ baseURL, resultsDir = E2E_RESULTS_DIR, passthroughArgs = [] }) {
  const target = resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: baseURL, PLAYWRIGHT_WEB_SERVER: "none" });
  if (!target.isLoopback || target.webServer !== null) {
    throw new DevEnvError(`e2e-local only runs against a loopback Worker it started itself (got "${target.baseURL}").`);
  }
  resolveResultsDir({ PLAYWRIGHT_RESULTS_DIR: resultsDir }); // rejects anything outside the repository
  return {
    args: ["test", ...passthroughArgs],
    env: { PLAYWRIGHT_BASE_URL: target.baseURL, PLAYWRIGHT_WEB_SERVER: "none", PLAYWRIGHT_RESULTS_DIR: resultsDir },
    resultsDir,
  };
}

/** Where the checkout's Playwright CLI lives (a devDependency, so never `npx`-fetched). */
function playwrightCli() {
  return createRequire(import.meta.url).resolve("@playwright/test/cli");
}

/** @param {string[]} argv */
async function main(argv) {
  process.chdir(REPO_ROOT);
  // The runner owns these: a DEV_ENV / PORT / PLAYWRIGHT_* exported for another
  // purpose must not redirect it. DEV_PORTS is honoured — it is how a shared host
  // says which ports this checkout may use.
  const env = { ...process.env, DEV_ENV: E2E_ENV_NAME, DEV_PERSIST: "ephemeral" };
  delete env.PORT;
  const pool = resolvePortPolicy(env.DEV_PORTS).pool;

  rmSync(path.join(REPO_ROOT, E2E_RESULTS_DIR), { recursive: true, force: true });
  mkdirSync(path.join(REPO_ROOT, E2E_RESULTS_DIR), { recursive: true });

  /** @type {import("node:child_process").ChildProcess | null} */
  let playwright = null;
  /** @type {NodeJS.Signals | null} */
  let interruptedSignal = null;
  const startAbort = new AbortController();
  const signalExitCode = (/** @type {NodeJS.Signals | null} */ signal) =>
    signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1;

  const forwardSignal = (/** @type {NodeJS.Signals} */ signal) => {
    if (!interruptedSignal) interruptedSignal = signal;
    if (!startAbort.signal.aborted) startAbort.abort();
    if (!playwright || playwright.exitCode !== null || playwright.signalCode !== null) return;
    try {
      playwright.kill(signal);
    } catch {
      // already gone
    }
    const force = setTimeout(() => {
      try {
        playwright?.kill("SIGKILL");
      } catch {
        // already gone
      }
    }, SIGNAL_GRACE_MS);
    force.unref();
  };
  process.on("SIGINT", () => forwardSignal("SIGINT"));
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));

  // This runner owns E2E_ENV_NAME exclusively: clean up any leftover Worker from
  // a previously hard-killed run (verified via isManagedRoot) before starting fresh.
  const prior = await stopEnvironment({ repoRoot: REPO_ROOT, envName: E2E_ENV_NAME });
  if (prior.outcome === "stopped") {
    console.error(
      `[e2e-local] stopped leftover ${E2E_ENV_NAME} Worker (pid ${prior.state.pid}, port ${prior.state.port}) before starting.`
    );
  } else if (prior.outcome === "refused" || prior.outcome === "failed") {
    throw new DevEnvError(
      `could not stop previous ${E2E_ENV_NAME} environment: ${prior.message} Inspect with \`DEV_ENV=${E2E_ENV_NAME} npm run dev:status\` or stop with \`DEV_ENV=${E2E_ENV_NAME} npm run dev:stop\`.`
    );
  }
  if (interruptedSignal !== null) return signalExitCode(interruptedSignal);

  const started = await startEnvironment({ repoRoot: REPO_ROOT, env, signal: startAbort.signal });
  if (interruptedSignal !== null) {
    if (started.ok) {
      await stopEnvironment({ repoRoot: REPO_ROOT, envName: E2E_ENV_NAME });
    }
    console.error(`[e2e-local] interrupted (${interruptedSignal}) during startup; Worker stopped.`);
    return signalExitCode(interruptedSignal);
  }
  if (!started.ok) {
    console.error(`e2e-local: the ephemeral Worker did not come up: ${started.error}`);
    for (const line of started.logTail) console.error(`  ${line}`);
    return 1;
  }
  console.error(`[e2e-local] ephemeral Worker up on port ${started.state.port} (pid ${started.state.pid}); pool: ${pool.join(", ")}`);
  try {
    if (interruptedSignal !== null) return signalExitCode(interruptedSignal);
    const baseURL = `http://${DEV_HOST}:${started.state.port}`;
    const invocation = buildPlaywrightInvocation({ baseURL, passthroughArgs: argv });
    playwright = spawn(process.execPath, [playwrightCli(), ...invocation.args], {
      cwd: REPO_ROOT,
      stdio: "inherit",
      env: { ...process.env, ...invocation.env },
    });
    const exitCode = await new Promise((resolve, reject) => {
      playwright.once("error", reject);
      playwright.once("exit", (code, signal) => {
        resolve(code ?? signalExitCode(signal));
      });
    });
    return exitCode;
  } finally {
    const stopped = await stopEnvironment({ repoRoot: REPO_ROOT, envName: E2E_ENV_NAME });
    if (stopped.outcome === "stopped") {
      console.error(`[e2e-local] Worker stopped, ephemeral storage removed. Report: ${E2E_RESULTS_DIR}/report.json`);
    } else if (stopped.outcome !== "not-running" && stopped.outcome !== "stale-cleared") {
      console.error(`[e2e-local] WARNING: the Worker was NOT stopped: ${stopped.message}`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exit(code);
    },
    (/** @type {unknown} */ error) => {
      const message = error instanceof DevEnvError ? error.message : error instanceof Error ? (error.stack ?? error.message) : String(error);
      console.error(`e2e-local: ${message}`);
      process.exit(1);
    }
  );
}
