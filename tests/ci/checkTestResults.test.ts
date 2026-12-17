import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkPlaywrightTestMatch,
  evaluateReports,
  matchesSkipRule,
  parseCliArgs,
  validateAllowlist,
} from "../../scripts/ci/check-test-results.mjs";
import { parsePlaywrightTestMatch } from "../../scripts/check-playwright-testmatch.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CLI_SCRIPT = path.join(REPO_ROOT, "scripts", "ci", "check-test-results.mjs");
const REAL_ALLOWLIST_PATH = path.join(REPO_ROOT, "scripts", "ci", "skip-allowlist.json");

function makeAllowlist() {
  return {
    version: 1,
    tiers: {
      unit: {
        format: "vitest",
        minPassed: 10,
        allowedSkips: [
          {
            file: "tests/emit.test.ts",
            title: "emit-only fixture producer",
            reason: "Only runs in emit mode",
          },
        ],
      },
      "e2e-local": {
        format: "playwright",
        minPassed: 3,
        maxFlaky: 0,
        checkPlaywrightTestMatch: true,
        allowedSkips: [
          {
            file: "hardware.spec.ts",
            annotation: "Requires USB reader",
            reason: "Hardware only",
          },
        ],
      },
    },
  };
}

function makeVitestReport(overrides: Record<string, unknown> = {}) {
  return {
    numTotalTests: 11,
    numPassedTests: 10,
    numFailedTests: 0,
    numPendingTests: 1,
    numTodoTests: 0,
    numFailedTestSuites: 0,
    success: true,
    testResults: [
      {
        name: "/repo/tests/core.test.ts",
        status: "passed",
        assertionResults: Array.from({ length: 10 }, (_, i) => ({
          title: `core test ${i + 1}`,
          fullName: `core suite core test ${i + 1}`,
          status: "passed",
        })),
      },
      {
        name: "/repo/tests/emit.test.ts",
        status: "passed",
        assertionResults: [
          {
            title: "emit-only fixture producer",
            fullName: "producer emit-only fixture producer",
            status: "skipped",
          },
        ],
      },
    ],
    ...overrides,
  };
}

function makePlaywrightReport(overrides: Record<string, unknown> = {}) {
  return {
    stats: {
      expected: 3,
      unexpected: 0,
      skipped: 1,
      flaky: 0,
    },
    errors: [],
    suites: [
      {
        title: "core.spec.ts",
        file: "core.spec.ts",
        specs: [
          { title: "loads home", file: "core.spec.ts", tests: [{ status: "expected", annotations: [] }] },
          { title: "charges card", file: "core.spec.ts", tests: [{ status: "expected", annotations: [] }] },
          { title: "tops up card", file: "core.spec.ts", tests: [{ status: "expected", annotations: [] }] },
        ],
      },
      {
        title: "hardware.spec.ts",
        file: "hardware.spec.ts",
        specs: [
          {
            title: "burns card",
            file: "hardware.spec.ts",
            tests: [
              {
                status: "skipped",
                annotations: [{ type: "skip", description: "Requires USB reader" }],
              },
            ],
          },
        ],
      },
    ],
    ...overrides,
  };
}

