// The post-deploy smoke script (scripts/live-smoke-test.mjs), under a harness that answers its requests
// from a list and makes a real network call impossible. The script is the pipeline's tool and is not
// run by hand against any host; these tests never leave the machine either (issue #198).

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const PRELOAD = path.join(REPO_ROOT, "tests", "ci", "liveSmokePreload.mjs");
const SCRIPT = path.join(REPO_ROOT, "scripts", "live-smoke-test.mjs");
const BASE = "https://smoke.example";
/** What the harness's guard throws; a pin on the preload's wording. */
const GUARD_MESSAGE = "live-smoke harness: a real network call was attempted";

/** Six answers a healthy deployment gives, in the order the script asks. */
const GOOD_ANSWERS = [
  {
    status: 200,
    headers: { "content-type": "application/json", "x-content-type-options": "nosniff", "x-frame-options": "DENY" },
    body: '{"status":"OK"}',
  },
  {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
    body: '<title>Login</title><script src="/static/js/login.js?v=abc123"></script>',
  },
  {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
    body: '<title>Card</title><script src="/static/js/card.js?v=abc123"></script>',
  },
  { status: 200, headers: { "content-type": "application/json" }, body: '{"pr":"lnbc10n1pqxyz"}' },
  { status: 302, headers: { location: "/operator/login" } },
  { status: 200, headers: { "content-type": "text/javascript", "cache-control": "public, max-age=0" }, body: "void 0;" },
];

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  redirect: string | null;
}

interface Run {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  calls: Call[];
  elapsedMs: number;
}

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "live-smoke-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The script once, under the harness. `responses` are what it is answered, in the order it asks. */
function runSmoke(args: string[], responses: unknown[], env: Record<string, string> = {}): Run {
  const callsFile = path.join(dir, `calls-${readdirSync(dir).length}.jsonl`);
  const started = Date.now();
  const res = spawnSync(process.execPath, ["--import", PRELOAD, SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...process.env,
      SMOKE_HARNESS_RESPONSES: JSON.stringify(responses),
      SMOKE_HARNESS_CALLS: callsFile,
      // Nothing waits long in a test: the script's own limits are set small where a case needs them.
      ...env,
    },
  });
  const calls: Call[] = existsSync(callsFile)
    ? readFileSync(callsFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Call)
    : [];
  return {
    exitCode: res.signal === null ? res.status : null,
    stdout: res.stdout,
    stderr: res.stderr,
    calls,
    elapsedMs: Date.now() - started,
  };
}

/** Node once, under the harness's guard alone, running a snippet that tries the network. */
function runSnippet(code: string, env: Record<string, string> = {}): { exitCode: number | null; stderr: string } {
  const res = spawnSync(process.execPath, ["--import", PRELOAD, "-e", code], {
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env, ...env },
  });
  return { exitCode: res.signal === null ? res.status : null, stderr: res.stderr };
}

describe("the smoke script asks for the deployment to name (issue #198)", () => {
  it("refuses to run without a base URL, before asking anything", () => {
    const run = runSmoke([], GOOD_ANSWERS);
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toMatch(/Usage: node scripts\/live-smoke-test\.mjs <BASE_URL>/);
    expect(run.stderr).toMatch(/required/);
    expect(run.calls).toEqual([]);
  });

  it("refuses a base URL that is not an http(s) URL", () => {
    const run = runSmoke(["ftp://smoke.example"], GOOD_ANSWERS);
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toMatch(/Not an http\(s\) URL/);
    expect(run.calls).toEqual([]);
  });

  it("asks the base it was given, six times, and reports six passed", () => {
    const run = runSmoke([`${BASE}/`], GOOD_ANSWERS);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("6 passed, 0 failed");
    expect(run.calls.map((call) => call.url)).toEqual([
      `${BASE}/status`,
      `${BASE}/`,
      `${BASE}/card`,
      `${BASE}/api/fake-invoice?amount=1000`,
      `${BASE}/operator/pos`,
      `${BASE}/static/js/nfc.js`,
    ]);
    for (const call of run.calls) {
      expect(call.method).toBe("GET");
      expect(call.redirect).toBe("manual");
    }
  });
});

