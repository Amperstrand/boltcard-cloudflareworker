// The post-deploy smoke script (scripts/live-smoke-test.mjs), under a harness that answers its requests
// from a list and makes a real network call impossible. The script is the pipeline's tool and is not
// run by hand against any host; these tests never leave the machine either (issue #198).

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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

const SIX_PATHS = ["/status", "/", "/card", "/api/fake-invoice?amount=1000", "/operator/pos", "/static/js/nfc.js"];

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
let runs: number;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "live-smoke-"));
  runs = 0;
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The script once, under the harness. `responses` are what it is answered, in the order it asks. */
function runSmoke(args: string[], responses: unknown[], env: Record<string, string> = {}): Run {
  runs++;
  const callsFile = path.join(dir, `calls-${runs}.jsonl`);
  const { SMOKE_HARNESS_NO_GUARD: _ignored, ...inherited } = process.env;
  const started = Date.now();
  const res = spawnSync(process.execPath, ["--import", PRELOAD, SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...inherited,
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

/** The same, with the snippet read as an ES module, so that its named imports resolve through the guard. */
function runModuleSnippet(code: string): { exitCode: number | null; stderr: string } {
  const res = spawnSync(process.execPath, ["--import", PRELOAD, "--input-type=module", "-e", code], {
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env },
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

  it("refuses a base URL that is not a plain http(s) base", () => {
    for (const given of ["ftp://smoke.example", "smoke.example", "https://smoke.example?x=1", "https://smoke.example#top", "https://user:pw@smoke.example"]) {
      const run = runSmoke([given], GOOD_ANSWERS);
      expect(run.exitCode, given).toBe(2);
      expect(run.stderr, given).toMatch(/Not a base URL \(http or https, without query, fragment or credentials\)/);
      expect(run.calls, given).toEqual([]);
    }
  });

  it("asks the base it was given, six times, and reports six passed", () => {
    const run = runSmoke([`${BASE}/`], GOOD_ANSWERS);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("6 passed, 0 failed");
    expect(run.calls.map((call) => call.url)).toEqual(SIX_PATHS.map((p) => `${BASE}${p}`));
    for (const call of run.calls) {
      expect(call.method).toBe("GET");
      expect(call.redirect).toBe("manual");
    }
  });

  it("accepts http, for a Worker on a local address", () => {
    const run = runSmoke(["http://127.0.0.1:8787"], GOOD_ANSWERS);
    expect(run.exitCode).toBe(0);
    expect(run.calls.map((call) => call.url)).toEqual(SIX_PATHS.map((p) => `http://127.0.0.1:8787${p}`));
  });
});

describe("the smoke script's settings (issue #198)", () => {
  it("refuse a value that is not a whole number of milliseconds in range, before asking anything", () => {
    for (const value of ["abc", "-1", "1.5", "", "700000", "1e3"]) {
      const run = runSmoke([BASE], GOOD_ANSWERS, { SMOKE_SETTLE_MS: value });
      expect(run.exitCode, value).toBe(2);
      expect(run.stderr, value).toMatch(/SMOKE_SETTLE_MS must be a whole number of milliseconds from 0 to 600000, not ".*"/);
      expect(run.calls, value).toEqual([]);
    }
    for (const value of ["0", "200", ""]) {
      const run = runSmoke([BASE], GOOD_ANSWERS, { SMOKE_RETRY_DELAY_MS: value });
      expect(run.exitCode, value).toBe(2);
      expect(run.stderr, value).toMatch(/SMOKE_RETRY_DELAY_MS must be a whole number of milliseconds from 250 to 60000/);
      expect(run.calls, value).toEqual([]);
    }
    for (const value of ["0", "120001"]) {
      const run = runSmoke([BASE], GOOD_ANSWERS, { SMOKE_REQUEST_TIMEOUT_MS: value });
      expect(run.exitCode, value).toBe(2);
      expect(run.stderr, value).toMatch(/SMOKE_REQUEST_TIMEOUT_MS must be a whole number of milliseconds from 1 to 120000/);
      expect(run.calls, value).toEqual([]);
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
    expect(run.stdout).toContain("✗ Health check + security headers — GET https://smoke.example/status: no answer within 200 ms");
    expect(run.calls).toHaveLength(6);
    expect(run.elapsedMs).toBeLessThan(10_000);
  });

  it("names the request whose body never finished, after its timeout, and shows the headers it was answered", () => {
    const run = runSmoke([BASE], [{ status: 200, headers: GOOD_ANSWERS[0]!.headers, bodyHang: true }], {
      SMOKE_REQUEST_TIMEOUT_MS: "200",
      SMOKE_SETTLE_MS: "0",
    });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("✗ Health check + security headers — GET https://smoke.example/status: no answer within 200 ms");
    expect(run.stdout).toContain("answered 200; headers content-type: application/json, x-content-type-options: nosniff, x-frame-options: DENY");
    expect(run.elapsedMs).toBeLessThan(10_000);
  });

  it("names a request that could not connect, with the cause", () => {
    const run = runSmoke([BASE], [{ fetchFailed: "ECONNREFUSED 127.0.0.1:1" }], { SMOKE_SETTLE_MS: "0" });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("✗ Health check + security headers — GET https://smoke.example/status: error: fetch failed (ECONNREFUSED)");
  });

  it("waits for a deployment to settle: a check that fails first passes on a later attempt, after the delay", () => {
    const run = runSmoke([BASE], [{ status: 503, body: "deploying" }, ...GOOD_ANSWERS], {
      SMOKE_RETRY_DELAY_MS: "500",
      SMOKE_SETTLE_MS: "5000",
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("6 passed, 0 failed");
    expect(run.stdout).toContain("✓ Health check + security headers (on attempt 2)");
    expect(run.stdout).toMatch(/waiting 500 ms for the deployment to settle \(5 s left\)/);
    expect(run.calls).toHaveLength(7);
    expect(run.elapsedMs).toBeGreaterThanOrEqual(450);
  });

  it("never waits longer than the settle time, whatever the delay asks: a retry delay of five seconds inside a settle time of 100 ms waits 100 ms", () => {
    const run = runSmoke([BASE], [{ status: 503, body: "deploying" }], {
      SMOKE_RETRY_DELAY_MS: "5000",
      SMOKE_SETTLE_MS: "100",
    });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toMatch(/waiting (?:99|100) ms for the deployment to settle \(1 s left\)/);
    expect(run.elapsedMs).toBeLessThan(5000);
  });

  it("fails the run when a check still fails once the settle time is over, without waiting longer", () => {
    const run = runSmoke([BASE], [{ status: 503, body: "deploying" }], {
      SMOKE_RETRY_DELAY_MS: "250",
      SMOKE_SETTLE_MS: "600",
    });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("✗ Health check + security headers — status 503 (expected 200)");
    expect(run.stdout).toContain("0 passed, 6 failed");
    expect(run.stdout).toMatch(/waiting \d+ ms for the deployment to settle/);
    expect(run.calls.length).toBeGreaterThan(6);
    // Six checks, each given at most the settle time and one request.
    expect(run.elapsedMs).toBeLessThan(6_000);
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
          "cache-control": "public, max-age=0",
          "cf-cache-status": "HIT",
          "date": "Tue, 15 Dec 2026 20:00:00 GMT",
          "set-cookie": "op_session=secret-session-value; Path=/; HttpOnly",
          "cf-ray": "9f1c2d3e4a5b6c7d-FRA",
          "location": "/operator/login?k1=secret-k1",
        },
        body: GOOD_ANSWERS[1]!.body ?? "",
      },
      ...GOOD_ANSWERS.slice(2),
    ];
    const run = runSmoke([BASE], answers, { SMOKE_SETTLE_MS: "0" });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("✗ Login page loads + cache-busted JS — header Cache-Control: public, max-age=0");
    expect(run.stdout).toContain("answered 200; headers");
    for (const shown of ["content-type: text/html; charset=utf-8", "cache-control: public, max-age=0", "cf-cache-status: HIT", "location: /operator/login?<masked>"]) {
      expect(run.stdout).toContain(shown);
    }
    for (const masked of ["set-cookie: <masked>", "cf-ray: <masked>"]) {
      expect(run.stdout).toContain(masked);
    }
    expect(run.stdout).not.toContain("secret-session-value");
    expect(run.stdout).not.toContain("secret-k1");
    expect(run.stdout).not.toContain("9f1c2d3e4a5b6c7d");
  });

  it("masks a redirect target's credentials and fragment, and keeps its path", () => {
    const answers = [
      GOOD_ANSWERS[0],
      {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "location": "https://user:pw@idp.example/cb#access_token=xyz",
        },
        body: GOOD_ANSWERS[1]!.body ?? "",
      },
      ...GOOD_ANSWERS.slice(2),
    ];
    const run = runSmoke([BASE], answers, { SMOKE_SETTLE_MS: "0" });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("location: https://<masked>@idp.example/cb#<masked>");
    expect(run.stdout).not.toContain("user:pw");
    expect(run.stdout).not.toContain("access_token=xyz");
  });
});

describe("the harness", () => {
  it("makes a real network call impossible: the socket, child, thread and name-lookup entry points refuse", () => {
    const snippets = [
      "require('node:net').connect(1, '127.0.0.1')",
      "new (require('node:net').Socket)().connect(1, '127.0.0.1')",
      "require('node:https').get('https://127.0.0.1:1/')",
      "require('node:tls').connect(1, '127.0.0.1')",
      "require('node:child_process').spawnSync('true')",
      "new (require('node:worker_threads').Worker)('void 0', { eval: true })",
      "require('node:dgram').createSocket('udp4')",
      "require('node:dns').lookup('localhost')",
      "new (require('node:dns').Resolver)().resolveSoa('example.com')",
      "require('node:dns').promises.lookup('localhost').then(() => {}, (e) => { console.error(e.message); process.exit(1); })",
      "process.binding('tcp_wrap')",
      "require('node:child_process').fork('node:os')",
      "require('node:net').createServer().listen(0)",
      "require('node:http').createServer().listen(0)",
    ];
    for (const code of snippets) {
      const guarded = runSnippet(code);
      expect(guarded.exitCode, code).toBe(1);
      expect(guarded.stderr, code).toContain(GUARD_MESSAGE);
    }
  });

  it("refuses a named import as well: what the import resolves to is the refusal", () => {
    for (const code of [
      "import { Worker } from 'node:worker_threads'; new Worker('void 0', { eval: true });",
      "import { spawnSync } from 'node:child_process'; spawnSync('true');",
      "import { lookup } from 'node:dns'; lookup('localhost');",
      "import { createSocket } from 'node:dgram'; createSocket('udp4');",
    ]) {
      const guarded = runModuleSnippet(code);
      expect(guarded.exitCode, code).toBe(1);
      expect(guarded.stderr, code).toContain(GUARD_MESSAGE);
    }
  });

  it("is the guard that refuses: with it disabled, the same call reaches the socket layer and fails another way", () => {
    const unguarded = runSnippet("require('node:net').connect(1, '127.0.0.1').on('error', (e) => { console.error(e.code); process.exit(1); })", {
      SMOKE_HARNESS_NO_GUARD: "1",
    });
    expect(unguarded.exitCode).toBe(1);
    expect(unguarded.stderr).not.toContain(GUARD_MESSAGE);
    expect(unguarded.stderr).toMatch(/ECONNREFUSED|ECONNRESET|ENETUNREACH/);
  });

  it("answers only what it was given: with no answers, a request is a named harness error", () => {
    const run = runSmoke([BASE], [], { SMOKE_SETTLE_MS: "0" });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("live-smoke harness: no answer for GET https://smoke.example/status; SMOKE_HARNESS_RESPONSES holds 0");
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
