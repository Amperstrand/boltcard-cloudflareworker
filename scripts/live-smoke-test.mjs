#!/usr/bin/env node
// Post-deploy smoke test — minimal verification that the deploy is alive.
// 5 health checks + 1 cache-bust verification. Heavy testing is done via
// `npm run test:integration` (miniflare, no network egress).
//
// Usage: node scripts/live-smoke-test.mjs <BASE_URL>
// Run after: npm run deploy. This is the pipeline's tool and is not run by hand.
//
// The base URL is required: a run without one must not reach production by default.
// A check that fails is tried again until SMOKE_SETTLE_MS (60 s) have passed since its first attempt,
// every SMOKE_RETRY_DELAY_MS (5 s), because an edge may answer from the previous deploy for a moment
// after the version read-back passed. No request is waited for longer than SMOKE_REQUEST_TIMEOUT_MS
// (15 s). These are environment settings so that a test can make them short.

const SETTLE_MS = setting("SMOKE_SETTLE_MS", 60_000);
const RETRY_DELAY_MS = setting("SMOKE_RETRY_DELAY_MS", 5_000);
const REQUEST_TIMEOUT_MS = setting("SMOKE_REQUEST_TIMEOUT_MS", 15_000);

/** An environment setting in milliseconds: a whole number of at least 0, else the default. */
function setting(name, defaultMs) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return defaultMs;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    console.error(`${name} must be a whole number of milliseconds, not ${JSON.stringify(raw)}`);
    process.exit(2);
  }
  return value;
}

const given = process.argv[2];
if (!given) {
  console.error("Usage: node scripts/live-smoke-test.mjs <BASE_URL>");
  console.error("The base URL is required: this script reads a deployment, and does not pick one by default.");
  process.exit(2);
}
let parsed;
try {
  parsed = new URL(given);
} catch {
  // Reported below with the other refusals.
}
if (!parsed || !/^https?:$/.test(parsed.protocol)) {
  console.error(`Not an http(s) URL: ${given}`);
  process.exit(2);
}
const BASE = given.replace(/\/+$/, "");

let passed = 0;
let failed = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What a failed check shows of the answer: its status, and its headers with values shown only where a value is safe to log. */
const SHOWN_HEADER_VALUES = new Set([
  "age", "cache-control", "content-length", "content-type", "etag", "location", "retry-after",
  "x-content-type-options", "x-frame-options", "x-ratelimit-remaining",
]);

function describeResponse(resp) {
  const parts = [];
  for (const [name, value] of resp.headers) {
    parts.push(`${name.toLowerCase()}: ${SHOWN_HEADER_VALUES.has(name.toLowerCase()) ? value : "<masked>"}`);
  }
  return `    answered ${resp.status}${parts.length > 0 ? `; headers ${parts.join(", ")}` : ""}`;
}

/** One attempt at a check. Never throws: a failure is an answer like any other. */
async function attempt(method, path, opts) {
  const { expectStatus = 200, expectBody, expectHeader, expectJson, headers: reqHeaders } = opts;
  let resp;
  try {
    resp = await fetch(BASE + path, {
      method,
      redirect: "manual",
      headers: { "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", ...reqHeaders },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    const errors = [timedOut ? `no answer within ${REQUEST_TIMEOUT_MS} ms` : `error: ${e instanceof Error ? e.message : String(e)}`];
    return { errors, described: "" };
  }

  const described = describeResponse(resp);

  let body = "";
  try {
    if (expectBody || expectJson) body = await resp.text();
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    const errors = [timedOut ? `no answer within ${REQUEST_TIMEOUT_MS} ms` : `error reading the body: ${e instanceof Error ? e.message : String(e)}`];
    return { errors, described };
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
        errors.push(`header ${key}: ${actual ?? "(none)"} (expected /${val.source}/)`);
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

// ── Helpers ───────────────────────────────────────────────────────────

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

// ── Essential health checks (5 requests) ─────────────────────────────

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
