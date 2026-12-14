// Pure logic for the local dev-environment tooling (npm run dev / dev:status /
// dev:stop / dev:reset / dev:logs, npm run test:e2e:local).
//
// No Node built-in is imported here: every function is a plain computation, so
// tests/dev/ can exercise all of it without processes, ports or disk. The
// process/IO side lives in worker.mjs; re-exported from there for convenience.

/** A configuration the dev tooling refuses to guess past. The message is user-facing. */
export class DevEnvError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = "DevEnvError";
  }
}

/** Port pool `npm run dev` auto-selects from when PORT is unset. */
export const DEFAULT_PORT_RANGE = Object.freeze({ start: 8890, end: 8898 });
/** DEV_ENV name used when the variable is unset. */
export const DEFAULT_ENV_NAME = "default";
/** Loopback address only: the dev Worker is never bound to a public interface. */
export const DEV_HOST = "127.0.0.1";
/** Schema version of the per-environment state file. */
export const STATE_VERSION = 1;
/** DEV_PERSIST spelling for throwaway storage (a temp dir, deleted on stop). */
export const PERSIST_EPHEMERAL = "ephemeral";
/** DEV_PERSIST spelling (and the default) for storage kept across restarts. */
export const PERSIST_PERSISTENT = "persistent";

/**
 * The arguments `npm run dev` and the Playwright web server give `wrangler dev`.
 *
 * `--host` is what `wrangler dev` puts into `request.url`. Without it the host is
 * inferred from the first configured route, which is the production route, so
 * every local page handed out links that named production (issue #157). With it
 * the Worker sees the loopback address it listens on, and each environment its
 * own port. The Worker always listens on `DEV_HOST`; `hostname` is only the name
 * it is reached by (the Playwright suite may be pointed at `localhost`).
 *
 * @param {{ port: number, persistDir: string, hostname?: string }} options
 * @returns {string[]} The arguments after `wrangler dev`.
 */
export function wranglerDevArgs({ port, persistDir, hostname = DEV_HOST }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DevEnvError(`wranglerDevArgs: "${port}" is not a valid port.`);
  }
  if (typeof persistDir !== "string" || persistDir.trim() === "") {
    throw new DevEnvError("wranglerDevArgs: the storage path is empty.");
  }
  // A name to put before the port, and nothing else: no URL, port, brackets, or a
  // leading dash that would read as the next option.
  if (typeof hostname !== "string" || !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(hostname)) {
    throw new DevEnvError(`wranglerDevArgs: "${hostname}" is not a host name.`);
  }
  return [
    "--ip",
    DEV_HOST,
    "--port",
    String(port),
    "--host",
    `${hostname}:${port}`,
    "--persist-to",
    persistDir,
    "--show-interactive-dev-session",
    "false",
  ];
}

/**
 * Parse a user-supplied port.
 * @param {unknown} value
 * @returns {number | null} The port, or null when malformed or outside 1-65535.
 */
