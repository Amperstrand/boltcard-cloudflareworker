// Where the Playwright suite is allowed to run — and whether Playwright may manage a
// local Worker. Pure logic (no Node built-ins), used by playwright.config.ts and
// scripts/dev/e2e-local.mjs, unit-tested in tests/dev/playwrightTarget.test.ts.
// The Worker's own command line comes from wranglerDevArgs (lib.mjs), the one
// `npm run dev` uses, so the two cannot drift.
//
// FAIL CLOSED. The suite performs financial operations (top-ups, charges, refunds)
// against whatever Worker it is pointed at, so an unset, malformed or non-loopback
// target is refused BEFORE a single test runs. There is no default target any more.

import { wranglerDevArgs } from "./lib.mjs";

/** A target the Playwright suite refuses to run against. The message is user-facing. */
export class PlaywrightTargetError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = "PlaywrightTargetError";
  }
}

/** How to run the local Worker. */
export const LOCAL_WORKER_HINT = `Target a LOCAL Worker:

  npm run dev                                     # prints WORKER_URL=http://127.0.0.1:<port>
  PLAYWRIGHT_BASE_URL=http://127.0.0.1:<port> npx playwright test

or let one command start an isolated, throwaway Worker and run the whole suite against it:

  npm run test:e2e:local`;

const REFUSAL_PREAMBLE = `refusing to run the Playwright suite:`;

/**
 * Is this host name loopback? Only literal loopback addresses (127.0.0.0/8,
 * [::1]) and the exact name "localhost" count — subdomains such as
 * *.localhost are name-based and resolver-dependent, so they are treated as
 * remote and require PLAYWRIGHT_ALLOW_REMOTE=1. The WHATWG URL parser has
 * already normalised alternative IPv4 spellings (127.1, 2130706433 ->
 * 127.0.0.1) by the time the host name is inspected.
 * @param {string} hostname
 * @returns {boolean}
 */
export function isLoopbackHostname(hostname) {
  const host = String(hostname).toLowerCase();
  if (host === "localhost") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true; // 127.0.0.0/8
  return host === "[::1]";
}

/**
 * PLAYWRIGHT_ALLOW_REMOTE is an interlock, so it is an exact opt-in: only "1" counts
 * (deliberately stricter than the repo's feature-flag spellings in utils/envFlags.ts).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isRemoteAllowed(value) {
  return typeof value === "string" && value.trim() === "1";
}

/**
 * PLAYWRIGHT_WEB_SERVER: "auto" (default) lets Playwright start or reuse a local
 * Worker for a loopback target; "none" means the server is managed elsewhere
 * (`npm run dev`, or scripts/dev/e2e-local.mjs) and Playwright must never start one.
 * @param {unknown} value
 * @returns {"auto" | "none"}
 */
export function parseWebServerMode(value) {
  if (value === undefined || value === null || String(value).trim() === "") return "auto";
  const mode = String(value).trim().toLowerCase();
  if (mode === "auto" || mode === "1" || mode === "true" || mode === "on") return "auto";
  if (mode === "none" || mode === "external" || mode === "off" || mode === "0" || mode === "false") return "none";
  throw new PlaywrightTargetError(
    `${REFUSAL_PREAMBLE} PLAYWRIGHT_WEB_SERVER="${value}" is not understood (use "auto" or "none").`
  );
}

/**
 * Decide where the suite runs.
 *
 * - PLAYWRIGHT_BASE_URL unset or empty: refused (it used to default to PRODUCTION).
 * - Malformed, non-http(s), or carrying credentials, a path, a query or a fragment: refused.
 * - Non-loopback host without PLAYWRIGHT_ALLOW_REMOTE=1: refused.
 * - Loopback: allowed. The port is taken from the URL, or from PLAYWRIGHT_PORT when the
 *   URL has none; the two may not disagree.
 *
 * The suite runs single-worker for loopback targets (workerd deadlocks under parallel
 * DO load against one local dev server — issue #64).
 *
 * @param {{ PLAYWRIGHT_BASE_URL?: unknown, PLAYWRIGHT_ALLOW_REMOTE?: unknown, PLAYWRIGHT_PORT?: unknown, PLAYWRIGHT_WEB_SERVER?: unknown }} env
 * @returns {{ baseURL: string, isLoopback: boolean, port: number | null, hostname: string, webServer: { port: number, hostname: string, reuseExistingServer: true } | null }}
 */
