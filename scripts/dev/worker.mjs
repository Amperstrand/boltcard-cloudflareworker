#!/usr/bin/env node
// Local dev environments for the Boltcard Worker — Node 22, no dependencies.
//
//   npm run dev              start a Worker, detached and non-interactive; prints
//                            WORKER_URL=http://127.0.0.1:<port> once GET /status is 200
//   npm run dev:status       pid alive?, port, uptime, storage, live /status JSON
//   npm run dev:stop         stop ONLY the process tree this tool recorded
//   npm run dev:reset        stop, wipe this environment's storage, start
//   npm run dev:logs [N]     last N lines of the wrangler log (default 50)
//
// Environments are independent. DEV_ENV=<name> gives each its own port, storage,
// state file and log under .wrangler/dev/<name>/, so several can run at once.
//
//   PORT=<n>            use this port (never falls back to another one)
//   DEV_PORTS=8890,8897 ports this checkout may use (auto-selection pool + PORT allowlist)
//   DEV_PERSIST=ephemeral  keep storage in a temp dir that is deleted on stop
//
// The pure logic (port selection, allowlist checks, state parsing) lives in
// lib.mjs and is re-exported here; tests/dev/ covers it.
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, get } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_ENV_NAME,
  DEV_HOST,
  DevEnvError,
  PERSIST_EPHEMERAL,
  STATE_VERSION,
  descendantsOf,
  envPaths,
  formatUptime,
  isManagedRoot,
  normalizeEnvName,
  parsePort,
  parsePsTree,
  parseState,
  resolvePersistMode,
  resolvePortPolicy,
  selectPort,
  tailLines,
} from "./lib.mjs";

export {
  DEFAULT_ENV_NAME,
  DEFAULT_PORT_RANGE,
  DEV_HOST,
  DevEnvError,
  descendantsOf,
  envPaths,
  formatPool,
  formatUptime,
  isManagedRoot,
  normalizeEnvName,
  parsePort,
  parsePsTree,
  parseState,
  resolvePersistMode,
  resolvePortPolicy,
  selectPort,
  tailLines,
} from "./lib.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
/** GET /status must answer 200 within this time or the start fails. */
const HEALTH_TIMEOUT_MS = 60_000;
/** Log lines shown when a start fails. */
const START_FAILURE_LOG_LINES = 40;
const DEFAULT_LOG_LINES = 50;

const USAGE = `Usage: node scripts/dev/worker.mjs <start|status|stop|reset|logs> [lines]

  start        start the environment (default); prints WORKER_URL=... and the /status JSON
  status       show pid, port, uptime, storage and the live /status JSON
  stop         stop only the process tree recorded for this environment
  reset        stop, delete this environment's storage, start again
  logs [N]     show the last N lines of the wrangler log (default ${DEFAULT_LOG_LINES})

Environment: DEV_ENV=<name> (default "${DEFAULT_ENV_NAME}"), PORT=<n>, DEV_PORTS=<list>, DEV_PERSIST=ephemeral`;

// ── process / port inspection ───────────────────────────────────────────────────

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sleep for `ms`, resolving immediately when `signal` aborts. */
function sleepAbortable(/** @type {number} */ ms, /** @type {AbortSignal | undefined} */ signal) {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(undefined);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(undefined);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Run a system tool and return its stdout, or "" when it is unavailable or fails. */
function capture(/** @type {string} */ command, /** @type {string[]} */ args) {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/** True while <port> is free on the dev host (nothing is bound to it). */
function probePortFree(/** @type {number} */ port) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.unref();
    probe.once("error", () => resolve(false));
    probe.listen({ port, host: DEV_HOST, exclusive: true }, () => probe.close(() => resolve(true)));
  });
}

/** Is this pid a zombie? kill(pid, 0) succeeds for zombies, so they need their own check. */
function isZombie(/** @type {number} */ pid) {
  return capture("ps", ["-o", "stat=", "-p", String(pid)]).startsWith("Z");
}

/** A live, non-zombie process? */
function pidAlive(/** @type {number} */ pid) {
  try {
    process.kill(pid, 0);
  } catch (/** @type {NodeJS.ErrnoException} */ error) {
    return error.code === "EPERM"; // exists, but belongs to someone else
  }
  return !isZombie(pid);
}

