// Shared by tests/vpcsc: run a command with a real network call made impossible.
//
// Three layers, the pattern of tests/coverage/guardedSpawn.mjs and
// tests/ci/workflows.test.ts: a network namespace where the host allows one
// (`unshare -rn`), proxy variables that point at a closed loopback port, and
// a PATH that holds only the stubs of the test and the system's basic tools.
// The scripts under test reach the network through one command only, `pip`,
// and every test replaces it with a stub before the script runs.

import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";

export const CLOSED_LOOPBACK_PROXY = "http://127.0.0.1:1";

export const HAS_UNSHARE_NET = (() => {
  try {
    execFileSync("unshare", ["-rn", "true"], { stdio: "ignore", timeout: 2_000 });
    return true;
  } catch {
    return false;
  }
})();

export const PYTHON = process.env.PYTHON || "python3";

export const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

const SYSTEM_PATH_DIRS = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];

/**
 * @typedef {{ cwd: string, pathDirs?: string[], env?: Record<string, string | undefined>,
 *             guard?: boolean, namespace?: boolean, timeout?: number }} GuardedOptions
 * @typedef {{ exitCode: number | null, stdout: string, stderr: string }} GuardedRun
 */

function guardedEnvironment(options) {
  const guard = options.guard !== false;
  const env = {};
  for (const [key, value] of Object.entries({ ...process.env, ...options.env })) {
    if (value !== undefined) env[key] = value;
  }
  // The caller's proxy and package-index settings must not point anywhere.
  for (const key of Object.keys(env)) {
    if (/^(https?_proxy|all_proxy|no_proxy)$/i.test(key) || /^PIP_/i.test(key)) delete env[key];
  }
  env.PATH = [...(options.pathDirs ?? []), ...SYSTEM_PATH_DIRS].join(path.delimiter);
  // No bytecode caches in the checkout: the probes import the rig's own scripts.
  env.PYTHONDONTWRITEBYTECODE = "1";
  if (guard) {
    for (const key of ["http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
      env[key] = CLOSED_LOOPBACK_PROXY;
    }
    env.no_proxy = "";
    env.NO_PROXY = "";
    env.PIP_INDEX_URL = `${CLOSED_LOOPBACK_PROXY}/simple`;
    env.PIP_EXTRA_INDEX_URL = `${CLOSED_LOOPBACK_PROXY}/simple`;
    env.PIP_CONFIG_FILE = os.devNull;
  }
  return { useNamespace: guard && options.namespace !== false && HAS_UNSHARE_NET, env };
}

/**
 * Run a command under the guard and collect its exit code and output.
 * Always asynchronous: a synchronous wait would block this process's event
 * loop, which deadlocks a child that needs it to answer.
 * @param {string[]} command
 * @param {GuardedOptions} options
 * @returns {Promise<GuardedRun>}
 */
export function runGuarded(command, options) {
  const { useNamespace, env } = guardedEnvironment(options);
  const cmd = useNamespace ? "unshare" : command[0];
  const args = useNamespace ? ["-rn", ...command] : command.slice(1);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: options.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout ?? 30_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`${cmd} could not be started: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: typeof code === "number" ? code : null, stdout, stderr });
    });
  });
}

/** Run `bash <script> <args...>` under the guard. @param {GuardedOptions} options */
export function runGuardedScript(script, args, options) {
  return runGuarded(["bash", script, ...args], options);
}

/** Run `python3 <pythonArgs...>` under the guard. @param {GuardedOptions} options */
export function runGuardedPython(pythonArgs, options) {
  return runGuarded([PYTHON, ...pythonArgs], options);
}

async function startLoopbackServer(onConnection) {
  const server = createServer(onConnection);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("loopback listener has no TCP address");
  }
  return {
    port: address.port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

/**
 * A loopback TCP listener that answers each request with `payload` in an HTTP 200 response.
 * @param {string} payload
 * @returns {Promise<{ port: number, close: () => Promise<void> }>}
 */
export function listenOnLoopback(payload) {
  const response =
    `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n` +
    `Content-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`;
  return startLoopbackServer((socket) => {
    socket.once("data", () => {
      socket.end(response);
    });
  });
}

/**
 * A loopback TCP listener that writes `payload` and closes on connection.
 * @param {string} payload
 * @returns {Promise<{ port: number, close: () => Promise<void> }>}
 */
export function listenOnTcpLoopback(payload) {
  return startLoopbackServer((socket) => {
    socket.end(payload);
  });
}