export function resolvePlaywrightTarget(env) {
  const raw = env.PLAYWRIGHT_BASE_URL;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    throw new PlaywrightTargetError(
      `${REFUSAL_PREAMBLE} PLAYWRIGHT_BASE_URL is not set.

This suite performs FINANCIAL OPERATIONS (top-ups, charges, refunds, voids) against
whatever Worker PLAYWRIGHT_BASE_URL points at, so it no longer falls back to the
production deployment: nothing runs until a target is named explicitly.

${LOCAL_WORKER_HINT}

A non-loopback host additionally requires PLAYWRIGHT_ALLOW_REMOTE=1.`
    );
  }
  const text = String(raw).trim();
  const malformed = (/** @type {string} */ detail) =>
    new PlaywrightTargetError(
      `${REFUSAL_PREAMBLE} PLAYWRIGHT_BASE_URL is malformed. ${detail}\n  got: "${text}"\n\n${LOCAL_WORKER_HINT}`
    );

  /** @type {URL} */
  let url;
  try {
    url = new URL(text);
  } catch {
    throw malformed("Expected an origin such as http://127.0.0.1:8890 (scheme + host + port).");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw malformed("Only http:// and https:// targets are supported.");
  }
  if (url.username !== "" || url.password !== "") throw malformed("Credentials must not be part of the URL.");
  if (url.search !== "" || url.hash !== "") throw malformed("A query string or fragment cannot be part of the base URL.");
  if (url.pathname !== "/") throw malformed("It must be an origin only (no path).");

  const isLoopback = isLoopbackHostname(url.hostname);
  if (!isLoopback && !isRemoteAllowed(env.PLAYWRIGHT_ALLOW_REMOTE)) {
    throw new PlaywrightTargetError(
      `${REFUSAL_PREAMBLE} PLAYWRIGHT_BASE_URL points at the non-loopback host "${url.hostname}" and the suite
performs FINANCIAL OPERATIONS (top-ups, charges, refunds, voids) against it.

${LOCAL_WORKER_HINT}

To run against a deployed Worker on purpose, set BOTH:
  PLAYWRIGHT_BASE_URL=${url.origin} PLAYWRIGHT_ALLOW_REMOTE=1 npx playwright test`
    );
  }

  // The WHATWG URL parser strips default ports (:80 for http, :443 for https)
  // from url.port, so inspect the authority text as well to detect an explicit
  // default port and prevent PLAYWRIGHT_PORT from silently retargeting it.
  const authority = text.slice(text.indexOf("://") + 3).replace(/\/+$/, "");
  const explicitPortMatch = /:(\d+)$/.exec(authority);
  const urlPort = url.port !== "" ? Number(url.port) : explicitPortMatch ? Number(explicitPortMatch[1]) : null;
  const hasEnvPort = env.PLAYWRIGHT_PORT !== undefined && env.PLAYWRIGHT_PORT !== null && String(env.PLAYWRIGHT_PORT).trim() !== "";
  const envPort = /^\d{1,5}$/.test(hasEnvPort ? String(env.PLAYWRIGHT_PORT).trim() : "") ? Number(String(env.PLAYWRIGHT_PORT).trim()) : null;
  if (hasEnvPort && (envPort === null || envPort < 1 || envPort > 65535)) {
    throw new PlaywrightTargetError(`${REFUSAL_PREAMBLE} PLAYWRIGHT_PORT="${env.PLAYWRIGHT_PORT}" is not a valid port (1-65535).`);
  }
  if (urlPort !== null && envPort !== null && urlPort !== envPort) {
    throw new PlaywrightTargetError(
      `${REFUSAL_PREAMBLE} PLAYWRIGHT_PORT=${envPort} disagrees with the port in PLAYWRIGHT_BASE_URL (${urlPort}). Set only one of them.`
    );
  }
  const port = urlPort ?? envPort;

  // A port-less URL plus PLAYWRIGHT_PORT means "this origin, on that port".
  const baseURL = urlPort === null && port !== null ? `${url.protocol}//${url.host}:${port}` : url.origin;
  const mode = parseWebServerMode(env.PLAYWRIGHT_WEB_SERVER);
  // The name the Worker is reached by, without the brackets of an IPv6 literal.
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const webServer = mode === "auto" && isLoopback && port !== null ? { port, hostname, reuseExistingServer: true } : null;

  return { baseURL, isLoopback, port, hostname, webServer };
}

