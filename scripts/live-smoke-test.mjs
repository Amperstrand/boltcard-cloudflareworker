#!/usr/bin/env node
// Post-deploy smoke test — minimal verification that the deploy is alive.
// 6 checks: 5 health checks + 1 cache-bust verification. Heavy testing is done via
// `npm run test:integration` (miniflare, no network egress).
//
// Usage: node scripts/live-smoke-test.mjs <BASE_URL>
// The pipeline runs it after its deploy (`npm run deploy` ends with the same step). It is the pipeline's
// step and is not run by hand.
//
// The base URL is required: a run without one must not reach production by default. http is accepted
// as well as https, for a Worker on a local address.
// A check that fails is tried again until SMOKE_SETTLE_MS (60 s) have passed since its first attempt,
// every SMOKE_RETRY_DELAY_MS (5 s), because an edge may answer from the previous deploy for a moment
// after the version read-back passed. No request is waited for longer than SMOKE_REQUEST_TIMEOUT_MS
// (15 s). These are environment settings so that a test can make them short.

const ONE_SECOND = 1000;
const ONE_MINUTE = 60 * ONE_SECOND;

/** An environment setting in milliseconds: a whole number from min to max, or absent. Anything else refuses the run. */
function setting(name, defaultMs, min, max) {
  const raw = process.env[name];
  if (raw === undefined) return defaultMs;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(value) || value < min || value > max) {
    console.error(`${name} must be a whole number of milliseconds from ${min} to ${max}, not ${JSON.stringify(raw)}`);
    process.exit(2);
  }
  return value;
}

const SETTLE_MS = setting("SMOKE_SETTLE_MS", ONE_MINUTE, 0, 10 * ONE_MINUTE);
const RETRY_DELAY_MS = setting("SMOKE_RETRY_DELAY_MS", 5 * ONE_SECOND, 250, ONE_MINUTE);
const REQUEST_TIMEOUT_MS = setting("SMOKE_REQUEST_TIMEOUT_MS", 15 * ONE_SECOND, 1, 2 * ONE_MINUTE);

const given = process.argv[2];
if (!given) {
  console.error("Usage: node scripts/live-smoke-test.mjs <BASE_URL>");
  console.error("The base URL is required: this script reads a deployment, and does not pick one by default.");
  process.exit(2);
}
let parsed = null;
try {
  parsed = new URL(given);
} catch {
  // Refused below with the others.
}
const isPlainBase = parsed !== null
  && /^https?:$/.test(parsed.protocol)
  && parsed.username === "" && parsed.password === "" && parsed.search === "" && parsed.hash === "";
if (!isPlainBase) {
  console.error(`Not a base URL (http or https, without query, fragment or credentials): ${given}`);
  process.exit(2);
}
const BASE = parsed.origin + parsed.pathname.replace(/\/+$/, "");

let passed = 0;
let failed = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The header values a failed check may print. Everything else is logged as `<masked>`. */
const SHOWN_HEADER_VALUES = new Set([
  "age", "cache-control", "cf-cache-status", "content-length", "content-type", "date", "etag", "retry-after",
  "x-content-type-options", "x-frame-options", "x-ratelimit-remaining",
]);

