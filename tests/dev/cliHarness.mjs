import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

const REAL_REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const DEV_SCRIPTS = ["lib.mjs", "worker.mjs", "e2e-local.mjs", "playwright-target.mjs"];
const FORBIDDEN_PORTS = new Set([8787, 8788, 8891, 8892, 8893, 8894, 8895, 8896, 8898, 8899, 35963, 35964, 35973, 35974]);

const STUB_WRANGLER_BIN = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";

if (process.env.STUB_PIDS_FILE) appendFileSync(process.env.STUB_PIDS_FILE, process.pid + "\\n");
const cliPath = path.resolve(import.meta.dirname, "..", "wrangler-dist", "cli.js");
const child = spawn(process.execPath, [cliPath, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: process.env,
});
const forward = (sig) => {
  try { child.kill(sig); } catch {}
};
process.on("SIGTERM", () => forward("SIGTERM"));
process.on("SIGINT", () => forward("SIGINT"));
child.on("exit", (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
`;

const STUB_WRANGLER_CLI = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";

if (process.env.STUB_PIDS_FILE) appendFileSync(process.env.STUB_PIDS_FILE, process.pid + "\\n");
const workerPath = path.resolve(import.meta.dirname, "stub-workerd.js");
const child = spawn(process.execPath, [workerPath, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: process.env,
});
const forward = (sig) => {
  try { child.kill(sig); } catch {}
};
process.on("SIGTERM", () => forward("SIGTERM"));
process.on("SIGINT", () => forward("SIGINT"));
child.on("exit", (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
`;

const STUB_WORKERD = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

if (process.env.STUB_PIDS_FILE) appendFileSync(process.env.STUB_PIDS_FILE, process.pid + "\\n");
const args = process.argv.slice(2);
const portIdx = args.indexOf("--port");
const persistIdx = args.indexOf("--persist-to");
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 8890;
const persistDir = persistIdx >= 0 ? args[persistIdx + 1] : "";
const delayMs = Number(process.env.STUB_WRANGLER_DELAY_MS || "0");
const ignoreSignals = process.env.STUB_WORKERD_IGNORE_SIGTERM === "1";

const server = createServer((req, res) => {
  if (req.url === "/status") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "OK", stub: true, port, persistDir, pid: process.pid }));
    return;
  }
  res.writeHead(404);
  res.end("not found");
});