/**
 * The Playwright-managed local Worker: the same non-interactive `wrangler dev` the
 * other dev tooling runs, in the foreground, on `port`, with its own storage so it
 * never shares state with `npm run dev` environments. Playwright starts it when
 * nothing listens on the port and reuses what does, and kills its process group
 * when the run ends. `hostname` is the name the target reaches it by: the Worker
 * hands out links on that name.
 * @param {unknown} port
 * @param {unknown} [hostname]
 * @returns {{ command: string, url: string, reuseExistingServer: boolean, timeout: number }}
 */
export function buildWebServer(port, hostname = "127.0.0.1") {
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new PlaywrightTargetError(`buildWebServer: "${port}" is not a valid port.`);
  }
  // The Worker it starts listens on 127.0.0.1, so it can be reached by that name or by
  // localhost, and by nothing else.
  if (hostname !== "127.0.0.1" && hostname !== "localhost") {
    throw new PlaywrightTargetError(
      `buildWebServer: the Worker it starts listens on 127.0.0.1 and cannot be reached as "${hostname}". Target http://127.0.0.1:<port> or http://localhost:<port>, or start the Worker yourself and set PLAYWRIGHT_WEB_SERVER=none.`
    );
  }
  const args = wranglerDevArgs({ port, persistDir: ".wrangler/dev/playwright-webserver/persist", hostname });
  return {
    command: ["npx", "wrangler", "dev", ...args].join(" "),
    url: `http://127.0.0.1:${port}/status`,
    reuseExistingServer: true,
    timeout: 60_000,
  };
}

/**
 * The `use` options for a run against a loopback Worker: the suite's browser can
 * resolve no host but loopback addresses.
 *
 * The suite sends card taps and operator actions from the page it is testing. When
 * a local page named the production route host (issue #157) the browser followed
 * it, and the run sent its requests for that page to the public deployment. With
 * these options the same page fails where it stands: a request to another host
 * cannot resolve. Under Chromium's resolver rules an address literal is subject to
 * the mapping too, and an exclusion is matched without brackets, so the Worker's
 * own name has to be excluded exactly as the target spells it (`127.0.0.2` does
 * not follow from `127.0.0.1`; `::1`, not `[::1]`).
 *
 * The return value is shaped for `use` in playwright.config.ts: Playwright reads
 * browser flags from `use.launchOptions`, and ignores a bare `use.args`.
 *
 * The browser also ignores every proxy configured on the machine: through a proxy a name is
 * handed to the proxy to resolve, and the rule here would not be consulted.
 *
 * @param {unknown} hostname The host of the loopback target, brackets allowed.
 * @returns {{ launchOptions: { args: string[] } }}
 */
export function loopbackOnlyUseOptions(hostname) {
  const host = String(hostname).replace(/^\[|\]$/g, "").toLowerCase();
  if (!isLoopbackHostname(host === "::1" ? "[::1]" : host)) {
    throw new PlaywrightTargetError(`loopbackOnlyUseOptions: "${hostname}" is not a loopback host.`);
  }
  const excluded = host === "localhost" ? ["localhost"] : ["localhost", host];
  return {
    launchOptions: {
      args: [
        "--no-proxy-server",
        `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${excluded.join(", EXCLUDE ")}`,
      ],
    },
  };
}

/**
 * Where Playwright writes its report and artifacts. Unset keeps the repository
 * defaults (test-results/); PLAYWRIGHT_RESULTS_DIR relocates both, e.g. for
 * `npm run test:e2e:local` (test-results/e2e-local). Relative to the repo root.
 * @param {{ PLAYWRIGHT_RESULTS_DIR?: unknown }} env
 * @returns {{ outputDir: string, jsonReport: string, htmlReport: string }}
 */
export function resolveResultsDir(env) {
  const raw = env.PLAYWRIGHT_RESULTS_DIR;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { outputDir: "test-results/artifacts", jsonReport: "test-results/report.json", htmlReport: "test-results/html-report" };
  }
  const dir = String(raw).trim().replace(/[/\\]+$/, "");
  if (/^(?:[A-Za-z]:|[/\\])/.test(dir) || dir.split(/[/\\]/).includes("..")) {
    throw new PlaywrightTargetError(
      `${REFUSAL_PREAMBLE} PLAYWRIGHT_RESULTS_DIR must be a path inside the repository (got "${raw}").`
    );
  }
  return { outputDir: `${dir}/artifacts`, jsonReport: `${dir}/report.json`, htmlReport: `${dir}/html-report` };
}
