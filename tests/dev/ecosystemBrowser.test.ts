import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ECOSYSTEM_RESULTS_DIR,
  ECOSYSTEM_SPEC,
  ECOSYSTEM_TIER,
  buildInvocation,
  checkRun,
  makeOutboundGuard,
} from "../../scripts/dev/ecosystem-browser.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const RUNNER = path.join(REPO_ROOT, "scripts", "dev", "ecosystem-browser.mjs");
const PROBE = path.join(REPO_ROOT, "scripts", "dev", "harness-outbound-probe.mjs");
const REAL_ALLOWLIST_PATH = path.join(REPO_ROOT, "scripts", "ci", "skip-allowlist.json");
const HARNESS_URL = "http://127.0.0.1:45565";
/** Starting a harness is part of what the probe measures. */
const PROBE_TIMEOUT_MS = 180_000;

type TestStatus = "expected" | "skipped" | "flaky" | "unexpected";

const scratch: string[] = [];
afterEach(() => {
  while (scratch.length > 0) rmSync(scratch.pop()!, { recursive: true, force: true });
});

/** The executor's own report, its one test in the given status. */
function executorReport(status: TestStatus) {
  const annotations = status === "skipped" ? [{ type: "skip", description: "runs through the executor" }] : [];
  return {
    stats: {
      expected: status === "expected" ? 1 : 0,
      unexpected: status === "unexpected" ? 1 : 0,
      skipped: status === "skipped" ? 1 : 0,
      flaky: status === "flaky" ? 1 : 0,
    },
    errors: [],
    suites: [
      {
        title: "ecosystem.spec.ts",
        file: ECOSYSTEM_SPEC,
        specs: [{ title: "the journey", file: ECOSYSTEM_SPEC, tests: [{ status, annotations }] }],
      },
    ],
  };
}

function reportFile(status: TestStatus): string {
  const dir = mkdtempSync(path.join(tmpdir(), "bcw-ecosystem-report-"));
  scratch.push(dir);
  const file = path.join(dir, "report.json");
  writeFileSync(file, JSON.stringify(executorReport(status)));
  return file;
}

function runNode(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { cwd: REPO_ROOT, timeout: PROBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
      resolve({ code, stdout, stderr });
    });
  });
}

describe("the ecosystem browser executor — what it invokes", () => {
  it("targets exactly the harness it started and forbids Playwright to manage a server", () => {
    const invocation = buildInvocation({ baseURL: HARNESS_URL });
    expect(invocation.args).toEqual(["test", ECOSYSTEM_SPEC, "--fail-on-flaky-tests"]);
    // No reporter of its own: the config's apply, so the JSON report the run is judged on is written.
    expect(invocation.env).toEqual({
      PLAYWRIGHT_BASE_URL: HARNESS_URL,
      PLAYWRIGHT_WEB_SERVER: "none",
      PLAYWRIGHT_RESULTS_DIR: ECOSYSTEM_RESULTS_DIR,
      ECOSYSTEM_BROWSER: "1",
    });
    expect(invocation.resultsDir).toBe(ECOSYSTEM_RESULTS_DIR);
    expect(invocation.reportPath).toBe(`${ECOSYSTEM_RESULTS_DIR}/report.json`);
  });

  it("passes extra arguments through to Playwright", () => {
    expect(buildInvocation({ baseURL: HARNESS_URL, passthroughArgs: ["--headed", "--grep", "journey"] }).args).toEqual([
      "test",
      ECOSYSTEM_SPEC,
      "--fail-on-flaky-tests",
      "--headed",
      "--grep",
      "journey",
    ]);
  });

  it("can only be pointed at a loopback harness", () => {
    for (const baseURL of ["https://boltcard.example", "not a url", "", "http://127.0.0.1:45565/path"]) {
      expect(() => buildInvocation({ baseURL })).toThrow();
    }
  });

  it("refuses and records every outbound call of a harness nobody made stubs for", async () => {
    const guard = makeOutboundGuard();
    const inputs = [
      "https://cashu.example.com/boltcard?p=1",
      new URL("https://cln.example.com/v1/pay"),
      new Request("https://other.example.org/x"),
      "not a url",
    ];
    for (const input of inputs) {
      await expect(guard.fetch(input)).rejects.toThrow(TypeError);
    }
    expect(guard.recorded).toEqual(["cashu.example.com", "cln.example.com", "other.example.org", "not a url"]);
  });

  it("keeps its harness refused-and-recorded from before it listens until after it is closed", () => {
    const src = readFileSync(RUNNER, "utf8");
    const guardedAt = src.indexOf("globalThis.fetch = guard.fetch;");
    const listenAt = src.indexOf("await server.listen()");
    const closedAt = src.lastIndexOf("await server.close()");
    const restoredAt = src.lastIndexOf("globalThis.fetch = realFetch;");
    expect(guardedAt).toBeGreaterThan(-1);
    expect(listenAt).toBeGreaterThan(guardedAt);
    expect(closedAt).toBeGreaterThan(listenAt);
    expect(restoredAt).toBeGreaterThan(closedAt);
  });

  it("takes the signals over once the harness listens, so a signal stops Playwright first", () => {
    const src = readFileSync(RUNNER, "utf8");
    const listenAt = src.indexOf("await server.listen()");
    const takeoverAt = src.indexOf("process.removeListener(signal, listener)");
    const forwardAt = src.indexOf("kill(playwright, signal)");
    const escalateAt = src.indexOf('kill(playwright, "SIGKILL")');
    expect(takeoverAt).toBeGreaterThan(listenAt);
    expect(escalateAt).toBeGreaterThan(forwardAt);
  });

  it("judges the run after Playwright has exited, and on the report: exit 0 is not returned on its own", () => {
    const src = readFileSync(RUNNER, "utf8");
    const exitedAt = src.indexOf('playwright.once("exit"');
    const checkedAt = src.indexOf("const check = checkRun(");
    const verdictAt = src.indexOf("code = check.ok ? 0 : 1;");
    expect(checkedAt).toBeGreaterThan(exitedAt);
    expect(verdictAt).toBeGreaterThan(checkedAt);
  });
});