function withTempWorkspace(fn: (dir: string) => void) {
  const dir = mkdtempSync(path.join(tmpdir(), "bcw-check-results-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeFakePlaywrightRepo(root: string, diskSpecs: string[], listedSpecs: string[]) {
  mkdirSync(path.join(root, "tests", "e2e"), { recursive: true });
  for (const spec of diskSpecs) {
    writeFileSync(path.join(root, "tests", "e2e", spec), "// spec\n");
  }
  writeFileSync(
    path.join(root, "playwright.config.ts"),
    `export default { testMatch: [${listedSpecs.map((s) => JSON.stringify(s)).join(", ")}] };\n`
  );
}

describe("scripts/ci/check-test-results.mjs", () => {
  it("validates the committed skip-allowlist.json and repository testMatch parity", () => {
    const raw = JSON.parse(readFileSync(REAL_ALLOWLIST_PATH, "utf8"));
    expect(() => validateAllowlist(raw)).not.toThrow();
    const tm = checkPlaywrightTestMatch(REPO_ROOT);
    expect(tm.ok).toBe(true);
    expect(tm.errors).toEqual([]);
    expect(tm.diskSpecs.length).toBeGreaterThanOrEqual(15);
    const configContent = readFileSync(path.join(REPO_ROOT, "playwright.config.ts"), "utf8");
    expect(parsePlaywrightTestMatch(configContent)).toEqual(tm.listedSpecs);
    expect(parsePlaywrightTestMatch("export default {};")).toBeNull();
  });

  it("passes on valid Vitest and Playwright fixture reports with allow-listed skips", () => {
    withTempWorkspace((dir) => {
      writeFakePlaywrightRepo(dir, ["core.spec.ts", "hardware.spec.ts"], ["core.spec.ts", "hardware.spec.ts"]);
      const vitestPath = path.join(dir, "unit.json");
      const pwPath = path.join(dir, "pw.json");
      writeFileSync(vitestPath, JSON.stringify(makeVitestReport()));
      writeFileSync(pwPath, JSON.stringify(makePlaywrightReport()));

      const res = evaluateReports({
        reports: [
          { tier: "unit", path: vitestPath },
          { tier: "e2e-local", path: pwPath },
        ],
        allowlist: makeAllowlist(),
        repoRoot: dir,
      });

      expect(res.ok, res.errors.join("\n")).toBe(true);
      expect(res.errors).toEqual([]);
      expect(res.summaries).toHaveLength(2);
    });
  });

  it("fails when a report file is missing or invalid JSON", () => {
    withTempWorkspace((dir) => {
      const badJsonPath = path.join(dir, "bad.json");
      writeFileSync(badJsonPath, "{not-json");

      const missingRes = evaluateReports({
        reports: [{ tier: "unit", path: path.join(dir, "missing.json") }],
        allowlist: makeAllowlist(),
        repoRoot: dir,
      });
      expect(missingRes.ok).toBe(false);
      expect(missingRes.errors.some((e: string) => e.includes("report file missing"))).toBe(true);

      const parseRes = evaluateReports({
        reports: [{ tier: "unit", path: badJsonPath }],
        allowlist: makeAllowlist(),
        repoRoot: dir,
      });
      expect(parseRes.ok).toBe(false);
      expect(parseRes.errors.some((e: string) => e.includes("failed to parse JSON"))).toBe(true);
    });
  });

  it("fails when a Vitest or Playwright tier runs zero tests", () => {
    withTempWorkspace((dir) => {
      writeFakePlaywrightRepo(dir, ["core.spec.ts"], ["core.spec.ts"]);
      const emptyVitest = path.join(dir, "empty-vitest.json");
      const emptyPw = path.join(dir, "empty-pw.json");
      writeFileSync(
        emptyVitest,
        JSON.stringify(makeVitestReport({ numTotalTests: 0, numPassedTests: 0, numPendingTests: 0, testResults: [] }))
      );
      writeFileSync(
        emptyPw,
        JSON.stringify(makePlaywrightReport({ stats: { expected: 0, unexpected: 0, skipped: 0, flaky: 0 }, suites: [] }))
      );

      const vRes = evaluateReports({
        reports: [{ tier: "unit", path: emptyVitest }],
        allowlist: makeAllowlist(),
        repoRoot: dir,
      });
      expect(vRes.ok).toBe(false);
      expect(vRes.errors.some((e: string) => e.includes("zero tests executed"))).toBe(true);

      const pRes = evaluateReports({
        reports: [{ tier: "e2e-local", path: emptyPw }],
        allowlist: makeAllowlist(),
        repoRoot: dir,
      });
      expect(pRes.ok).toBe(false);
      expect(pRes.errors.some((e: string) => e.includes("zero tests executed"))).toBe(true);
    });
  });

  it("fails on unexpected skipped tests in Vitest and Playwright", () => {
    withTempWorkspace((dir) => {
      writeFakePlaywrightRepo(dir, ["core.spec.ts", "hardware.spec.ts"], ["core.spec.ts", "hardware.spec.ts"]);
      const vitestReport = makeVitestReport({ numTotalTests: 12, numPendingTests: 2 });
      vitestReport.testResults.push({
        name: "/repo/tests/secret.test.ts",
        status: "passed",
        assertionResults: [
          {
            title: "silently skipped check",
            fullName: "secret silently skipped check",
            status: "skipped",
          },
        ],
      });
      const vitestPath = path.join(dir, "vitest-skip.json");
      writeFileSync(vitestPath, JSON.stringify(vitestReport));

      const vRes = evaluateReports({
        reports: [{ tier: "unit", path: vitestPath }],
        allowlist: makeAllowlist(),
        repoRoot: dir,
      });
      expect(vRes.ok).toBe(false);
      expect(vRes.errors.some((e: string) => e.includes("unexpected skipped test") && e.includes("silently skipped check"))).toBe(true);

      const pwReport = makePlaywrightReport({ stats: { expected: 3, unexpected: 0, skipped: 2, flaky: 0 } });
      pwReport.suites[0]!.specs.push({
        title: "unlisted skip",
        file: "core.spec.ts",
        tests: [{ status: "skipped", annotations: [{ type: "skip", description: "temporary WIP" }] }],
      });
      const pwPath = path.join(dir, "pw-skip.json");
      writeFileSync(pwPath, JSON.stringify(pwReport));

      const pRes = evaluateReports({
        reports: [{ tier: "e2e-local", path: pwPath }],
        allowlist: makeAllowlist(),
        repoRoot: dir,
      });
      expect(pRes.ok).toBe(false);
      expect(pRes.errors.some((e: string) => e.includes("unexpected skipped test") && e.includes("unlisted skip"))).toBe(true);
    });
  });

  it("fails on unaccounted pending/todo counts (e.g. skipped suite without assertion entries)", () => {
    withTempWorkspace((dir) => {
      const vitestPath = path.join(dir, "pending-mismatch.json");
      writeFileSync(vitestPath, JSON.stringify(makeVitestReport({ numPendingTests: 3 })));
      const res = evaluateReports({
        reports: [{ tier: "unit", path: vitestPath }],
        allowlist: makeAllowlist(),
        repoRoot: dir,
      });
      expect(res.ok).toBe(false);
      expect(res.errors.some((e: string) => e.includes("pending/todo tests"))).toBe(true);
    });
  });

  it("fails on flaky Playwright tests", () => {
    withTempWorkspace((dir) => {
      writeFakePlaywrightRepo(dir, ["core.spec.ts", "hardware.spec.ts"], ["core.spec.ts", "hardware.spec.ts"]);
      const pwReport = makePlaywrightReport({ stats: { expected: 3, unexpected: 0, skipped: 1, flaky: 1 } });
      pwReport.suites[0]!.specs.push({
        title: "flaky timing check",
        file: "core.spec.ts",
        tests: [{ status: "flaky", annotations: [] }],
      });
      const pwPath = path.join(dir, "pw-flaky.json");
      writeFileSync(pwPath, JSON.stringify(pwReport));

      const res = evaluateReports({
        reports: [{ tier: "e2e-local", path: pwPath }],
        allowlist: makeAllowlist(),
        repoRoot: dir,
      });
      expect(res.ok).toBe(false);
      expect(res.errors.some((e: string) => e.includes("flaky"))).toBe(true);
    });
  });

  it("fails when passed test count drops below the committed tier floor", () => {
    withTempWorkspace((dir) => {
      const vitestPath = path.join(dir, "floor.json");
      writeFileSync(
        vitestPath,
        JSON.stringify(
          makeVitestReport({
            numTotalTests: 5,
            numPassedTests: 5,
            numPendingTests: 0,
            testResults: [
              {
                name: "/repo/tests/core.test.ts",
                status: "passed",
                assertionResults: Array.from({ length: 5 }, (_, i) => ({
                  title: `t${i}`,
                  fullName: `t${i}`,
                  status: "passed",
                })),
              },
            ],
          })
        )
      );

      const res = evaluateReports({
        reports: [{ tier: "unit", path: vitestPath }],
        allowlist: makeAllowlist(),
        repoRoot: dir,
      });
      expect(res.ok).toBe(false);
      expect(res.errors.some((e: string) => e.includes("dropped below committed floor"))).toBe(true);
    });
  });

  it("fails when a test or test suite fails", () => {
    withTempWorkspace((dir) => {
      const vitestPath = path.join(dir, "fail.json");
      writeFileSync(
        vitestPath,
        JSON.stringify(makeVitestReport({ numFailedTests: 1, success: false }))
      );

      const res = evaluateReports({
        reports: [{ tier: "unit", path: vitestPath }],
        allowlist: makeAllowlist(),
        repoRoot: dir,
      });
      expect(res.ok).toBe(false);
      expect(res.errors.some((e: string) => e.includes("test failures reported"))).toBe(true);
    });
  });

  it("fails when a Playwright spec exists on disk but is unlisted in testMatch, or missing from the report", () => {
    withTempWorkspace((dir) => {
      writeFakePlaywrightRepo(
        dir,
        ["core.spec.ts", "hardware.spec.ts", "unlisted.spec.ts"],
        ["core.spec.ts", "hardware.spec.ts"]
      );
      const pwPath = path.join(dir, "pw.json");
      writeFileSync(pwPath, JSON.stringify(makePlaywrightReport()));

      const unlistedRes = evaluateReports({
        reports: [{ tier: "e2e-local", path: pwPath }],
        allowlist: makeAllowlist(),
        repoRoot: dir,
      });
      expect(unlistedRes.ok).toBe(false);
      expect(unlistedRes.errors.some((e: string) => e.includes("unlisted.spec.ts"))).toBe(true);

      writeFakePlaywrightRepo(
        dir,
        ["core.spec.ts", "hardware.spec.ts", "unlisted.spec.ts"],
        ["core.spec.ts", "hardware.spec.ts", "unlisted.spec.ts"]
      );
      const missingFromReportRes = evaluateReports({
        reports: [{ tier: "e2e-local", path: pwPath }],
        allowlist: makeAllowlist(),
        repoRoot: dir,
      });
      expect(missingFromReportRes.ok).toBe(false);
      expect(
        missingFromReportRes.errors.some((e: string) => e.includes("did not appear in report") && e.includes("unlisted.spec.ts"))
      ).toBe(true);
    });
  });

  it("rejects empty wildcard skip rules and unknown tiers", () => {
    expect(() =>
      validateAllowlist({
        version: 1,
        tiers: {
          unit: { format: "vitest", minPassed: 1, allowedSkips: [{ reason: "no matchers" }] },
        },
      })
    ).toThrow(/at least one of/);

    const unknownRes = evaluateReports({
      reports: [{ tier: "nonexistent", path: "/tmp/does-not-matter.json" }],
      allowlist: makeAllowlist(),
    });
    expect(unknownRes.ok).toBe(false);
    expect(unknownRes.errors[0]).toContain("Unknown tier");

    expect(
      matchesSkipRule(
        { file: "/repo/tests/a.test.ts", title: "x", fullTitle: "suite x", annotations: ["why"] },
        { file: "tests/a.test.ts", titlePattern: "^suite x$", annotationPattern: "^why$" }
      )
    ).toBe(true);
  });

  it("exits 0 on passing CLI run and exits 1 when an unexpected skip is injected", () => {
    withTempWorkspace((dir) => {
      const allowPath = path.join(dir, "allow.json");
      const okPath = path.join(dir, "ok.json");
      const badPath = path.join(dir, "bad.json");
      writeFileSync(allowPath, JSON.stringify(makeAllowlist()));
      writeFileSync(okPath, JSON.stringify(makeVitestReport()));

      const badReport = makeVitestReport({ numTotalTests: 12, numPendingTests: 2 });
      badReport.testResults[0]!.assertionResults.push({
        title: "injected skip",
        fullName: "core suite injected skip",
        status: "skipped",
      });
      writeFileSync(badPath, JSON.stringify(badReport));

      const okOut = execFileSync(
        "node",
        [CLI_SCRIPT, "--allowlist", allowPath, "--repo-root", dir, "--report", `unit=${okPath}`],
        { encoding: "utf8" }
      );
      expect(okOut).toContain("[PASS] unit (vitest)");
      expect(okOut).toContain("check-test-results: OK");

      let failedRc: number | null = 0;
      let failedStderr = "";
      try {
        execFileSync(
          "node",
          [CLI_SCRIPT, "--allowlist", allowPath, "--repo-root", dir, "--report", `unit=${badPath}`],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
        );
      } catch (err: unknown) {
        const e = err as { status?: number; stderr?: string };
        failedRc = e.status ?? null;
        failedStderr = e.stderr ?? "";
      }
      expect(failedRc).toBe(1);
      expect(failedStderr).toContain("injected skip");
      expect(parseCliArgs(["--report", "unit=a.json"]).reports).toEqual([{ tier: "unit", path: "a.json" }]);
    });
  });

  it("validates vpcsc-transcript reports against the 15-phase floor and rejects failed or missing phases", () => {
    withTempWorkspace((dir) => {
      const realAllowlist = JSON.parse(readFileSync(REAL_ALLOWLIST_PATH, "utf8"));
      const phases = Array.from({ length: 15 }, (_, i) => ({
        phase: `phase-${i + 1}`,
        ok: true,
        detail: "ok",
      }));

      const okTranscript = path.join(dir, "transcript-ok.json");
      writeFileSync(okTranscript, JSON.stringify({ result: "PASS", phases }));
      const okRes = evaluateReports({
        reports: [{ tier: "vpcsc-transcript", path: okTranscript }],
        allowlist: realAllowlist,
        repoRoot: dir,
      });
      expect(okRes.ok, okRes.errors.join("\n")).toBe(true);
      expect(okRes.summaries[0]?.passed).toBe(15);

      const shortTranscript = path.join(dir, "transcript-short.json");
      writeFileSync(shortTranscript, JSON.stringify({ result: "PASS", phases: phases.slice(0, 6) }));
      const shortRes = evaluateReports({
        reports: [{ tier: "vpcsc-transcript", path: shortTranscript }],
        allowlist: realAllowlist,
        repoRoot: dir,
      });
      expect(shortRes.ok).toBe(false);
      expect(shortRes.errors.some((e: string) => e.includes("dropped below committed floor 15"))).toBe(true);

      const failedTranscript = path.join(dir, "transcript-fail.json");
      const withFailure = phases.map((p, i) => (i === 3 ? { ...p, ok: false } : p));
      writeFileSync(failedTranscript, JSON.stringify({ result: "FAIL", phases: withFailure }));
      const failRes = evaluateReports({
        reports: [{ tier: "vpcsc-transcript", path: failedTranscript }],
        allowlist: realAllowlist,
        repoRoot: dir,
      });
      expect(failRes.ok).toBe(false);
      expect(failRes.errors.some((e: string) => e.includes("failed phase: phase-4"))).toBe(true);
      expect(failRes.errors.some((e: string) => e.includes("transcript result was 'FAIL'"))).toBe(true);

      const dupTranscript = path.join(dir, "transcript-dup.json");
      const withDup = [...phases.slice(0, 14), { phase: "phase-1", ok: true, detail: "dup" }];
      writeFileSync(dupTranscript, JSON.stringify({ result: "PASS", phases: withDup }));
      const dupRes = evaluateReports({
        reports: [{ tier: "vpcsc-transcript", path: dupTranscript }],
        allowlist: realAllowlist,
        repoRoot: dir,
      });
      expect(dupRes.ok).toBe(false);
      expect(dupRes.errors.some((e: string) => e.includes("duplicate phase name"))).toBe(true);
    });
  });

  it("enforces per-rule maxCount caps on allow-listed skips and pins all five e2e-local rules", () => {
    const realAllowlist = JSON.parse(readFileSync(REAL_ALLOWLIST_PATH, "utf8")) as {
      tiers: Record<string, { allowedSkips: Array<{ file?: string; maxCount?: number }> }>;
    };
    const e2eRules = realAllowlist.tiers["e2e-local"]?.allowedSkips ?? [];
    // The fifth rule is the ecosystem spec's own skip: one test, which runs only
    // under its executor (node scripts/dev/ecosystem-browser.mjs). A sixth rule
    // means someone tolerated another skip: change this pin knowingly.
    expect(e2eRules.map((r) => r.maxCount)).toEqual([2, 2, 7, 4, 1]);

    expect(() =>
      validateAllowlist({
        version: 1,
        tiers: {
          unit: {
            format: "vitest",
            minPassed: 1,
            allowedSkips: [{ file: "tests/a.test.ts", maxCount: 0 }],
          },
        },
      })
    ).toThrow(/maxCount must be an integer >= 1/);

    withTempWorkspace((dir) => {
      writeFakePlaywrightRepo(dir, ["core.spec.ts", "hardware.spec.ts"], ["core.spec.ts", "hardware.spec.ts"]);
      const allowlist = makeAllowlist();
      (allowlist.tiers["e2e-local"].allowedSkips[0] as { maxCount?: number }).maxCount = 1;
      (allowlist.tiers.unit.allowedSkips[0] as { maxCount?: number }).maxCount = 1;

      const pwReport = makePlaywrightReport({ stats: { expected: 3, unexpected: 0, skipped: 2, flaky: 0 } });
      pwReport.suites[1]!.specs.push({
        title: "extra copied-annotation skip",
        file: "hardware.spec.ts",
        tests: [{ status: "skipped", annotations: [{ type: "skip", description: "Requires USB reader" }] }],
      });
      const pwPath = path.join(dir, "pw-over-cap.json");
      writeFileSync(pwPath, JSON.stringify(pwReport));

      const pwRes = evaluateReports({
        reports: [{ tier: "e2e-local", path: pwPath }],
        allowlist,
        repoRoot: dir,
      });
      expect(pwRes.ok).toBe(false);
      expect(pwRes.errors.some((e: string) => e.includes("exceeding maxCount=1"))).toBe(true);

      const vitestReport = makeVitestReport({ numTotalTests: 12, numPendingTests: 2 });
      vitestReport.testResults[1]!.assertionResults.push({
        title: "emit-only fixture producer",
        fullName: "producer emit-only fixture producer",
        status: "skipped",
      });
      const vitestPath = path.join(dir, "vitest-over-cap.json");
      writeFileSync(vitestPath, JSON.stringify(vitestReport));

      const vRes = evaluateReports({
        reports: [{ tier: "unit", path: vitestPath }],
        allowlist,
        repoRoot: dir,
      });
      expect(vRes.ok).toBe(false);
      expect(vRes.errors.some((e: string) => e.includes("exceeding maxCount=1"))).toBe(true);
    });
  });
});
