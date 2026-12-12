import { execFileSync, spawn } from "node:child_process";
import path from "node:path";

// Shared by the coverage tests: every child process they spawn runs with a
// real network call made impossible (preload guard + closed-loopback proxy
// variables, plus a network namespace where the host allows one).
export const NETWORK_GUARD = path.join(import.meta.dirname, "network-guard.cjs");
export const CLOSED_LOOPBACK_PROXY = "http://127.0.0.1:1";

export const HAS_UNSHARE_NET = (() => {
  try {
    execFileSync("unshare", ["-rn", "true"], { stdio: "ignore", timeout: 2_000 });
    return true;
  } catch {
    return false;
  }
})();

function guardedCommand(args, options) {
  const guard = options.guard !== false;
  /** @type {Record<string, string | undefined>} */
  const env = {
    ...process.env,
    ...options.env,
    http_proxy: CLOSED_LOOPBACK_PROXY,
    https_proxy: CLOSED_LOOPBACK_PROXY,
    all_proxy: CLOSED_LOOPBACK_PROXY,
    HTTP_PROXY: CLOSED_LOOPBACK_PROXY,
    HTTPS_PROXY: CLOSED_LOOPBACK_PROXY,
    ALL_PROXY: CLOSED_LOOPBACK_PROXY,
    no_proxy: "",
    NO_PROXY: "",
    NODE_OPTIONS: guard ? `--require=${NETWORK_GUARD}` : "",
    // The ratchet refuses --update-baseline under a test run (VITEST set). The
    // tests that exercise it do so on purpose, on a baseline of their own, and
    // spawn the CLI the way a developer's shell would: without VITEST, unless
    // the caller sets it on purpose (the test of that refusal does).
    VITEST: options.env && "VITEST" in options.env ? options.env.VITEST : undefined,
  };
  const useNamespace = guard && HAS_UNSHARE_NET;
  return {
    cmd: useNamespace ? "unshare" : "node",
    args: useNamespace ? ["-rn", "node", ...args] : args,
    env,
  };
}

/**
 * Run `node <args...>` and collect its exit code and output.
 * @param {string[]} args
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, guard?: boolean, timeout?: number }} [options]
 *   `guard: false` is for the control run of the guard's self-test only.
 * @returns {{ exitCode: number, stdout: string, stderr: string }}
 */
export function runGuardedNode(args, options = {}) {
  const { cmd, args: fullArgs, env } = guardedCommand(args, options);
  try {
    const stdout = execFileSync(cmd, fullArgs, {
      cwd: options.cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env,
      timeout: options.timeout ?? 60_000,
    });
    return { exitCode: 0, stdout, stderr: "" };
  } catch (err) {
    const e = /** @type {{ status?: number | null, stdout?: string, stderr?: string }} */ (err);
    return {
      exitCode: typeof e.status === "number" ? e.status : 1,
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : "",
    };
  }
}

/**
 * Same guard, asynchronous: for a child that needs this process to answer it
 * (a synchronous wait would block the event loop and deadlock the pair).
 * @param {string[]} args
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, guard?: boolean, timeout?: number }} [options]
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
 */
export function runGuardedNodeAsync(args, options = {}) {
  const { cmd, args: fullArgs, env } = guardedCommand(args, options);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, fullArgs, { cwd: options.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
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
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout ?? 60_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: typeof code === "number" ? code : 1, stdout, stderr });
    });
  });
}