export function parsePort(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  if (!/^\d{1,5}$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * Port policy: which ports this checkout's dev Worker may use.
 *
 * DEV_PORTS is a comma/space separated list of ports and `lo-hi` ranges. When set
 * it BOTH narrows the auto-selection pool AND turns the pool into an allowlist an
 * explicit PORT must be a member of (how a shared host expresses "this checkout
 * was assigned these ports"). Unset: the default 8890-8898 pool for
 * auto-selection, PORT unrestricted.
 *
 * @param {unknown} devPorts Raw DEV_PORTS value.
 * @returns {{ pool: number[], restrictExplicit: boolean }}
 */
export function resolvePortPolicy(devPorts) {
  if (devPorts === undefined || devPorts === null || String(devPorts).trim() === "") {
    return { pool: rangeToPorts(DEFAULT_PORT_RANGE.start, DEFAULT_PORT_RANGE.end), restrictExplicit: false };
  }
  /** @type {number[]} */
  const pool = [];
  for (const token of String(devPorts).split(/[\s,]+/).filter(Boolean)) {
    const range = /^(\d{1,5})-(\d{1,5})$/.exec(token);
    if (range) {
      const lo = parsePort(range[1]);
      const hi = parsePort(range[2]);
      if (lo === null || hi === null || lo > hi) {
        throw new DevEnvError(`DEV_PORTS: "${token}" is not a "lo-hi" port range.`);
      }
      pool.push(...rangeToPorts(lo, hi));
      continue;
    }
    const single = parsePort(token);
    if (single === null) {
      throw new DevEnvError(`DEV_PORTS: "${token}" is not a port (1-65535) or "lo-hi" range.`);
    }
    pool.push(single);
  }
  if (pool.length === 0) throw new DevEnvError("DEV_PORTS is set but lists no ports.");
  return { pool: [...new Set(pool)].sort((a, b) => a - b), restrictExplicit: true };
}

/**
 * Choose the port for a dev environment.
 *
 * - `port` set (PORT): must be a valid port, a member of the pool when DEV_PORTS
 *   narrows it, and FREE. An explicit port never falls back to another one.
 * - otherwise: the first free port of the pool, ascending.
 *
 * @param {{ port?: unknown, policy: { pool: number[], restrictExplicit: boolean }, isFree: (port: number) => boolean }} options
 * @returns {{ port: number, source: "PORT" | "auto" }}
 */
export function selectPort({ port, policy, isFree }) {
  if (port !== undefined && port !== null && String(port).trim() !== "") {
    const wanted = parsePort(port);
    if (wanted === null) {
      throw new DevEnvError(`PORT="${port}" is not a valid port (expected an integer 1-65535).`);
    }
    if (policy.restrictExplicit && !policy.pool.includes(wanted)) {
      throw new DevEnvError(
        `PORT=${wanted} is not in DEV_PORTS (${formatPool(policy.pool)}). This checkout may only use the listed ports.`
      );
    }
    if (!isFree(wanted)) {
      throw new DevEnvError(
        `PORT=${wanted} is already in use. With PORT set the dev tool never falls back to another port: free it, pick another PORT, or unset PORT to auto-select from ${formatPool(policy.pool)}.`
      );
    }
    return { port: wanted, source: "PORT" };
  }
  for (const candidate of policy.pool) {
    if (isFree(candidate)) return { port: candidate, source: "auto" };
  }
  throw new DevEnvError(
    `No free port in ${formatPool(policy.pool)}. Stop a dev environment (npm run dev:status, npm run dev:stop) or widen DEV_PORTS.`
  );
}

/** @param {number} lo @param {number} hi @returns {number[]} */
function rangeToPorts(lo, hi) {
  /** @type {number[]} */
  const ports = [];
  for (let port = lo; port <= hi; port++) ports.push(port);
  return ports;
}

/**
 * Compress a sorted port list for messages: 8890..8898 -> "8890-8898".
 * @param {number[]} ports
 * @returns {string}
 */
export function formatPool(ports) {
  /** @type {string[]} */
  const parts = [];
  let index = 0;
  while (index < ports.length) {
    let end = index;
    while (end + 1 < ports.length && ports[end + 1] === ports[end] + 1) end++;
    parts.push(end === index ? String(ports[index]) : `${ports[index]}-${ports[end]}`);
    index = end + 1;
  }
  return parts.join(", ");
}

/**
 * DEV_ENV -> environment name. Restricts the name to characters that cannot
 * escape `.wrangler/dev/<env>/` (no separators, no leading dot), so an
 * environment can never make the tool write outside its own directory.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeEnvName(value) {
  if (value === undefined || value === null || String(value).trim() === "") return DEFAULT_ENV_NAME;
  const name = String(value).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(name)) {
    throw new DevEnvError(
      `DEV_ENV="${name}" is not a valid environment name (letters, digits, "-" and "_", max 40 characters).`
    );
  }
  return name;
}

/**
 * DEV_PERSIST -> storage mode. Unset or "persistent" keeps data across restarts;
 * "ephemeral" uses a temp dir that is deleted on stop.
 * @param {unknown} value
 * @returns {"persistent" | "ephemeral"}
 */
export function resolvePersistMode(value) {
  if (value === undefined || value === null || String(value).trim() === "") return PERSIST_PERSISTENT;
  const mode = String(value).trim().toLowerCase();
  if (mode === PERSIST_PERSISTENT || mode === PERSIST_EPHEMERAL) return mode;
  throw new DevEnvError(`DEV_PERSIST="${value}" is not understood (use "persistent" or "ephemeral").`);
}

/**
 * Layout of one dev environment. Everything lives under
 * `<repoRoot>/.wrangler/dev/<env>/` (gitignored): the state file, the wrangler
 * log and — for persistent environments — the Worker storage.
 * @param {string} repoRoot
 * @param {string} envName
 * @returns {{ envDir: string, stateFile: string, logFile: string, persistDir: string }}
 */
export function envPaths(repoRoot, envName) {
  const envDir = `${String(repoRoot).replace(/[/\\]+$/, "")}/.wrangler/dev/${envName}`;
  return {
    envDir,
    stateFile: `${envDir}/state.json`,
    logFile: `${envDir}/wrangler.log`,
    persistDir: `${envDir}/persist`,
  };
}

/**
 * The recorded state of a running (or crashed) dev environment.
 *
 * @typedef {object} DevState
 * @property {number} version
 * @property {string} env
 * @property {number} pid PID of the wrangler process this tool spawned.
 * @property {number[]} [managed_pids] Recorded PIDs in the wrangler tree verified by isManagedRoot.
 * @property {number} port
 * @property {string} persist_dir Absolute path of the Worker storage.
 * @property {boolean} ephemeral True when persist_dir is deleted on stop.
 * @property {string} started_at ISO timestamp.
 * @property {string} git_head `git rev-parse HEAD` at start time.
 * @property {string} node_version
 * @property {string} log_path Absolute path of the wrangler log.
 */

/**
 * Validate a parsed state.json document.
 * @param {unknown} raw
 * @returns {DevState | null} The state, or null when the document is not one.
 */
export function parseState(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  /** @type {Record<string, unknown>} */
  const doc = raw;
  const nonEmptyString = (/** @type {unknown} */ value) => typeof value === "string" && value.length > 0;
  if (doc.version !== STATE_VERSION) return null;
  if (
    !nonEmptyString(doc.env) ||
    !nonEmptyString(doc.started_at) ||
    !nonEmptyString(doc.git_head) ||
    !nonEmptyString(doc.node_version) ||
    !nonEmptyString(doc.log_path) ||
    !nonEmptyString(doc.persist_dir)
  ) {
    return null;
  }
  if (!Number.isInteger(doc.pid) || (/** @type {number} */ (doc.pid)) <= 0) return null;
  const port = doc.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (typeof doc.ephemeral !== "boolean") return null;
  /** @type {number[] | undefined} */
  let managedPids;
  if (doc.managed_pids !== undefined) {
    if (
      !Array.isArray(doc.managed_pids) ||
      !doc.managed_pids.every((p) => typeof p === "number" && Number.isInteger(p) && p > 0)
    ) {
      return null;
    }
    managedPids = [...new Set(doc.managed_pids)];
  }
  /** @type {DevState} */
  const state = {
    version: STATE_VERSION,
    env: /** @type {string} */ (doc.env),
    pid: /** @type {number} */ (doc.pid),
    port,
    persist_dir: /** @type {string} */ (doc.persist_dir),
    ephemeral: doc.ephemeral,
    started_at: /** @type {string} */ (doc.started_at),
    git_head: /** @type {string} */ (doc.git_head),
    node_version: /** @type {string} */ (doc.node_version),
    log_path: /** @type {string} */ (doc.log_path),
  };
  if (managedPids !== undefined) state.managed_pids = managedPids;
  return state;
}

/**
 * Kill-safety allowlist. A state file's pid may only be signalled when its
 * command line is the wrangler process this tool started FOR THAT ENVIRONMENT.
 * "wrangler" appearing somewhere is not enough — the storage path itself contains
 * ".wrangler", and another checkout's `wrangler dev` can recycle a stale pid — so
 * the command line must contain a wrangler launcher token AND this environment's
 * own `--port` and `--persist-to` values.
 * @param {unknown} cmdline `ps -o args=` output for the pid.
 * @param {DevState} state
 * @returns {boolean}
 */
export function isManagedRoot(cmdline, state) {
  if (typeof cmdline !== "string" || cmdline.length === 0) return false;
  const launcher = cmdline.split(/\s+/).some((token) => /(?:^|\/)wrangler(?:\.js|-dist\/cli\.js)?$/.test(token));
  const portPattern = new RegExp("--port\\s+" + state.port + "(\\s|$)");
  return launcher && portPattern.test(cmdline) && cmdline.includes(state.persist_dir);
}

/**
 * Parse `ps -A -o pid=,ppid=` output into a parent -> children map.
 * @param {string} text
 * @returns {Map<number, number[]>}
 */
export function parsePsTree(text) {
  /** @type {Map<number, number[]>} */
  const children = new Map();
  for (const line of String(text).split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const ppid = Number(match[2]);
    const pid = Number(match[1]);
    if (!children.has(ppid)) children.set(ppid, []);
    (children.get(ppid) || []).push(pid);
  }
  return children;
}

/**
 * The whole process tree of `rootPid`: the root followed by all of its
 * descendants (breadth first, cycle safe).
 * @param {number} rootPid
 * @param {Map<number, number[]>} childrenByParent
 * @returns {number[]}
 */
export function descendantsOf(rootPid, childrenByParent) {
  /** @type {number[]} */
  const tree = [rootPid];
  const seen = new Set(tree);
  for (let index = 0; index < tree.length; index++) {
    for (const child of childrenByParent.get(tree[index]) || []) {
      if (seen.has(child)) continue;
      seen.add(child);
      tree.push(child);
    }
  }
  return tree;
}

/**
 * Human-readable uptime.
 * @param {number} ms
 * @returns {string} e.g. "2h 03m 04s"
 */
export function formatUptime(ms) {
  let total = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(total / 86400);
  total -= days * 86400;
  const hours = Math.floor(total / 3600);
  total -= hours * 3600;
  const minutes = Math.floor(total / 60);
  const seconds = total - minutes * 60;
  const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
  if (days > 0) return `${days}d ${pad(hours)}h ${pad(minutes)}m ${pad(seconds)}s`;
  if (hours > 0) return `${hours}h ${pad(minutes)}m ${pad(seconds)}s`;
  if (minutes > 0) return `${minutes}m ${pad(seconds)}s`;
  return `${seconds}s`;
}

/**
 * Last `count` lines of a text (a trailing newline does not count as a line).
 * @param {string} text
 * @param {number} count
 * @returns {string[]}
 */
export function tailLines(text, count) {
  const lines = String(text).split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const n = Math.max(0, Math.floor(count));
  return n === 0 ? [] : lines.slice(-n);
}