/** Full command line of a pid ("" when it is gone or cannot be read). */
function cmdline(/** @type {number} */ pid) {
  const fromPs = capture("ps", ["-o", "args=", "-p", String(pid)]);
  if (fromPs !== "") return fromPs;
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
  } catch {
    return "";
  }
}

/** Parent -> children map of every process on this host. */
function processTable() {
  return parsePsTree(capture("ps", ["-A", "-o", "pid=,ppid="]));
}

/**
 * PIDs listening on the dev host's <port>, or null when this platform cannot tell.
 * Best effort: only used to confirm that a Worker which just came up is OURS.
 * @returns {number[] | null}
 */
function listenerPids(/** @type {number} */ port) {
  if (process.platform === "linux") {
    try {
      const out = execFileSync("ss", ["-ltnpH", `sport = :${port}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      return [...out.matchAll(/pid=(\d+)/g)].map((match) => Number(match[1]));
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      return [...out.matchAll(/^p(\d+)/gm)].map((match) => Number(match[1]));
    } catch (/** @type {NodeJS.ErrnoException} */ error) {
      return error.status === 1 ? [] : null; // lsof exits 1 when nothing listens
    }
  }
  return null;
}

/** GET /status straight at the loopback address (node:http, so no proxy variable can intervene). */
function getStatus(/** @type {number} */ port, /** @type {AbortSignal | undefined} */ signal) {
  if (signal?.aborted) return Promise.resolve({ status: 0, json: null, body: "" });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (/** @type {{ status: number, json: unknown, body: string }} */ result) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const request = get({ host: DEV_HOST, port, path: "/status", timeout: 2000, headers: { accept: "application/json" } }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (/** @type {string} */ chunk) => {
        body += chunk;
      });
      response.on("error", () => finish({ status: 0, json: null, body: "" }));
      response.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(body);
        } catch {
          // Not JSON: the raw body is reported instead.
        }
        finish({ status: response.statusCode ?? 0, json, body });
      });
    });
    const onAbort = () => {
      request.destroy(new Error("aborted"));
      finish({ status: 0, json: null, body: "" });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", () => finish({ status: 0, json: null, body: "" }));
  });
}

async function waitUntil(/** @type {() => boolean} */ predicate, /** @type {number} */ timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return false;
    await sleep(200);
  }
  return true;
}

async function waitUntilAsync(/** @type {() => Promise<boolean>} */ predicate, /** @type {number} */ timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
  return true;
}

/** Collect every live PID in `state.pid`'s tree that passes `isManagedRoot`. */
function collectManagedPids(/** @type {import("./lib.mjs").DevState} */ state) {
  const tree = descendantsOf(state.pid, processTable());
  /** @type {number[]} */
  const matched = [];
  for (const pid of tree) {
    if (pidAlive(pid) && isManagedRoot(cmdline(pid), state)) matched.push(pid);
  }
  return matched;
}

/** Recorded PIDs (root + managed_pids) that are still alive and verified by `isManagedRoot`. */
function liveManagedPids(/** @type {import("./lib.mjs").DevState} */ state) {
  const candidates = [...new Set([state.pid, ...(state.managed_pids ?? [])])];
  return candidates.filter((pid) => pidAlive(pid) && isManagedRoot(cmdline(pid), state));
}

/** Format a `dev:<subcommand>` command with `DEV_ENV=<name>` when not the default env. */
function devCommand(/** @type {string} */ envName, /** @type {string} */ script) {
  return envName === DEFAULT_ENV_NAME ? `npm run ${script}` : `DEV_ENV=${envName} npm run ${script}`;
}

// ── storage helpers ─────────────────────────────────────────────────────────────

function readStateFile(/** @type {string} */ file) {
  try {
    return parseState(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

function writeStateFile(/** @type {string} */ file, /** @type {object} */ state) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}

/** Delete a directory only when it lies inside `root` (never anything else). */
function removeDirInside(/** @type {string} */ target, /** @type {string} */ root) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new DevEnvError(`refusing to delete "${target}": it is not inside "${root}".`);
  }
  rmSync(target, { recursive: true, force: true });
}

/** Delete a temp storage dir this tool created (names are prefixed), leaving everything else alone. */
function removeEphemeralDir(/** @type {string} */ dir) {
  const relative = path.relative(path.resolve(tmpdir()), path.resolve(dir));
  const owned = path.basename(dir).startsWith("boltcard-dev-") && relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  if (owned) rmSync(dir, { recursive: true, force: true });
  return owned;
}

// ── wrangler ────────────────────────────────────────────────────────────────────

/**
 * How to launch wrangler: the checkout's own copy (`wrangler/package.json` resolves
 * under npm and every pnpm layout), falling back to `npx wrangler`.
 * @returns {{ command: string, args: string[] }}
 */
function wranglerCommand(/** @type {string} */ repoRoot) {
  try {
    const require = createRequire(path.join(repoRoot, "package.json"));
    const bin = path.join(path.dirname(require.resolve("wrangler/package.json")), "bin", "wrangler.js");
    if (existsSync(bin)) return { command: process.execPath, args: [bin] };
  } catch {
    // fall through to npx
  }
  return { command: process.platform === "win32" ? "npx.cmd" : "npx", args: [] };
}

function gitHead(/** @type {string} */ repoRoot) {
  return capture("git", ["-C", repoRoot, "rev-parse", "HEAD"]) || "unknown";
}

// ── start / stop / status ───────────────────────────────────────────────────────

/**
 * Start one dev environment and wait until GET /status answers 200.
 *
 * Refuses to start on top of a live environment (DevEnvError). A Worker that does
 * not come up is stopped again and reported as { ok: false } with its last log lines.
 * @param {{ repoRoot?: string, env?: Record<string, string | undefined>, healthTimeoutMs?: number, signal?: AbortSignal }} [options]
 */
export async function startEnvironment({ repoRoot = REPO_ROOT, env = process.env, healthTimeoutMs = HEALTH_TIMEOUT_MS, signal } = {}) {
  const envName = normalizeEnvName(env.DEV_ENV);
  const persistMode = resolvePersistMode(env.DEV_PERSIST);
  const policy = resolvePortPolicy(env.DEV_PORTS);
  const paths = envPaths(repoRoot, envName);

  const previous = readStateFile(paths.stateFile);
  if (previous) {
    const runningPids = liveManagedPids(previous);
    if (runningPids.length > 0) {
      throw new DevEnvError(
        `DEV_ENV "${envName}" is already running (pid ${runningPids[0]}, port ${previous.port}, up ${formatUptime(
          Date.now() - Date.parse(previous.started_at)
        )}). Use "${devCommand(envName, "dev:status")}" / "${devCommand(envName, "dev:stop")}", or start another environment with DEV_ENV=<name>.`
      );
    }
    // Stale: the pid is dead or was recycled by an unrelated process. Never signalled; just forgotten.
    rmSync(paths.stateFile, { force: true });
    if (previous.ephemeral) removeEphemeralDir(previous.persist_dir);
  }

  if (signal?.aborted) {
    return {
      ok: false,
      aborted: true,
      state: {
        version: STATE_VERSION,
        env: envName,
        pid: 0,
        port: 0,
        persist_dir: paths.persistDir,
        ephemeral: persistMode === PERSIST_EPHEMERAL,
        started_at: new Date().toISOString(),
        git_head: gitHead(repoRoot),
        node_version: process.version,
        log_path: paths.logFile,
      },
      error: "aborted before start",
      stopped: true,
      logTail: [],
    };
  }

  const candidates = new Set(policy.pool);
  const wanted = parsePort(env.PORT);
  if (wanted !== null) candidates.add(wanted);
  const free = new Set();
  for (const candidate of candidates) {
    if (await probePortFree(candidate)) free.add(candidate);
  }
  const { port, source } = selectPort({ port: env.PORT, policy, isFree: (candidate) => free.has(candidate) });

  const ephemeral = persistMode === PERSIST_EPHEMERAL;
  let persistDir;
  if (ephemeral) {
    persistDir = mkdtempSync(path.join(tmpdir(), `boltcard-dev-${envName}-`));
  } else {
    persistDir = paths.persistDir;
    mkdirSync(persistDir, { recursive: true });
  }
  mkdirSync(paths.envDir, { recursive: true });
  appendFileSync(
    paths.logFile,
    `\n===== npm run dev ${new Date().toISOString()} port=${port} (${source}) storage=${persistDir} =====\n`
  );

  const wrangler = wranglerCommand(repoRoot);
  const logFd = openSync(paths.logFile, "a");
  const child = spawn(
    wrangler.command,
    [
      ...wrangler.args,
      "dev",
      "--ip",
      DEV_HOST,
      "--port",
      String(port),
      "--persist-to",
      persistDir,
      "--show-interactive-dev-session",
      "false",
    ],
    { cwd: repoRoot, detached: true, stdio: ["ignore", logFd, logFd] }
  );
  closeSync(logFd);
  try {
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  } catch (/** @type {Error} */ error) {
    if (ephemeral) removeEphemeralDir(persistDir);
    throw new DevEnvError(`could not start wrangler (${wrangler.command} ${wrangler.args.join(" ")}): ${error.message}`);
  }

  /** @type {import("./lib.mjs").DevState} */
  const state = {
    version: STATE_VERSION,
    env: envName,
    pid: /** @type {number} */ (child.pid),
    port,
    persist_dir: persistDir,
    ephemeral,
    started_at: new Date().toISOString(),
    git_head: gitHead(repoRoot),
    node_version: process.version,
    log_path: paths.logFile,
  };
  // State first, health second: a slow or broken Worker must still be stoppable.
  writeStateFile(paths.stateFile, state);
  child.unref();

  const exited = () => child.exitCode !== null || child.signalCode !== null;
  let error = "";
  let status = null;
  const deadline = Date.now() + healthTimeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      error = "aborted during startup";
      break;
    }
    if (exited() || !pidAlive(state.pid)) {
      error = "wrangler exited before GET /status answered 200.";
      break;
    }
    const probe = await getStatus(port, signal);
    if (signal?.aborted) {
      error = "aborted during startup";
      break;
    }
    if (probe.status === 200) {
      status = probe.json ?? probe.body;
      break;
    }
    await sleepAbortable(250, signal);
  }
  if (!error && signal?.aborted) error = "aborted during startup";
  if (!error && status === null) error = `GET /status did not answer 200 within ${Math.round(healthTimeoutMs / 1000)}s.`;

  if (!error) {
    // The port was free a moment ago, so whatever listens on it now must be our tree.
    const listeners = listenerPids(port);
    const foreign = (listeners ?? []).filter((pid) => !descendantsOf(state.pid, processTable()).includes(pid));
    if (listeners && listeners.length > 0 && foreign.length > 0) {
      error = `port ${port} is served by pid ${foreign.join(", ")}, which this command did not start.`;
    }
  }

  if (!error) {
    const managedPids = collectManagedPids(state);
    if (managedPids.length > 0) {
      state.managed_pids = managedPids;
      writeStateFile(paths.stateFile, state);
    }
    return { ok: true, state, status, source };
  }
  const stopped = await stopTree(state);
  if (stopped.ok) {
    rmSync(paths.stateFile, { force: true });
    if (state.ephemeral) removeEphemeralDir(state.persist_dir);
  }
  return {
    ok: false,
    aborted: Boolean(signal?.aborted),
    state,
    error,
    stopped: stopped.ok,
    logTail: tailLines(readLogFile(paths.logFile), START_FAILURE_LOG_LINES),
  };
}

/** @param {string} logFile */
function readLogFile(logFile) {
  try {
    return readFileSync(logFile, "utf8");
  } catch {
    return "";
  }
}

/**
 * Stop ONLY the process tree recorded for an environment.
 *
 * The root pid must still be the wrangler process this tool started for THAT
 * environment — its command line has to carry the environment's own --port and
 * --persist-to values — otherwise nothing is signalled.
 * @returns {Promise<{ ok: true, signalled: number } | { ok: false, stale: true } | { ok: false, error: string }>}
 */
async function stopTree(/** @type {import("./lib.mjs").DevState} */ state) {
  const candidates = [...new Set([state.pid, ...(state.managed_pids ?? [])])];
  const table = processTable();
  /** @type {number[]} */
  const verifiedRoots = [];
  let sawUnverifiedAlive = false;
  /** @type {number | null} */
  let unreadablePid = null;

  for (const pid of candidates) {
    if (!pidAlive(pid)) continue;
    const commandLine = cmdline(pid);
    if (isManagedRoot(commandLine, state)) {
      verifiedRoots.push(pid);
    } else if (commandLine === "") {
      if (unreadablePid === null) unreadablePid = pid;
    } else {
      sawUnverifiedAlive = true;
    }
  }

  if (verifiedRoots.length === 0) {
    if (unreadablePid !== null) {
      return {
        ok: false,
        error: `cannot verify what pid ${unreadablePid} is (its command line is unreadable), so nothing was signalled. Remove ${envPaths(REPO_ROOT, state.env).stateFile} by hand once you have checked the process.`,
      };
    }
    if (sawUnverifiedAlive) return { ok: false, stale: true };
    return { ok: true, signalled: 0 };
  }

  /** @type {Set<number>} */
  const treeSet = new Set();
  for (const root of verifiedRoots) {
    for (const pid of descendantsOf(root, table)) treeSet.add(pid);
  }
  const tree = [...treeSet];
  for (const pid of tree) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
  const gone = () => tree.every((pid) => !pidAlive(pid));
  if (!(await waitUntil(gone, 8000))) {
    for (const pid of tree) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    if (!(await waitUntil(gone, 3000))) {
      return { ok: false, error: `still alive after SIGKILL: ${tree.filter(pidAlive).join(", ")}` };
    }
  }
  return { ok: true, signalled: tree.length };
}

/**
 * Stop an environment and remove its ephemeral storage.
 * @param {{ repoRoot?: string, envName?: string }} [options]
 * @returns {Promise<{ outcome: "stopped" | "not-running" | "stale-cleared", state?: import("./lib.mjs").DevState, signalled?: number } | { outcome: "refused" | "failed", state: import("./lib.mjs").DevState, message: string }>}
 */
export async function stopEnvironment({ repoRoot = REPO_ROOT, envName = DEFAULT_ENV_NAME } = {}) {
  const resolvedEnv = normalizeEnvName(envName);
  const paths = envPaths(repoRoot, resolvedEnv);
  const state = readStateFile(paths.stateFile);
  if (!state) return { outcome: "not-running" };
  if (state.env !== resolvedEnv) {
    return {
      outcome: "refused",
      state,
      message: `state file ${paths.stateFile} belongs to DEV_ENV "${state.env}", not "${resolvedEnv}"; nothing was signalled.`,
    };
  }
  const result = await stopTree(state);
  if (!result.ok && !("stale" in result)) return { outcome: "refused", state, message: result.error };

  const signalled = result.ok ? result.signalled : 0;
  if (signalled > 0) {
    await waitUntilAsync(() => probePortFree(state.port), 2000);
  }
  const probe = await getStatus(state.port);
  const portFree = await probePortFree(state.port);
  if (probe.status > 0 || !portFree) {
    const detail =
      probe.status > 0
        ? `something still answers GET /status (HTTP ${probe.status}) on port ${state.port}`
        : `port ${state.port} is still in use`;
    return {
      outcome: "stale" in result ? "refused" : "failed",
      state,
      message: `${detail} after checking recorded processes (${signalled} process(es) signalled). Unverified or orphaned processes were not signalled; inspect what listens on port ${state.port} before clearing ${paths.stateFile}.`,
    };
  }

  rmSync(paths.stateFile, { force: true });
  if (state.ephemeral) removeEphemeralDir(state.persist_dir);
  if ("stale" in result) return { outcome: "stale-cleared", state };
  return { outcome: "stopped", state, signalled };
}

/**
 * Report on an environment: is its recorded Worker alive, and does it answer?
 * "foreign" means something answers on the port that is NOT this environment's
 * Worker — its output is never reported as if it were.
 * @param {{ repoRoot?: string, envName?: string }} [options]
 */
export async function statusEnvironment({ repoRoot = REPO_ROOT, envName = DEFAULT_ENV_NAME } = {}) {
  const resolvedEnv = normalizeEnvName(envName);
  const paths = envPaths(repoRoot, resolvedEnv);
  const state = readStateFile(paths.stateFile);
  const startCmd = devCommand(resolvedEnv, "dev");
  if (!state) {
    return {
      env: resolvedEnv,
      running: false,
      health: "down",
      reason: existsSync(paths.stateFile)
        ? `not running: ${paths.stateFile} exists but is not a readable state file. It can be deleted by hand.`
        : `not started: no state file. Start it with \`${startCmd}\`.`,
    };
  }
  if (state.env !== resolvedEnv) {
    return {
      env: resolvedEnv,
      running: false,
      health: "down",
      reason: `not running: ${paths.stateFile} belongs to DEV_ENV "${state.env}", not "${resolvedEnv}".`,
    };
  }
  const livePids = liveManagedPids(state);
  const probe = await getStatus(state.port);
  const answering = probe.status === 200;
  if (livePids.length === 0) {
    return {
      env: resolvedEnv,
      running: false,
      state,
      health: answering ? "foreign" : "down",
      reason: answering
        ? `the recorded Worker (pid ${state.pid}) is gone, but something else answers GET /status on port ${state.port}. It is NOT this environment's Worker and was not touched.`
        : `the recorded Worker (pid ${state.pid}) is not running (stale state).`,
    };
  }
  return {
    env: resolvedEnv,
    running: true,
    state,
    livePids,
    cmdline: cmdline(livePids[0]),
    health: answering ? "healthy" : "unreachable",
    status: probe.json ?? probe.body,
    uptimeMs: Date.now() - Date.parse(state.started_at),
  };
}

/** Stop, delete the environment's persistent storage, start again. */
export async function resetEnvironment({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const envName = normalizeEnvName(env.DEV_ENV);
  const paths = envPaths(repoRoot, envName);
  const stopped = await stopEnvironment({ repoRoot, envName });
  if (stopped.outcome === "refused" || stopped.outcome === "failed") {
    throw new DevEnvError(`reset aborted, nothing deleted: ${stopped.message}`);
  }
  removeDirInside(paths.persistDir, paths.envDir);
  return startEnvironment({ repoRoot, env });
}

// ── CLI ─────────────────────────────────────────────────────────────────────────

/** @param {NonNullable<Awaited<ReturnType<typeof statusEnvironment>>["state"]>} state */
function printState(state) {
  console.log(`DEV_ENV=${state.env}`);
  console.log(`PID=${state.pid}`);
  console.log(`PORT=${state.port}`);
  console.log(`WORKER_URL=http://${DEV_HOST}:${state.port}`);
  console.log(`STARTED_AT=${state.started_at}`);
  console.log(`PERSIST_DIR=${state.persist_dir} (${state.ephemeral ? "ephemeral" : "persistent"})`);
  console.log(`LOG_FILE=${state.log_path}`);
  console.log(`GIT_HEAD=${state.git_head}`);
  console.log(`NODE_VERSION=${state.node_version}`);
}

async function cmdStart(/** @type {string} */ envName) {
  const result = await startEnvironment({ env: { ...process.env, DEV_ENV: envName } });
  if (!result.ok) return cmdStartReportFailure(result);
  console.error(`dev: DEV_ENV "${result.state.env}" listening on port ${result.state.port} (${result.source}); log: ${result.state.log_path}`);
  console.log(`WORKER_URL=http://${DEV_HOST}:${result.state.port}`);
  console.log(JSON.stringify(result.status, null, 2));
  return 0;
}

async function cmdStatus(/** @type {string} */ envName) {
  const status = await statusEnvironment({ envName });
  if (status.env !== envName || (status.state && status.state.env !== envName)) {
    throw new DevEnvError(`internal error: status inspected DEV_ENV "${status.env}" instead of "${envName}".`);
  }
  if (!status.state) {
    console.log(`DEV_ENV=${status.env}`);
    console.log("RUNNING=false");
    console.log(`REASON=${status.reason}`);
    return 1;
  }
  printState(status.state);
  console.log(`RUNNING=${status.running}`);
  console.log(`UPTIME=${formatUptime(Date.now() - Date.parse(status.state.started_at))}`);
  if (status.livePids && status.livePids.length > 0) {
    console.log(`LIVE_PIDS=${status.livePids.join(",")}`);
    if (!status.livePids.includes(status.state.pid)) {
      console.log(
        `NOTE=recorded launcher pid ${status.state.pid} is gone; the Worker is served by the recorded process(es) above, and "${devCommand(envName, "dev:stop")}" stops them.`
      );
    }
  }
  console.log(`HEALTH=${status.health}`);
  console.log(`REASON=${status.reason ?? "-"}`);
  if (status.running) console.log(JSON.stringify(status.status, null, 2));
  return status.running && status.health === "healthy" ? 0 : 1;
}

async function cmdStop(/** @type {string} */ envName) {
  const result = await stopEnvironment({ envName });
  switch (result.outcome) {
    case "not-running":
      console.log(`dev: DEV_ENV "${envName}" is not running.`);
      return 0;
    case "stopped":
      const storage = result.state.ephemeral
        ? "ephemeral storage removed"
        : `persistent storage kept in ${result.state.persist_dir}`;
      console.log(
        `dev: stopped DEV_ENV "${envName}" (pid ${result.state.pid}, port ${result.state.port}, ${result.signalled} process(es) signalled; ${storage}).`
      );
      return 0;
    case "stale-cleared":
      console.log(`dev: DEV_ENV "${envName}" was not running (stale state forgotten; pid ${result.state.pid} was not signalled).`);
      return 0;
    default:
      console.error(`dev: DEV_ENV "${envName}" was NOT stopped: ${result.message}`);
      return 1;
  }
}

async function cmdReset(/** @type {string} */ envName) {
  const result = await resetEnvironment({ env: { ...process.env, DEV_ENV: envName } });
  if (!result.ok) return cmdStartReportFailure(result);
  console.error(`dev: reset DEV_ENV "${envName}" (storage deleted and recreated)`);
  console.log(`WORKER_URL=http://${DEV_HOST}:${result.state.port}`);
  console.log(JSON.stringify(result.status, null, 2));
  return 0;
}

/** @param {{ ok: false, state: import("./lib.mjs").DevState, error: string, stopped: boolean, logTail: string[] }} result */
function cmdStartReportFailure(result) {
  const stopCmd = result.state.env === DEFAULT_ENV_NAME ? "npm run dev:stop" : `DEV_ENV=${result.state.env} npm run dev:stop`;
  console.error(`dev: DEV_ENV "${result.state.env}" did not come up on port ${result.state.port}: ${result.error}`);
  if (!result.stopped) console.error(`dev: its wrangler process could NOT be stopped — run \`${stopCmd}\`.`);
  console.error(`--- last ${result.logTail.length} log lines of ${result.state.log_path} ---`);
  for (const line of result.logTail) console.error(`  ${line}`);
  return 1;
}

function cmdLogs(/** @type {string} */ envName, /** @type {string | undefined} */ raw) {
  const lines = raw === undefined ? DEFAULT_LOG_LINES : Number(raw);
  if (!Number.isInteger(lines) || lines < 0 || lines > 1_000_000) {
    console.error(`dev: "logs" takes a number of lines (got "${raw}").`);
    return 2;
  }
  const { logFile } = envPaths(REPO_ROOT, envName);
  if (!existsSync(logFile)) {
    console.log(`dev: no log yet for DEV_ENV "${envName}" (${logFile}).`);
    return 1;
  }
  const tail = tailLines(readLogFile(logFile), lines);
  if (tail.length > 0) console.log(tail.join("\n"));
  return 0;
}

/** @param {string[]} argv */
async function main(argv) {
  const [subcommand = "start", ...rest] = argv;
  if (subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    console.error(USAGE);
    return 0;
  }
  process.chdir(REPO_ROOT);
  const envName = normalizeEnvName(process.env.DEV_ENV);
  switch (subcommand) {
    case "start":
      return cmdStart(envName);
    case "status":
      return cmdStatus(envName);
    case "stop":
      return cmdStop(envName);
    case "reset":
      return cmdReset(envName);
    case "logs":
      return cmdLogs(envName, rest[0]);
    default:
      console.error(`dev: unknown subcommand "${subcommand}".\n\n${USAGE}`);
      return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exit(code);
    },
    (/** @type {unknown} */ error) => {
      const message = error instanceof DevEnvError ? error.message : error instanceof Error ? (error.stack ?? error.message) : String(error);
      console.error(`dev: ${message}`);
      process.exit(1);
    }
  );
}