function shownValue(name, value) {
  // A redirect target: its path says where, its credentials, query and fragment are not ours to log.
  if (name === "location") return value.replace(/\/\/[^/@]*@/, "//<masked>@").replace(/[?#].*$/, (mark) => `${mark[0]}<masked>`);
  return SHOWN_HEADER_VALUES.has(name) ? value : "<masked>";
}

/** What a failed check shows of the answer: its status, and its headers with only their safe values. */
function describeResponse(resp) {
  const parts = [];
  for (const [name, value] of resp.headers) {
    parts.push(`${name.toLowerCase()}: ${shownValue(name.toLowerCase(), value)}`);
  }
  return `    answered ${resp.status}${parts.length > 0 ? `; headers ${parts.join(", ")}` : ""}`;
}

/** How a request failed, naming the request. A request abandoned at the timeout says so; another failure keeps its cause. */
function failureOf(error, method, url) {
  const what = `${method} ${url}`;
  const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
  if (timedOut) return `${what}: no answer within ${REQUEST_TIMEOUT_MS} ms`;
  const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.code ?? error.cause.message})` : "";
  return `${what}: error: ${error instanceof Error ? error.message : String(error)}${cause}`;
}

/** One attempt at a check. Never throws: a failure is an answer like any other. */
async function attempt(method, path, opts) {
  const { expectStatus = 200, expectBody, expectHeader, expectJson, headers: reqHeaders } = opts;
  const url = BASE + path;
  let resp;
  try {
    resp = await fetch(url, {
      method,
      redirect: "manual",
      headers: { "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", ...reqHeaders },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    return { errors: [failureOf(e, method, url)], described: "" };
  }

  const described = describeResponse(resp);

  let body = "";
  try {
    if (expectBody || expectJson) body = await resp.text();
  } catch (e) {
    return { errors: [failureOf(e, method, url)], described };
  }

  const errors = [];
  if (expectStatus !== undefined && resp.status !== expectStatus) {
    errors.push(`status ${resp.status} (expected ${expectStatus})`);
  }
  if (expectBody && !expectBody(body)) {
    errors.push("body check failed");
  }
  if (expectHeader) {
    for (const [key, val] of Object.entries(expectHeader)) {
      const actual = resp.headers.get(key);
      if (!actual || !val.test(actual)) {
        errors.push(`header ${key}: ${actual === null ? "(none)" : shownValue(key.toLowerCase(), actual)} (expected /${val.source}/)`);
      }
    }
  }
  if (expectJson) {
    try {
      const json = JSON.parse(body);
      if (typeof expectJson === "function" && !expectJson(json, resp.status)) {
        errors.push(`JSON check failed: ${body.substring(0, 200)}`);
      }
    } catch {
      errors.push(`invalid JSON: ${body.substring(0, 100)}`);
    }
  }

  return { errors, described };
}

/** A check, tried again while its failures may be the previous deploy's; counted once. */
async function check(method, path, opts = {}) {
  const tag = opts.label || `${method} ${path || "/"}`;
  const firstAttempt = Date.now();
  for (let attemptNumber = 1; ; attemptNumber++) {
    const { errors, described } = await attempt(method, path, opts);
    if (errors.length === 0) {
      console.log(attemptNumber === 1 ? `  ✓ ${tag}` : `  ✓ ${tag} (on attempt ${attemptNumber})`);
      passed++;
      return;
    }
    const settleLeft = SETTLE_MS - (Date.now() - firstAttempt);
    if (settleLeft <= 0) {
      console.log(`  ✗ ${tag} — ${errors.join(", ")}`);
      if (described) console.log(described);
      failed++;
      return;
    }
    const wait = Math.min(RETRY_DELAY_MS, settleLeft);
    console.log(`  … ${tag} — ${errors.join(", ")}; waiting ${wait} ms for the deployment to settle (${Math.ceil(settleLeft / 1000)} s left)`);
    await sleep(wait);
  }
}

/** Verify all <script src="/static/js/..."> tags have ?v= cache busting */
function allScriptsCacheBusted(html) {
  const re = /<script\s+src="\/static\/js\/([^"]+)"/g;
  let match;
  while ((match = re.exec(html)) !== null) {
    if (!match[1].includes("?v=")) {
      console.log(`    ⚠ uncachebusted script: ${match[1]}`);
      return false;
    }
  }
  return true;
}

/** Combine a keyword check with cache-bust verification */
function pageLoads(keyword) {
  return (html) => html.includes(keyword) && allScriptsCacheBusted(html);
}

// ── Essential health checks (6 checks) ─────────────────────────────

console.log("\n🔍 Post-deploy smoke test — minimal verification\n");

// 1. Health check + security headers
await check("GET", "/status", {
  label: "Health check + security headers",
  expectStatus: 200,
  expectJson: (j) => j.status === "OK" || j.status === "ok",
  expectHeader: {
    "X-Content-Type-Options": /nosniff/i,
    "X-Frame-Options": /DENY/i,
  },
});

// 2. Login page + cache bust verification
await check("GET", "/", {
  label: "Login page loads + cache-busted JS",
  expectStatus: 200,
  expectBody: pageLoads("Login"),
  expectHeader: { "Cache-Control": /(?:^|,)\s*no-cache(?:,|$)/ },
});

// 3. Card dashboard + cache bust verification
await check("GET", "/card", {
  label: "Card dashboard loads + cache-busted JS",
  expectStatus: 200,
  expectBody: pageLoads("Card"),
  expectHeader: { "Cache-Control": /(?:^|,)\s*no-cache(?:,|$)/ },
});

// 4. API endpoint (fake invoice)
await check("GET", "/api/fake-invoice?amount=1000", {
  label: "Fake invoice API works",
  expectStatus: 200,
  expectJson: (j) => typeof j.pr === "string" && j.pr.startsWith("lnbc"),
});

// 5. Auth middleware (operator page redirects without session)
await check("GET", "/operator/pos", {
  label: "Operator auth middleware → 302",
  expectStatus: 302,
});

// 6. An unversioned script address is served for revalidation, never immutable (issue #170)
await check("GET", "/static/js/nfc.js", {
  label: "Unversioned script address → max-age=0, not immutable",
  expectHeader: { "Cache-Control": /^(?!.*immutable).*max-age=0/ },
});

// ── Summary ─────────────────────────────────────────────────────────────────

console.log(`\n${"═".repeat(50)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log(`${"═".repeat(50)}\n`);
process.exit(failed > 0 ? 1 : 0);