const shutdown = () => {
  if (ignoreSignals) return;
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

const startListening = () => {
  server.listen(port, "127.0.0.1", () => {
    console.log("stub-workerd listening on 127.0.0.1:" + port);
  });
};

if (delayMs > 0) {
  setTimeout(startListening, delayMs);
} else {
  startListening();
}
`;

const STUB_PLAYWRIGHT_CLI = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";

const marker = process.env.STUB_PW_MARKER;
if (marker) {
  writeFileSync(marker, JSON.stringify({
    argv: process.argv.slice(2),
    PLAYWRIGHT_BASE_URL: process.env.PLAYWRIGHT_BASE_URL,
    PLAYWRIGHT_WEB_SERVER: process.env.PLAYWRIGHT_WEB_SERVER,
    PLAYWRIGHT_RESULTS_DIR: process.env.PLAYWRIGHT_RESULTS_DIR,
    pid: process.pid,
  }, null, 2));
}
const sleepMs = Number(process.env.STUB_PW_SLEEP_MS || "0");
const exitCode = Number(process.env.STUB_PW_EXIT_CODE || "0");
if (sleepMs > 0) {
  const timer = setTimeout(() => process.exit(exitCode), sleepMs);
  process.on("SIGINT", () => { clearTimeout(timer); process.exit(130); });
  process.on("SIGTERM", () => { clearTimeout(timer); process.exit(143); });
} else {
  process.exit(exitCode);
}
`;

/** @param {number} port */
export function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", () => resolve(false));
    srv.listen({ port, host: "127.0.0.1", exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

/**
 * Pick a free port, preferring the lane's assigned ports (8890, 8897) and
 * never returning a forbidden port.
 * @param {number[]} [preferred]
 * @returns {Promise<number>}
 */
export async function pickTestPort(preferred = [8890, 8897]) {
  for (const candidate of preferred) {
    if (!FORBIDDEN_PORTS.has(candidate) && (await isPortFree(candidate))) {
      return candidate;
    }
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await new Promise((resolve, reject) => {
      const srv = createServer();
      srv.once("error", reject);
      srv.listen({ port: 0, host: "127.0.0.1" }, () => {
        const addr = srv.address();
        const chosen = typeof addr === "object" && addr ? addr.port : 0;
        srv.close(() => resolve(chosen));
      });
    });
    if (port > 0 && !FORBIDDEN_PORTS.has(port)) return port;
  }
  throw new Error("Could not allocate a free test port");
}

/** @param {number} pid */
export function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (/** @type {any} */ err) {
    return err?.code === "EPERM";
  }
  try {
    const stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return stat !== "" && !stat.startsWith("Z");
  } catch {
    return false;
  }
}

/** @param {number} ms */
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Create an isolated temporary repository with copies of scripts/dev/*.mjs and
 * stub wrangler + playwright packages for spawn-level CLI testing.
 */
export function createTempDevRepo() {
  const root = mkdtempSync(path.join(tmpdir(), "bcw-dev-cli-"));
  mkdirSync(path.join(root, "scripts", "dev"), { recursive: true });
  for (const file of DEV_SCRIPTS) {
    copyFileSync(path.join(REAL_REPO_ROOT, "scripts", "dev", file), path.join(root, "scripts", "dev", file));
  }
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "stub-repo", type: "module" }, null, 2));

  const wranglerRoot = path.join(root, "node_modules", "wrangler");
  mkdirSync(path.join(wranglerRoot, "bin"), { recursive: true });
  mkdirSync(path.join(wranglerRoot, "wrangler-dist"), { recursive: true });
  writeFileSync(path.join(wranglerRoot, "package.json"), JSON.stringify({ name: "wrangler", version: "0.0.0-stub", type: "module" }));
  writeFileSync(path.join(wranglerRoot, "bin", "wrangler.js"), STUB_WRANGLER_BIN);
  writeFileSync(path.join(wranglerRoot, "wrangler-dist", "cli.js"), STUB_WRANGLER_CLI);
  writeFileSync(path.join(wranglerRoot, "wrangler-dist", "stub-workerd.js"), STUB_WORKERD);

  const pwRoot = path.join(root, "node_modules", "@playwright", "test");
  mkdirSync(pwRoot, { recursive: true });
  writeFileSync(
    path.join(pwRoot, "package.json"),
    JSON.stringify({ name: "@playwright/test", version: "0.0.0-stub", type: "module", exports: { "./cli": "./cli.js" } })
  );
  writeFileSync(path.join(pwRoot, "cli.js"), STUB_PLAYWRIGHT_CLI);

  /** @type {Set<number>} */
  const trackedPids = new Set();
  /** @type {Set<string>} */
  const trackedDirs = new Set([root]);
  const stubPidsFile = path.join(root, ".stub-pids.log");

  /**
   * Run a script in the temp repo and collect exit code, stdout and stderr.
   * @param {string} scriptRelPath
   * @param {string[]} args
   * @param {Record<string, string | undefined>} [extraEnv]
   * @returns {Promise<{ code: number | null, signal: string | null, stdout: string, stderr: string }>}
   */
  function runScript(scriptRelPath, args = [], extraEnv = {}) {
    return new Promise((resolve, reject) => {
      const env = { ...process.env, STUB_PIDS_FILE: stubPidsFile };
      delete env.DEV_ENV;
      delete env.PORT;
      delete env.DEV_PORTS;
      delete env.DEV_PERSIST;
      delete env.PLAYWRIGHT_BASE_URL;
      delete env.PLAYWRIGHT_PORT;
      delete env.PLAYWRIGHT_ALLOW_REMOTE;
      delete env.PLAYWRIGHT_WEB_SERVER;
      delete env.PLAYWRIGHT_RESULTS_DIR;
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
      const child = spawn(process.execPath, [path.join(root, scriptRelPath), ...args], {
        cwd: root,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (child.pid) trackedPids.add(child.pid);
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        if (child.pid) trackedPids.delete(child.pid);
        resolve({ code, signal, stdout, stderr });
      });
    });
  }

  /**
   * Spawn a script without waiting for it to exit (for signal tests).
   * @param {string} scriptRelPath
   * @param {string[]} args
   * @param {Record<string, string | undefined>} [extraEnv]
   */
  function spawnScript(scriptRelPath, args = [], extraEnv = {}) {
    const env = { ...process.env, STUB_PIDS_FILE: stubPidsFile };
    delete env.DEV_ENV;
    delete env.PORT;
    delete env.DEV_PORTS;
    delete env.DEV_PERSIST;
    delete env.PLAYWRIGHT_BASE_URL;
    delete env.PLAYWRIGHT_PORT;
    delete env.PLAYWRIGHT_ALLOW_REMOTE;
    delete env.PLAYWRIGHT_WEB_SERVER;
    delete env.PLAYWRIGHT_RESULTS_DIR;
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const child = spawn(process.execPath, [path.join(root, scriptRelPath), ...args], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (child.pid) trackedPids.add(child.pid);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const done = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        if (child.pid) trackedPids.delete(child.pid);
        resolve({ code, signal, stdout, stderr });
      });
    });
    return {
      child,
      pid: child.pid,
      sendSignal: (/** @type {NodeJS.Signals} */ sig) => child.kill(sig),
      done,
      getOutput: () => ({ stdout, stderr }),
    };
  }

  /**
   * Spawn a harmless decoy process owned by this test with custom argv.
   * @param {string} scriptPath
   * @param {string[]} args
   * @returns {Promise<{ pid: number, kill: () => void }>}
   */
  async function spawnDecoy(scriptPath, args = []) {
    mkdirSync(path.dirname(scriptPath), { recursive: true });
    writeFileSync(
      scriptPath,
      `setInterval(() => {}, 60_000);\nprocess.on("SIGTERM", () => process.exit(0));\n`
    );
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: root,
      stdio: "ignore",
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    const pid = /** @type {number} */ (child.pid);
    trackedPids.add(pid);
    return {
      pid,
      kill: () => {
        try { process.kill(pid, "SIGKILL"); } catch {}
        trackedPids.delete(pid);
      },
    };
  }

  /** @param {string} envName */
  function readEnvState(envName) {
    const file = path.join(root, ".wrangler", "dev", envName, "state.json");
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  }

  /** @param {number} pid */
  function trackPid(pid) {
    if (Number.isInteger(pid) && pid > 0) trackedPids.add(pid);
  }

  /** @param {string} dir */
  function trackDir(dir) {
    if (dir) trackedDirs.add(dir);
  }

  function cleanup() {
    try {
      const recorded = readFileSync(stubPidsFile, "utf8")
        .split("\n")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      for (const pid of recorded) trackedPids.add(pid);
    } catch {}
    for (const pid of trackedPids) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
    trackedPids.clear();
    for (const dir of trackedDirs) {
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }

  return {
    root,
    runWorker: (/** @type {string[]} */ args, /** @type {Record<string, string | undefined>} */ env = {}) =>
      runScript("scripts/dev/worker.mjs", args, env),
    runE2eLocal: (/** @type {string[]} */ args, /** @type {Record<string, string | undefined>} */ env = {}) =>
      runScript("scripts/dev/e2e-local.mjs", args, env),
    spawnE2eLocal: (/** @type {string[]} */ args, /** @type {Record<string, string | undefined>} */ env = {}) =>
      spawnScript("scripts/dev/e2e-local.mjs", args, env),
    spawnDecoy,
    readEnvState,
    trackPid,
    trackDir,
    cleanup,
  };
}