describe("the ecosystem browser executor — what it accepts as green", () => {
  it("is pinned to a tier that nothing can be skipped or flaky in", () => {
    const allowlist = JSON.parse(readFileSync(REAL_ALLOWLIST_PATH, "utf8")) as { tiers: Record<string, unknown> };
    expect(allowlist.tiers[ECOSYSTEM_TIER]).toEqual({ format: "playwright", minPassed: 1, maxFlaky: 0, allowedSkips: [] });
  });

  it("accepts the report of one passed test", () => {
    expect(checkRun(reportFile("expected"))).toEqual({
      ok: true,
      lines: [`[${ECOSYSTEM_TIER}] total=1 passed=1 failed=0 skipped=0 flaky=0`],
    });
  });

  it("refuses a run whose test was skipped: Playwright exits 0 for one, so its exit code is not the verdict", () => {
    const verdict = checkRun(reportFile("skipped"));
    expect(verdict.ok).toBe(false);
    expect(verdict.lines).toContain(`  [${ECOSYSTEM_TIER}] zero tests executed or passed (total=1, expected=0)`);
    expect(verdict.lines.join("\n")).toMatch(new RegExp(`unexpected skipped test: ${ECOSYSTEM_SPEC.replaceAll(".", "\\.")}`));
  });

  it("refuses a flaky run and a failed one", () => {
    const flaky = checkRun(reportFile("flaky"));
    expect(flaky.ok).toBe(false);
    expect(flaky.lines.join("\n")).toMatch(/flaky test: /);
    const failed = checkRun(reportFile("unexpected"));
    expect(failed.ok).toBe(false);
    expect(failed.lines.join("\n")).toMatch(/failed test: /);
  });

  it("refuses a run that wrote no report", () => {
    const verdict = checkRun(path.join(mkdtempSync(path.join(tmpdir(), "bcw-ecosystem-empty-")), "report.json"));
    expect(verdict.ok).toBe(false);
    expect(verdict.lines.join("\n")).toMatch(/report file missing/);
  });
});

describe("the property the executor rests on: wrangler's harness routes a Worker's outbound calls through the process fetch", () => {
  it("holds on the installed wrangler: answered before the Worker exists, and by a fetch replaced while it runs", async () => {
    const run = await runNode([PROBE]);
    expect(run.stdout).toContain('"probe":"harness-outbound","ok":true');
    expect(run.stdout).not.toContain("FAIL ");
    expect(run.code).toBe(0);
  }, PROBE_TIMEOUT_MS);

  it("can fail: with the guard removed the probe is not answered (its --self-test)", async () => {
    const run = await runNode([PROBE, "--self-test"]);
    expect(run.stdout).toContain('"selfTest":true,"failedAsExpected":true');
    expect(run.code).toBe(0);
  }, PROBE_TIMEOUT_MS);
});