describe("the smoke script's limits (issue #198)", () => {
  it("names the request that hung, after its timeout, and does not wait for ever", () => {
    const run = runSmoke([BASE], [{ hang: true }], {
      SMOKE_REQUEST_TIMEOUT_MS: "200",
      SMOKE_SETTLE_MS: "0",
    });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("✗ Health check + security headers — no answer within 200 ms");
    expect(run.elapsedMs).toBeLessThan(10_000);
  });

  it("waits for a deployment to settle: a check that fails first passes on a later attempt", () => {
    const run = runSmoke([BASE], [{ status: 503, body: "deploying" }, ...GOOD_ANSWERS], {
      SMOKE_RETRY_DELAY_MS: "20",
      SMOKE_SETTLE_MS: "5000",
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("6 passed, 0 failed");
    expect(run.stdout).toContain("✓ Health check + security headers (on attempt 2)");
    expect(run.calls).toHaveLength(7);
  });

  it("fails the run when a check still fails once the settle time is over, without waiting longer", () => {
    const run = runSmoke([BASE], [{ status: 503, body: "deploying" }], {
      SMOKE_RETRY_DELAY_MS: "40",
      SMOKE_SETTLE_MS: "200",
    });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("✗ Health check + security headers — status 503 (expected 200)");
    expect(run.stdout).toContain("0 passed, 6 failed");
    expect(run.stdout).toMatch(/waiting \d+ ms for the deployment to settle/);
    expect(run.calls.length).toBeGreaterThan(6);
    expect(run.elapsedMs).toBeLessThan(10_000);
  });
});

describe("what a failed check tells the reader (issue #198)", () => {
  it("prints the response's headers, with what is not safe to print masked", () => {
    const answers = [
      GOOD_ANSWERS[0],
      {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": "op_session=secret-session-value; Path=/; HttpOnly",
          "cf-ray": "9f1c2d3e4a5b6c7d-FRA",
        },
        body: GOOD_ANSWERS[1]!.body ?? "",
      },
      ...GOOD_ANSWERS.slice(2),
    ];
    const run = runSmoke([BASE], answers, { SMOKE_SETTLE_MS: "0" });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("✗ Login page loads + cache-busted JS — header Cache-Control: (none)");
    expect(run.stdout).toContain("set-cookie: <masked>");
    expect(run.stdout).toContain("cf-ray: <masked>");
    expect(run.stdout).toContain("content-type: text/html; charset=utf-8");
    expect(run.stdout).not.toContain("secret-session-value");
    expect(run.stdout).not.toContain("9f1c2d3e4a5b6c7d");
  });
});

describe("the harness", () => {
  it("makes a real network call impossible: the socket layer refuses", () => {
    const guarded = runSnippet("require('node:net').connect(1, '127.0.0.1')");
    expect(guarded.exitCode).toBe(1);
    expect(guarded.stderr).toContain(GUARD_MESSAGE);
  });

  it("is the guard that refuses: with it disabled, the same call reaches the socket layer and fails another way", () => {
    const unguarded = runSnippet("require('node:net').connect(1, '127.0.0.1')", { SMOKE_HARNESS_NO_GUARD: "1" });
    expect(unguarded.exitCode).toBe(1);
    expect(unguarded.stderr).not.toContain(GUARD_MESSAGE);
  });

  it("keeps every call the script makes off the network, to the base it was given", () => {
    const run = runSmoke([BASE], GOOD_ANSWERS);
    expect(run.calls).toHaveLength(6);
    expect(run.calls.every((call) => call.url.startsWith(`${BASE}/`))).toBe(true);
  });
});

describe("the pipeline names the deployment itself", () => {
  it("the deploy script gives the smoke step its base URL; the npm script has none by default", () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts["live:smoke"]).toBe("node scripts/live-smoke-test.mjs");
    expect(pkg.scripts["deploy"]).toContain("npm run live:smoke -- https://boltcardpoc.psbt.me");
  });
});
