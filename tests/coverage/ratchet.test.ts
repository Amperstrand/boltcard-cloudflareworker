import { beforeAll, describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createSocket as createUdpSocket } from "node:dgram";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  COVERAGE_METRICS,
  COVERAGE_NO_EXECUTABLE_STATEMENTS,
  CRITICAL_AREAS,
  DEFAULT_TOLERANCE,
} from "../../scripts/coverage/config.mjs";
import { checkMapCompatibility, mergeCoverageTiers } from "../../scripts/coverage/merge.mjs";
import {
  buildTierBaseline,
  diffTierBaseline,
  evaluateSourceFileInventory,
  evaluateTier,
  formatAreaFigures,
  formatZeroTestFiles,
  istanbulPercent,
  normalizeCoverageData,
  parseCliArgs,
  runRatchet,
  validateBaselineTier,
} from "../../scripts/coverage/ratchet.mjs";
import { listIncludedSourceFiles } from "../../scripts/coverage/sourceFiles.mjs";
import { HAS_UNSHARE_NET, runGuardedNodeAsync } from "./guardedSpawn.mjs";
import { createTempCoverageRepo, TEMP_REPORTED_FILES } from "./runHarness.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const RATCHET_CLI = path.join(REPO_ROOT, "scripts", "coverage", "ratchet.mjs");
const GUARD_MARKER = "BCW_TEST_NETWORK_GUARD";

interface MetricSnapshot {
  total: number;
  covered: number;
  skipped: number;
  pct: number;
}
interface FileEntry {
  lines: MetricSnapshot;
  statements: MetricSnapshot;
  functions: MetricSnapshot;
  branches: MetricSnapshot;
}
interface Position {
  start: { line: number; column: number };
  end: { line: number; column: number };
}
interface FinalEntry {
  path: string;
  statementMap: Record<string, Position>;
  fnMap: Record<string, { name: string; decl: { line: number; column: number }; loc: Position }>;
  branchMap: Record<string, never>;
  s: Record<string, number>;
  f: Record<string, number>;
  b: Record<string, never>;
}
interface GuardedRun {
  exitCode: number;
  stdout: string;
  stderr: string;
}
type MetricName = "lines" | "statements" | "functions" | "branches";
const METRICS = ["lines", "statements", "functions", "branches"] as const satisfies readonly MetricName[];

function makeMetric(covered: number, total: number): MetricSnapshot {
  return { total, covered, skipped: 0, pct: istanbulPercent(covered, total) };
}

function makeFileEntry(pct: number, total = 100): FileEntry {
  const covered = Math.round((pct / 100) * total);
  return {
    lines: makeMetric(covered, total),
    statements: makeMetric(covered, total),
    functions: makeMetric(covered, total),
    branches: makeMetric(covered, total),
  };
}

function makeFinalEntry(absPath: string, coveredStmts: [number, number]): FinalEntry {
  const span = (line: number): Position => ({ start: { line, column: 0 }, end: { line, column: 10 } });
  return {
    path: absPath,
    statementMap: { "0": span(1), "1": span(2) },
    fnMap: { "0": { name: "fn", decl: { line: 1, column: 0 }, loc: { start: { line: 1, column: 0 }, end: { line: 2, column: 10 } } } },
    branchMap: {},
    s: { "0": coveredStmts[0], "1": coveredStmts[1] },
    f: { "0": coveredStmts[0] > 0 || coveredStmts[1] > 0 ? 1 : 0 },
    b: {},
  };
}

// The real files `coverage.include` matches on disk, so that a synthetic report
// is exactly as wide as the tree.
let onDiskFiles: string[] = [];
beforeAll(async () => {
  onDiskFiles = await listIncludedSourceFiles(REPO_ROOT);
});

const DEFAULT_ENTRY: Readonly<[number, number]> = [90, 20];
const FIXED_ENTRIES: Record<string, Readonly<[number, number]>> = {
  "durableObjects/CardReplayStore.ts": [95, 100],
  "durableObjects/cardReplay/balanceHandlers.ts": [98, 100],
  "boltCardHelper.ts": [96, 100],
  "utils/cmacScan.ts": [100, 100],
  "keygenerator.ts": [100, 100],
  "getUidConfig.ts": [97, 100],
  "middleware/operatorAuth.ts": [99, 100],
  "handlers/topupHandler.ts": [92, 100],
  "handlers/reportsHandler.ts": [0, 50],
};

function makeRepoReport(overrides: Record<string, FileEntry> = {}, omit: readonly string[] = []): Record<string, unknown> {
  const files: Record<string, FileEntry> = {};
  for (const rel of onDiskFiles) {
    if (COVERAGE_NO_EXECUTABLE_STATEMENTS.includes(rel) || omit.includes(rel)) continue;
    const [pct, total] = FIXED_ENTRIES[rel] ?? DEFAULT_ENTRY;
    files[rel] = makeFileEntry(pct, total);
  }
  Object.assign(files, overrides);

  const totals: Record<MetricName, { total: number; covered: number; skipped: number; pct: number }> = {
    lines: { total: 0, covered: 0, skipped: 0, pct: 0 },
    statements: { total: 0, covered: 0, skipped: 0, pct: 0 },
    functions: { total: 0, covered: 0, skipped: 0, pct: 0 },
    branches: { total: 0, covered: 0, skipped: 0, pct: 0 },
  };
  for (const entry of Object.values(files)) {
    for (const m of METRICS) {
      totals[m].total += entry[m].total;
      totals[m].covered += entry[m].covered;
    }
  }
  for (const m of METRICS) {
    totals[m].pct = istanbulPercent(totals[m].covered, totals[m].total);
  }

  const report: Record<string, unknown> = { total: totals };
  for (const [rel, entry] of Object.entries(files)) {
    report[path.join(REPO_ROOT, rel)] = entry;
  }
  return report;
}

// Every case in the three groups that start a child process (the network guard, the end-to-end CLI and the
// orchestration of scripts/coverage/run.mjs) starts node, which starts another node; one case does so four
// times in a row. Measured on an idle host: at most about half a second per case. The default of five seconds
// ran out on a loaded GitHub runner on 2026-12-12 (run 49014089620, job 150759990118, where importing the
// test files alone took 26 seconds). A budget of one minute cannot be used up by a slow runner, while a real
// hang is still reported within that minute.
const SPAWNED_PROCESS_TIMEOUT = { timeout: 60_000 };

function runRatchetCli(args: string[]): Promise<GuardedRun> {
  return runGuardedNodeAsync([RATCHET_CLI, ...args], { cwd: REPO_ROOT });
}

const AREA_TITLE = "  Critical areas, % covered: this run / baseline";

/** The block `formatAreaFigures` prints, read back into its cells. A column's cell ends where its label ends. */
function readAreaBlock(lines: string[]): { rows: { name: string; files: string; pairs: string[] }[] } {
  const at = lines.indexOf(AREA_TITLE);
  if (at === -1) throw new Error(`no area title in:\n${lines.join("\n")}`);
  const header = lines[at + 1] ?? "";
  const starts = METRICS.map((metric) => {
    const labelAt = header.indexOf(metric);
    return labelAt === -1 ? -1 : labelAt + metric.length - 15;
  });
  if (starts.some((start) => start < 0)) {
    throw new Error(`no area header under the title in:\n${lines.join("\n")}`);
  }
  const nameStart = header.indexOf("area");
  const filesStart = header.indexOf("files");
  const isRow = (row: string): boolean =>
    starts.every((start) => /^(-|\d+\.\d\d) \/ (-|\d+\.\d\d)$/.test(row.slice(start, start + 15).trim()));
  const rows: { name: string; files: string; pairs: string[] }[] = [];
  for (const row of lines.slice(at + 2)) {
    if (!isRow(row)) break;
    rows.push({
      name: row.slice(nameStart, filesStart - 2).trim(),
      files: row.slice(filesStart, starts[0]).trim(),
      pairs: starts.map((start) => row.slice(start, start + 15).trim()),
    });
  }
  return { rows };
}

const areaPair = (now: number | undefined, held: number | undefined): string =>
  `${now === undefined ? "-" : now.toFixed(2)} / ${held === undefined ? "-" : held.toFixed(2)}`;

describe("coverage ratchet core logic", () => {
  it("computes Istanbul-compatible truncated percentages", () => {
    expect(COVERAGE_METRICS).toEqual([...METRICS]);
    expect(istanbulPercent(0, 0)).toBe(100);
    expect(istanbulPercent(44, 45)).toBe(97.77);
    expect(istanbulPercent(1, 3)).toBe(33.33);
    expect(istanbulPercent(0, 50)).toBe(0);
    expect(istanbulPercent(50, 50)).toBe(100);
  });

  it("normalizes coverage-summary.json, maps critical areas, and lists zero-test files", () => {
    const report = normalizeCoverageData(makeRepoReport(), REPO_ROOT);
    const reportedCount = onDiskFiles.length - COVERAGE_NO_EXECUTABLE_STATEMENTS.length;
    expect(onDiskFiles.length).toBeGreaterThan(100);
    expect(report.fileList).toHaveLength(reportedCount);
    expect(report.fileList.every((f) => !f.startsWith("/") && !f.includes("\\"))).toBe(true);
    expect(report.zeroTestFiles).toEqual([{ file: "handlers/reportsHandler.ts", statements: 50, lines: 50 }]);
    expect(report.areas["durableObjects/CardReplayStore"]?.fileCount).toBe(1);
    expect(report.areas["keygenerator.ts"]?.fileCount).toBe(1);
    expect(report.areas.crypto?.fileCount).toBe(2);
    expect(report.areas["durableObjects/cardReplay"]?.fileCount).toBe(
      onDiskFiles.filter((f) => f.startsWith("durableObjects/cardReplay/")).length
    );
    expect(report.areas.middleware?.fileCount).toBe(onDiskFiles.filter((f) => f.startsWith("middleware/")).length);
    expect(report.areas["financial-handlers"]?.fileCount).toBe(8);
  });

  it("normalizes coverage-final.json directly", () => {
    const absA = path.join(REPO_ROOT, "keygenerator.ts");
    const absB = path.join(REPO_ROOT, "handlers/reportsHandler.ts");
    const report = normalizeCoverageData(
      {
        [absA]: makeFinalEntry(absA, [1, 0]),
        [absB]: makeFinalEntry(absB, [0, 0]),
      },
      REPO_ROOT
    );
    expect(report.files["keygenerator.ts"]?.statements.pct).toBe(50);
    expect(report.zeroTestFiles).toEqual([{ file: "handlers/reportsHandler.ts", statements: 2, lines: 2 }]);
  });

  it("refuses a report produced in another checkout instead of reporting every file as missing", () => {
    const foreign = path.join(tmpdir(), "some-other-checkout", "keygenerator.ts");
    expect(foreign.startsWith(REPO_ROOT)).toBe(false);
    const summary = makeRepoReport();
    summary[foreign] = makeFileEntry(50);
    expect(() => normalizeCoverageData(summary, REPO_ROOT)).toThrow(/produced in another checkout/);
    expect(() =>
      normalizeCoverageData({ [foreign]: makeFinalEntry(foreign, [1, 0]) }, REPO_ROOT)
    ).toThrow(/produced in another checkout/);
  });

  it("passes at exact tolerance boundary (0.10 pts) and fails at 0.11 pts drop", () => {
    const baseReport = normalizeCoverageData(makeRepoReport(), REPO_ROOT);

    const atBoundary = buildTierBaseline(baseReport);
    atBoundary.total.lines = Number((baseReport.total.lines + 0.1).toFixed(2));
    const okRes = evaluateTier({ tier: "unit", report: baseReport, baselineTier: atBoundary, tolerance: DEFAULT_TOLERANCE });
    expect(okRes.ok).toBe(true);

    const overBoundary = buildTierBaseline(baseReport);
    overBoundary.total.lines = Number((baseReport.total.lines + 0.11).toFixed(2));
    const failRes = evaluateTier({ tier: "unit", report: baseReport, baselineTier: overBoundary, tolerance: DEFAULT_TOLERANCE });
    expect(failRes.ok).toBe(false);
    expect(failRes.failures.some((f) => f.includes("total lines dropped"))).toBe(true);
  });

  it("reads per-scope tolerance from the baseline tier when no CLI override is given, and fails when a drop exceeds it", () => {
    const baseReport = normalizeCoverageData(makeRepoReport(), REPO_ROOT);
    const integrationBase = buildTierBaseline(baseReport, { tolerance: 0.5 });
    integrationBase.areas["financial-handlers"]!.branches = Number(
      (baseReport.areas["financial-handlers"]!.metrics.branches + 0.24).toFixed(2)
    );

    // Within per-scope tolerance (0.24 <= 0.50) -> PASS using baselineTier.tolerance.
    const within = evaluateTier({ tier: "integration", report: baseReport, baselineTier: integrationBase });
    expect(within.ok, within.failures.join("; ")).toBe(true);
    expect(within.tolerance).toBe(0.5);

    // Seeded drop larger than per-scope tolerance (0.51 > 0.50) -> FAIL.
    const over = structuredClone(integrationBase);
    over.areas["financial-handlers"]!.branches = Number(
      (baseReport.areas["financial-handlers"]!.metrics.branches + 0.51).toFixed(2)
    );
    const exceeded = evaluateTier({ tier: "integration", report: baseReport, baselineTier: over });
    expect(exceeded.ok).toBe(false);
    expect(exceeded.tolerance).toBe(0.5);
    expect(exceeded.failures.some((f) => f.includes('area "financial-handlers" branches dropped'))).toBe(true);

    // Explicit tolerance override still overrides baselineTier.tolerance.
    const overridden = evaluateTier({ tier: "integration", report: baseReport, baselineTier: integrationBase, tolerance: 0.1 });
    expect(overridden.ok).toBe(false);
    expect(overridden.tolerance).toBe(0.1);
  });

  it("fails when any financially or security-critical area drops below tolerance", () => {
    const baseReport = normalizeCoverageData(makeRepoReport(), REPO_ROOT);
    const baselineTier = buildTierBaseline(baseReport);
    const regressed = normalizeCoverageData(
      makeRepoReport({ "handlers/topupHandler.ts": makeFileEntry(90) }),
      REPO_ROOT
    );
    const res = evaluateTier({ tier: "unit", report: regressed, baselineTier, tolerance: DEFAULT_TOLERANCE });
    expect(res.ok).toBe(false);
    expect(res.failures.some((f) => f.includes('area "financial-handlers"'))).toBe(true);
  });

  it("lists each critical area's four figures with the baseline's beside them, in one order and at fixed columns", () => {
    const baseline = buildTierBaseline(normalizeCoverageData(makeRepoReport(), REPO_ROOT), { tolerance: 0.5 });
    const regressed = normalizeCoverageData(
      makeRepoReport({ "middleware/operatorAuth.ts": makeFileEntry(90) }),
      REPO_ROOT
    );
    const nothing = { total: 0, covered: 0 };
    // An area the baseline holds and the definitions no longer name, under a name longer than any defined one;
    // and one it holds with no file.
    const retired = "retired-area-with-a-name-longer-than-any-area-defined";
    baseline.areas[retired] = {
      fileCount: 1,
      lines: 50,
      statements: 50,
      functions: 50,
      branches: 50,
      counts: { lines: 10, statements: 10, functions: 1, branches: 4 },
    };
    baseline.areas["held-but-empty"] = {
      fileCount: 0,
      lines: 100,
      statements: 100,
      functions: 100,
      branches: 100,
      counts: { lines: 0, statements: 0, functions: 0, branches: 0 },
    };
    regressed.areas.crypto = {
      fileCount: 0,
      files: [],
      metrics: { lines: 100, statements: 100, functions: 100, branches: 100 },
      counts: { lines: nothing, statements: nothing, functions: nothing, branches: nothing },
    };

    const lines = formatAreaFigures(regressed, baseline);
    expect(lines[0]).toBe(AREA_TITLE);
    const { rows } = readAreaBlock(lines);

    // The first row is every file the scope holds: the figures of the verdict line, with the baseline's beside them.
    expect(rows[0]).toEqual({
      name: "all files",
      files: String(regressed.fileList.length),
      pairs: METRICS.map((metric) => areaPair(regressed.total[metric], baseline.total[metric])),
    });

    const names = [...CRITICAL_AREAS.map((area) => area.name), retired, "held-but-empty"];
    expect(rows.slice(1).map((row) => row.name)).toEqual(names);
    for (const [i, name] of names.entries()) {
      const measured = regressed.areas[name];
      const held = baseline.areas[name]!;
      // An area with no file has no figure, on either side.
      const emptyNow = measured === undefined || measured.fileCount === 0;
      const emptyHeld = held.fileCount === 0;
      expect(rows[i + 1]!.files, name).toBe(measured ? String(measured.fileCount) : "-");
      expect(rows[i + 1]!.pairs, name).toEqual(
        METRICS.map((metric) => areaPair(emptyNow ? undefined : measured!.metrics[metric], emptyHeld ? undefined : held[metric]))
      );
    }

    // The drop shows on its row: the middleware area measures lower than the baseline holds it.
    const middleware = rows[1 + names.indexOf("middleware")]!;
    expect(middleware.pairs).toEqual(
      METRICS.map((metric) => areaPair(regressed.areas.middleware!.metrics[metric], baseline.areas.middleware![metric]))
    );
    expect(regressed.areas.middleware!.metrics.lines).toBeLessThan(baseline.areas.middleware!.lines);
    expect(rows[1 + names.indexOf("crypto")]!.pairs).toEqual(METRICS.map((metric) => areaPair(undefined, baseline.areas.crypto![metric])));
    expect(rows[1 + names.indexOf("held-but-empty")]!.pairs).toEqual(METRICS.map(() => "- / -"));

    // Every cell is one width and right-aligned, its label included, whatever name a row carries.
    const header = lines[1]!;
    const starts = METRICS.map((metric) => header.indexOf(metric) + metric.length - 15);
    for (const [i, metric] of METRICS.entries()) {
      expect(header.slice(starts[i], starts[i]! + 15), `${metric}: the label ends where the cell ends`).toBe(metric.padStart(15));
      for (const row of lines.slice(2)) {
        expect(row.slice(starts[i]! - 2, starts[i]), `${metric}: two spaces before the cell`).toBe("  ");
        const cell = i < METRICS.length - 1 ? row.slice(starts[i], starts[i]! + 15) : row.slice(starts[i]).trimEnd();
        expect(cell.trimStart(), `${metric}: the cell is right-aligned`).toBe(cell.trim());
      }
    }

    // Without a baseline every held figure is a dash.
    const bare = readAreaBlock(formatAreaFigures(regressed));
    expect(bare.rows).toHaveLength(1 + CRITICAL_AREAS.length);
    expect(bare.rows.every((row) => row.pairs.every((pair) => pair.endsWith(" / -")))).toBe(true);
  });

  it("fails when a source file present in the baseline disappears from the report", () => {
    const baseReport = normalizeCoverageData(makeRepoReport(), REPO_ROOT);
    const baselineTier = buildTierBaseline(baseReport);
    const smallerReport = normalizeCoverageData(makeRepoReport({}, ["getUidConfig.ts"]), REPO_ROOT);
    const res = evaluateTier({ tier: "unit", report: smallerReport, baselineTier, tolerance: DEFAULT_TOLERANCE });
    expect(res.ok).toBe(false);
    expect(res.missingFiles).toEqual(["getUidConfig.ts"]);
    expect(res.failures.some((f) => f.includes("source file disappeared from coverage report: getUidConfig.ts"))).toBe(true);
    expect(res.failures.some((f) => f.includes('critical area "getUidConfig.ts" matched 0 files'))).toBe(true);
  });

  it("fails when scope or area metric denominators shrink without a file leaving the report", () => {
    const baseReport = normalizeCoverageData(makeRepoReport(), REPO_ROOT);
    const baselineTier = buildTierBaseline(baseReport);

    // Drop uncovered statements from a critical-area file (raising its pct from 95% to 100%).
    const shrunkCritical = normalizeCoverageData(
      makeRepoReport({
        "durableObjects/CardReplayStore.ts": {
          lines: makeMetric(95, 95),
          statements: makeMetric(95, 95),
          functions: makeMetric(95, 95),
          branches: makeMetric(95, 95),
        },
      }),
      REPO_ROOT
    );
    const critRes = evaluateTier({ tier: "merged", report: shrunkCritical, baselineTier, tolerance: DEFAULT_TOLERANCE });
    expect(critRes.ok).toBe(false);
    expect(critRes.failures.some((f) => f.includes("total statements count shrank"))).toBe(true);
    expect(critRes.failures.some((f) => f.includes('area "durableObjects/CardReplayStore" statements count shrank'))).toBe(true);

    // Drop all uncovered statements from a non-critical zero-test file (raising overall pct).
    const shrunkNonCritical = normalizeCoverageData(
      makeRepoReport({
        "handlers/reportsHandler.ts": {
          lines: makeMetric(0, 0),
          statements: makeMetric(0, 0),
          functions: makeMetric(0, 0),
          branches: makeMetric(0, 0),
        },
      }),
      REPO_ROOT
    );
    const nonCritRes = evaluateTier({ tier: "merged", report: shrunkNonCritical, baselineTier, tolerance: DEFAULT_TOLERANCE });
    expect(nonCritRes.ok).toBe(false);
    expect(nonCritRes.failures.some((f) => f.includes("total statements count shrank"))).toBe(true);

    // Growing denominators with steady/higher coverage still passes.
    const grown = normalizeCoverageData(
      makeRepoReport({
        "durableObjects/CardReplayStore.ts": makeFileEntry(96, 110),
      }),
      REPO_ROOT
    );
    const grownRes = evaluateTier({ tier: "merged", report: grown, baselineTier, tolerance: DEFAULT_TOLERANCE });
    expect(grownRes.ok, grownRes.failures.join("; ")).toBe(true);
  });

  it("fails merged scope when a new source file not in the baseline has zero test coverage, and allows a tested new file", () => {
    const baseReport = normalizeCoverageData(makeRepoReport(), REPO_ROOT);
    const baselineTier = buildTierBaseline(baseReport);

    // 2 statements (tiny enough not to trip the 0.10 percentage tolerance on its own).
    const withUntested = normalizeCoverageData(
      makeRepoReport({
        "handlers/newUntestedFeature.ts": {
          lines: makeMetric(0, 2),
          statements: makeMetric(0, 2),
          functions: makeMetric(0, 1),
          branches: makeMetric(0, 0),
        },
      }),
      REPO_ROOT
    );
    const mergedUntested = evaluateTier({ tier: "merged", report: withUntested, baselineTier, tolerance: DEFAULT_TOLERANCE });
    expect(mergedUntested.ok).toBe(false);
    expect(mergedUntested.newFiles).toEqual(["handlers/newUntestedFeature.ts"]);
    expect(mergedUntested.failures.some((f) => f.includes("new source file has zero test coverage: handlers/newUntestedFeature.ts"))).toBe(true);

    // Single non-merged tier (e.g. do) does not fail a new file that may be tested in another tier.
    const doUntested = evaluateTier({ tier: "do", report: withUntested, baselineTier, tolerance: DEFAULT_TOLERANCE });
    expect(doUntested.ok, doUntested.failures.join("; ")).toBe(true);

    // A new source file with tests in merged scope passes.
    const withTested = normalizeCoverageData(
      makeRepoReport({
        "handlers/newTestedFeature.ts": {
          lines: makeMetric(2, 2),
          statements: makeMetric(2, 2),
          functions: makeMetric(1, 1),
          branches: makeMetric(0, 0),
        },
      }),
      REPO_ROOT
    );
    const mergedTested = evaluateTier({ tier: "merged", report: withTested, baselineTier, tolerance: DEFAULT_TOLERANCE });
    expect(mergedTested.ok, mergedTested.failures.join("; ")).toBe(true);
    expect(mergedTested.newFiles).toEqual(["handlers/newTestedFeature.ts"]);
  });

  it("fails closed on malformed baseline tiers", () => {
    const report = normalizeCoverageData(makeRepoReport(), REPO_ROOT);
    const good = buildTierBaseline(report);
    expect(validateBaselineTier("unit", good)).toEqual([]);

    const missing = evaluateTier({ tier: "unit", report, baselineTier: undefined, tolerance: DEFAULT_TOLERANCE });
    expect(missing.ok).toBe(false);
    expect(missing.failures).toEqual(['baseline missing tier "unit"']);

    const emptyFiles = evaluateTier({
      tier: "unit",
      report,
      baselineTier: { ...good, files: [] },
      tolerance: DEFAULT_TOLERANCE,
    });
    expect(emptyFiles.ok).toBe(false);
    expect(emptyFiles.failures).toContain('baseline tier "unit" missing non-empty files list');

    const notAnObject = evaluateTier({ tier: "unit", report, baselineTier: [] as unknown as typeof good, tolerance: DEFAULT_TOLERANCE });
    expect(notAnObject.ok).toBe(false);
  });

  it("rejects empty reports and invalid tolerance values", () => {
    expect(() => normalizeCoverageData({}, REPO_ROOT)).toThrow(/zero files/i);
    expect(() => normalizeCoverageData({ "a.ts": { nonsense: true } }, REPO_ROOT)).toThrow(/Unrecognized coverage report entry/);
    const report = normalizeCoverageData(makeRepoReport(), REPO_ROOT);
    const baselineTier = buildTierBaseline(report);
    expect(() => evaluateTier({ tier: "unit", report, baselineTier, tolerance: -0.1 })).toThrow(/Invalid tolerance/i);
    expect(() => parseCliArgs(["--tolerance", "-1"])).toThrow(/Invalid --tolerance/i);
    expect(() => parseCliArgs(["--tolerance", "abc"])).toThrow(/Invalid --tolerance/i);
    expect(() => parseCliArgs(["--tier", "bogus"])).toThrow(/Invalid --tier/i);
    expect(() => parseCliArgs(["--report", "x.json", "--tier", "all"])).toThrow(/--report cannot be combined/);
    expect(() => parseCliArgs(["--nonsense"])).toThrow(/Unknown argument/);
  });

  it("parses CLI arguments with safe defaults", () => {
    const defaults = parseCliArgs([]);
    expect(defaults.tier).toBe("unit");
    expect(defaults.tolerance).toBeNull();
    expect(defaults.updateBaseline).toBe(false);

    const explicit = parseCliArgs([
      "--tier",
      "integration",
      "--tolerance",
      "0.25",
      "--update-baseline",
      "--report",
      "reports/integration.json",
    ]);
    expect(explicit.tier).toBe("integration");
    expect(explicit.tolerance).toBe(0.25);
    expect(explicit.updateBaseline).toBe(true);
    expect(explicit.reportPath).toBe(path.resolve("reports/integration.json"));
  });

  it("formats zero-test files section and baseline diffs clearly", () => {
    const formatted = formatZeroTestFiles([{ file: "handlers/reportsHandler.ts", statements: 59, lines: 57 }], "merged");
    expect(formatted).toContain("Source files with zero tests (merged): 1");
    expect(formatted).toContain("handlers/reportsHandler.ts (0/59 statements, 0/57 lines)");
    expect(formatZeroTestFiles([], "merged")).toContain("(none)");

    const oldTier = buildTierBaseline(normalizeCoverageData(makeRepoReport(), REPO_ROOT));
    const newTier = buildTierBaseline(
      normalizeCoverageData(makeRepoReport({ "handlers/topupHandler.ts": makeFileEntry(95) }), REPO_ROOT)
    );
    const diff = diffTierBaseline("unit", oldTier, newTier).join("\n");
    expect(diff).toContain("[unit] baseline diff:");
    expect(diff).toContain("area financial-handlers.lines: 90.83% -> 92.08% (+1.25)");

    const unchanged = diffTierBaseline("unit", oldTier, structuredClone(oldTier)).join("\n");
    expect(unchanged).toContain("(no changes)");
  });
});

describe("coverage.include inventory (never silently narrower)", () => {
  it("accepts only the documented no-executable-statement files as absent from a report", () => {
    const report = normalizeCoverageData(makeRepoReport(), REPO_ROOT);
    const inventory = evaluateSourceFileInventory({
      onDisk: onDiskFiles,
      report,
      noExecutableStatements: COVERAGE_NO_EXECUTABLE_STATEMENTS,
    });
    expect(inventory).toEqual({
      missingFromReport: [],
      expectedAbsent: ["cryptoutils.ts", "replayProtection.ts"],
      notOnDisk: [],
      staleNoExecutable: [],
    });
  });

  it("reports a matched-on-disk file the report does not carry, and report entries nothing on disk matches", () => {
    const report = normalizeCoverageData(makeRepoReport({}, ["handlers/topupHandler.ts"]), REPO_ROOT);

    const undocumented = evaluateSourceFileInventory({ onDisk: onDiskFiles, report, noExecutableStatements: [] });
    expect(undocumented.missingFromReport).toEqual(["cryptoutils.ts", "handlers/topupHandler.ts", "replayProtection.ts"]);
    expect(undocumented.expectedAbsent).toEqual([]);

    const documented = evaluateSourceFileInventory({
      onDisk: onDiskFiles,
      report,
      noExecutableStatements: COVERAGE_NO_EXECUTABLE_STATEMENTS,
    });
    expect(documented.missingFromReport).toEqual(["handlers/topupHandler.ts"]);
    expect(documented.expectedAbsent).toEqual(["cryptoutils.ts", "replayProtection.ts"]);

    const narrowDisk = evaluateSourceFileInventory({ onDisk: ["index.ts"], report, noExecutableStatements: [] });
    expect(narrowDisk.notOnDisk).toEqual(report.fileList.filter((f) => f !== "index.ts"));
  });

  it("flags allow-list entries that coverage.include no longer matches on disk", () => {
    const report = normalizeCoverageData(makeRepoReport(), REPO_ROOT);
    const inventory = evaluateSourceFileInventory({
      onDisk: onDiskFiles.filter((f) => f !== "replayProtection.ts"),
      report,
      noExecutableStatements: COVERAGE_NO_EXECUTABLE_STATEMENTS,
    });
    expect(inventory.missingFromReport).toEqual([]);
    expect(inventory.expectedAbsent).toEqual(["cryptoutils.ts"]);
    expect(inventory.staleNoExecutable).toEqual(["replayProtection.ts"]);
  });
});

describe("coverage cross-tier merge", () => {
  it("merges compatible coverage-final.json maps without mutating inputs and emits HTML + JSON", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "bcw-cov-merge-"));
    try {
      const absA = path.join(REPO_ROOT, "keygenerator.ts");
      const absB = path.join(REPO_ROOT, "handlers/reportsHandler.ts");
      mkdirSync(path.join(tmp, "unit"), { recursive: true });
      mkdirSync(path.join(tmp, "do"), { recursive: true });
      const unitEntry = makeFinalEntry(absA, [1, 0]);
      const unitReport = { [absA]: unitEntry, [absB]: makeFinalEntry(absB, [0, 0]) };
      const unitJson = JSON.stringify(unitReport);
      writeFileSync(path.join(tmp, "unit", "coverage-final.json"), unitJson);
      writeFileSync(
        path.join(tmp, "do", "coverage-final.json"),
        JSON.stringify({ [absA]: makeFinalEntry(absA, [0, 1]), [absB]: makeFinalEntry(absB, [0, 0]) })
      );

      const outDir = path.join(tmp, "merged");
      const result = mergeCoverageTiers({ coverageDir: tmp, tiers: ["unit", "do"], outDir, rootDir: REPO_ROOT, printSummary: false });

      expect(result.fileCount).toBe(2);
      expect(result.summary.statements.covered).toBe(2);
      expect(result.summary.statements.total).toBe(4);
      expect(JSON.stringify(unitReport)).toBe(unitJson);
      expect(existsSync(path.join(outDir, "coverage-final.json"))).toBe(true);
      expect(existsSync(path.join(outDir, "coverage-summary.json"))).toBe(true);
      expect(existsSync(path.join(outDir, "index.html"))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses to merge incompatible statementMap structures", () => {
    const absA = path.join(REPO_ROOT, "keygenerator.ts");
    const unitEntry = makeFinalEntry(absA, [1, 0]);
    const doEntry = makeFinalEntry(absA, [0, 1]);
    doEntry.statementMap["0"]!.end.column = 99;

    const compat = checkMapCompatibility({ unit: { [absA]: unitEntry }, do: { [absA]: doEntry } }, REPO_ROOT);
    expect(compat.compatible).toBe(false);
    expect(compat.issues[0]).toContain("statementMap mismatch");

    const missingFile = checkMapCompatibility(
      { unit: { [absA]: unitEntry }, do: { [path.join(REPO_ROOT, "index.ts")]: doEntry } },
      REPO_ROOT
    );
    expect(missingFile.compatible).toBe(false);
    expect(missingFile.issues).toEqual([
      "file keygenerator.ts present in unit but missing in do",
      "file index.ts present in do but missing in unit",
    ]);
  });

  it("throws from mergeCoverageTiers and writes nothing when tier maps are incompatible", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "bcw-cov-merge-incompat-"));
    try {
      const absA = path.join(REPO_ROOT, "keygenerator.ts");
      const unitEntry = makeFinalEntry(absA, [1, 0]);
      const doEntry = makeFinalEntry(absA, [0, 1]);
      doEntry.statementMap["0"]!.end.column = 99;

      mkdirSync(path.join(tmp, "unit"), { recursive: true });
      mkdirSync(path.join(tmp, "do"), { recursive: true });
      writeFileSync(path.join(tmp, "unit", "coverage-final.json"), JSON.stringify({ [absA]: unitEntry }));
      writeFileSync(path.join(tmp, "do", "coverage-final.json"), JSON.stringify({ [absA]: doEntry }));

      const outDir = path.join(tmp, "merged");
      expect(() =>
        mergeCoverageTiers({ coverageDir: tmp, tiers: ["unit", "do"], outDir, rootDir: REPO_ROOT, printSummary: false })
      ).toThrow(/Cannot merge coverage across tiers/);
      expect(existsSync(outDir)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

interface LoopbackEndpoint {
  port: number;
  close: () => Promise<void>;
}

// A loopback TCP endpoint this process serves; a child that reaches it
// receives PAYLOAD, which proves a real network call was possible.
const PAYLOAD = "loopback-endpoint-reached";

async function listenOnLoopback(): Promise<LoopbackEndpoint> {
  const server: Server = createServer((socket) => {
    socket.setEncoding("utf8");
    socket.end(PAYLOAD);
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const chosen = typeof addr === "object" && addr ? addr.port : 0;
      if (chosen > 0) resolve(chosen);
      else reject(new Error("loopback listener returned no port"));
    });
  });
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const CONNECT_SCRIPT = [
  'const net = require("node:net");',
  'const sock = net.connect(Number(process.argv[process.argv.length - 1]), "127.0.0.1");',
  'sock.setEncoding("utf8");',
  'let out = "";',
  'sock.on("data", (d) => { out += d; });',
  'sock.on("end", () => { process.stdout.write(out); });',
  'sock.on("error", (e) => { process.stderr.write(String(e && e.code)); process.exit(3); });',
].join("\n");

const SOCKET_CONNECT_SCRIPT = [
  'const net = require("node:net");',
  'const sock = new net.Socket();',
  'sock.connect(Number(process.argv[process.argv.length - 1]), "127.0.0.1");',
  'sock.setEncoding("utf8");',
  'let out = "";',
  'sock.on("data", (d) => { out += d; });',
  'sock.on("end", () => { process.stdout.write(out); });',
  'sock.on("error", (e) => { process.stderr.write(String(e && e.code)); process.exit(3); });',
].join("\n");

const UDP_SEND_SCRIPT = [
  'const dgram = require("node:dgram");',
  'const sock = dgram.createSocket("udp4");',
  'sock.send("udp-ping", Number(process.argv[process.argv.length - 1]), "127.0.0.1", (err) => {',
  '  sock.close();',
  '  if (err) { process.stderr.write(String(err)); process.exit(3); }',
  '});',
].join("\n");

// The probe uses a name under the reserved `.invalid` top-level domain (RFC
// 2606: guaranteed not to resolve) and points the resolver-based calls at a
// closed loopback port, so that even a deleted guard could only emit a
// lookup that can never reach a real host.
const DNS_PROBE_SCRIPT = [
  'const dns = require("node:dns");',
  'const name = "bcw-probe.invalid";',
  'dns.setServers(["127.0.0.1:1"]);',
  'const callbackResolver = new dns.Resolver();',
  'callbackResolver.setServers(["127.0.0.1:1"]);',
  'const promiseResolver = new dns.promises.Resolver();',
  'promiseResolver.setServers(["127.0.0.1:1"]);',
  'const checks = [',
  '  () => new Promise((resolve) => dns.lookup(name, () => resolve())),',
  '  () => new Promise((resolve) => dns.resolve(name, () => resolve())),',
  '  () => dns.promises.lookup(name),',
  '  () => dns.promises.resolve4(name),',
  '  () => new Promise((resolve) => callbackResolver.resolve4(name, () => resolve())),',
  '  () => promiseResolver.resolve4(name),',
  '];',
  '(async () => {',
  '  for (const fn of checks) {',
  '    try {',
  '      await fn();',
  '      process.stderr.write("DNS_CALL_NOT_BLOCKED\\n");',
  '      process.exit(2);',
  '    } catch (err) {',
  '      const msg = String(err && err.message || err);',
  '      if (!msg.includes("BCW_TEST_NETWORK_GUARD")) {',
  '        process.stderr.write("UNEXPECTED_ERR:" + msg + "\\n");',
  '        process.exit(3);',
  '      }',
  '    }',
  '  }',
  '  process.stdout.write("ALL_DNS_BLOCKED:BCW_TEST_NETWORK_GUARD");',
  '})();',
].join("\n");

async function listenOnUdpLoopback(): Promise<{ port: number; received: string[]; close: () => Promise<void> }> {
  const sock = createUdpSocket("udp4");
  const received: string[] = [];
  sock.on("message", (msg) => {
    received.push(msg.toString("utf8"));
  });
  const port = await new Promise<number>((resolve, reject) => {
    sock.on("error", reject);
    sock.bind(0, "127.0.0.1", () => {
      resolve(sock.address().port);
    });
  });
  return {
    port,
    received,
    close: () => new Promise<void>((resolve) => sock.close(() => resolve())),
  };
}

describe.concurrent("network guard used by every spawned process in these tests", SPAWNED_PROCESS_TIMEOUT, () => {
  it("makes a real network call impossible, and the guard is the reason it fails", async () => {
    const endpoint = await listenOnLoopback();
    try {
      const open = await runGuardedNodeAsync(["-e", CONNECT_SCRIPT, "--", String(endpoint.port)], { guard: false });
      expect(open.exitCode, open.stderr).toBe(0);
      expect(open.stdout).toBe(PAYLOAD);

      const guarded = await runGuardedNodeAsync(["-e", CONNECT_SCRIPT, "--", String(endpoint.port)]);
      expect(guarded.exitCode).not.toBe(0);
      expect(guarded.stderr).toContain(GUARD_MARKER);
    } finally {
      await endpoint.close();
    }
  });

  it("blocks TCP, UDP (dgram), and DNS resolvers via the preload guard alone (without a network namespace)", async () => {
    const [tcpEndpoint, udpEndpoint] = await Promise.all([listenOnLoopback(), listenOnUdpLoopback()]);
    try {
      const udpOpen = await runGuardedNodeAsync(["-e", UDP_SEND_SCRIPT, "--", String(udpEndpoint.port)], { guard: false });
      expect(udpOpen.exitCode, udpOpen.stderr).toBe(0);
      await new Promise((r) => setTimeout(r, 30));
      expect(udpEndpoint.received).toEqual(["udp-ping"]);
      udpEndpoint.received.length = 0;

      const [tcpConnect, tcpSocketConnect, udpGuarded, dnsGuarded] = await Promise.all([
        runGuardedNodeAsync(["-e", CONNECT_SCRIPT, "--", String(tcpEndpoint.port)], { namespace: false }),
        runGuardedNodeAsync(["-e", SOCKET_CONNECT_SCRIPT, "--", String(tcpEndpoint.port)], { namespace: false }),
        runGuardedNodeAsync(["-e", UDP_SEND_SCRIPT, "--", String(udpEndpoint.port)], { namespace: false }),
        runGuardedNodeAsync(["-e", DNS_PROBE_SCRIPT], { namespace: false }),
      ]);

      expect(tcpConnect.exitCode).not.toBe(0);
      expect(tcpConnect.stderr).toContain(GUARD_MARKER);
      expect(tcpConnect.stdout).not.toContain(PAYLOAD);

      expect(tcpSocketConnect.exitCode).not.toBe(0);
      expect(tcpSocketConnect.stderr).toContain(GUARD_MARKER);
      expect(tcpSocketConnect.stdout).not.toContain(PAYLOAD);

      expect(udpGuarded.exitCode).not.toBe(0);
      expect(udpGuarded.stderr).toContain(GUARD_MARKER);
      expect(udpEndpoint.received).toEqual([]);

      expect(dnsGuarded.exitCode, dnsGuarded.stderr).toBe(0);
      expect(dnsGuarded.stdout).toContain(GUARD_MARKER);
    } finally {
      await Promise.all([tcpEndpoint.close(), udpEndpoint.close()]);
    }
  });

  // The preload guard is inherited through NODE_OPTIONS, so a child that
  // clears it for its own child escapes the preload. Where the host has
  // unprivileged network namespaces the namespace still closes the network.
  // Where it has none (the GitHub-hosted runner) the preload is the only
  // layer, and the test asserts that limit instead of skipping: CI fails on
  // every skipped test outside scripts/ci/skip-allowlist.json.
  it("closes the network for a grandchild that strips the preload where the host has network namespaces, and shows the limit where it has none", async () => {
    const endpoint = await listenOnLoopback();
    try {
      const bypass = [
        'const { spawnSync } = require("node:child_process");',
        'const env = { ...process.env, NODE_OPTIONS: "" };',
        'const r = spawnSync(process.execPath, ["-e", CONNECT_SOURCE, "--", PORT_SOURCE], { env, encoding: "utf8" });',
        "process.stdout.write(r.stdout);",
        "process.stderr.write(r.stderr);",
        "process.exit(r.status);",
      ]
        .join("\n")
        .replace("CONNECT_SOURCE", JSON.stringify(CONNECT_SCRIPT))
        .replace("PORT_SOURCE", JSON.stringify(String(endpoint.port)));
      const res = await runGuardedNodeAsync(["-e", bypass, "--", String(endpoint.port)]);
      expect(res.stderr, "the preload was not actually bypassed").not.toContain(GUARD_MARKER);
      if (HAS_UNSHARE_NET) {
        expect(res.exitCode, `grandchild reached the endpoint: ${res.stdout}`).not.toBe(0);
        expect(res.stdout).not.toContain(PAYLOAD);
      } else {
        expect(res.exitCode, `with the preload stripped and no namespace, the endpoint should be reached: ${res.stderr}`).toBe(0);
        expect(res.stdout).toBe(PAYLOAD);
      }
    } finally {
      await endpoint.close();
    }
  });
});

describe.concurrent("coverage ratchet CLI end-to-end", SPAWNED_PROCESS_TIMEOUT, () => {
  it("supports --update-baseline, a passing check, a below-baseline failure, and a missing-file failure", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "bcw-cov-cli-"));
    try {
      // One report directory per scenario, so that the checks which depend on
      // the written baseline can run at the same time.
      const passing = path.join(tmp, "pass");
      const dropped = path.join(tmp, "drop");
      const missing = path.join(tmp, "missing");
      const baselinePath = path.join(tmp, "baseline.json");
      const reports: [string, Record<string, unknown>][] = [
        [passing, makeRepoReport()],
        [dropped, makeRepoReport({ "middleware/operatorAuth.ts": makeFileEntry(90) })],
        [missing, makeRepoReport({}, ["keygenerator.ts"])],
      ];
      for (const [dir, report] of reports) {
        mkdirSync(path.join(dir, "unit"), { recursive: true });
        writeFileSync(path.join(dir, "unit", "coverage-summary.json"), JSON.stringify(report, null, 2));
      }

      const upd = await runRatchetCli([
        "--tier",
        "unit",
        "--coverage-dir",
        passing,
        "--baseline",
        baselinePath,
        "--update-baseline",
      ]);
      expect(upd.exitCode, upd.stderr).toBe(0);
      expect(upd.stdout).toContain("[unit] baseline diff:");
      expect(upd.stdout).toContain("Source files with zero tests (unit): 1");
      expect(upd.stdout).toContain("no executable statement (no report entry): 2");
      expect(existsSync(baselinePath)).toBe(true);

      const [pass, failDrop, failMissing] = await Promise.all([
        runRatchetCli(["--tier", "unit", "--coverage-dir", passing, "--baseline", baselinePath]),
        runRatchetCli(["--tier", "unit", "--coverage-dir", dropped, "--baseline", baselinePath]),
        runRatchetCli(["--tier", "unit", "--coverage-dir", missing, "--baseline", baselinePath]),
      ]);
      expect(pass.exitCode, pass.stderr).toBe(0);
      expect(pass.stdout).toContain("[coverage-ratchet:unit] PASS");
      expect(pass.stdout).toContain("handlers/reportsHandler.ts");

      expect(failDrop.exitCode).toBe(1);
      expect(failDrop.stderr).toContain('area "middleware"');

      expect(failMissing.exitCode).toBe(1);
      expect(failMissing.stderr).toContain("source file disappeared from coverage report: keygenerator.ts");
      expect(failMissing.stderr).toContain(
        "source file matched by coverage.include but missing from report: keygenerator.ts"
      );

      const logs: string[] = [];
      const errors: string[] = [];
      const inProcess = await runRatchet({
        tier: "unit",
        coverageDir: missing,
        baselinePath,
        rootDir: REPO_ROOT,
        log: (m: string) => logs.push(m),
        logError: (m: string) => errors.push(m),
      });
      expect(inProcess.ok).toBe(false);
      expect(errors.length).toBeGreaterThan(0);
      expect(logs.join("\n")).toContain("[coverage-ratchet:unit] FAIL");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prints the area figures under each scope's verdict, in the CLI and in process, on a pass and on a fail", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "bcw-cov-area-print-"));
    try {
      const passing = path.join(tmp, "pass");
      const dropped = path.join(tmp, "drop");
      const baselinePath = path.join(tmp, "baseline.json");
      const droppedSummary = makeRepoReport({ "middleware/operatorAuth.ts": makeFileEntry(90) });
      const reports: [string, Record<string, unknown>][] = [
        [passing, makeRepoReport()],
        [dropped, droppedSummary],
      ];
      for (const [dir, summary] of reports) {
        mkdirSync(path.join(dir, "unit"), { recursive: true });
        writeFileSync(path.join(dir, "unit", "coverage-summary.json"), JSON.stringify(summary));
      }
      const upd = await runRatchetCli([
        "--tier",
        "unit",
        "--coverage-dir",
        passing,
        "--baseline",
        baselinePath,
        "--update-baseline",
      ]);
      expect(upd.exitCode, upd.stderr).toBe(0);

      const measured = normalizeCoverageData(droppedSummary, REPO_ROOT);
      const held = buildTierBaseline(normalizeCoverageData(makeRepoReport(), REPO_ROOT));
      const middlewarePairs = METRICS.map((metric) =>
        areaPair(measured.areas.middleware!.metrics[metric], held.areas.middleware![metric])
      );
      const names = ["all files", ...CRITICAL_AREAS.map((area) => area.name)];
      const rowsByName = (lines: string[]) => new Map(readAreaBlock(lines).rows.map((row) => [row.name, row]));

      // In process, with both streams in one order.
      const logs: string[] = [];
      const errors: string[] = [];
      const order: string[] = [];
      const inProcess = await runRatchet({
        tier: "unit",
        coverageDir: dropped,
        baselinePath,
        rootDir: REPO_ROOT,
        log: (m: string) => {
          logs.push(m);
          order.push(m);
        },
        logError: (m: string) => {
          errors.push(m);
          order.push(m);
        },
      });
      expect(inProcess.ok).toBe(false);
      expect(errors.some((e) => e.includes('area "middleware"'))).toBe(true);
      const verdict = logs.findIndex((line) => line.startsWith("[coverage-ratchet:unit] FAIL"));
      expect(logs[verdict + 1]).toBe(AREA_TITLE);
      expect([...rowsByName(logs).keys()]).toEqual(names);
      expect(rowsByName(logs).get("middleware")?.pairs).toEqual(middlewarePairs);
      expect(rowsByName(logs).get("all files")?.files).toBe(String(measured.fileList.length));
      // A failing scope says why first: its FAIL lines stand between the verdict and the block.
      const verdictAt = order.findIndex((line) => line.startsWith("[coverage-ratchet:unit] FAIL"));
      const titleAt = order.indexOf(AREA_TITLE);
      expect(titleAt).toBeGreaterThan(verdictAt + 1);
      expect(order.slice(verdictAt + 1, titleAt).every((line) => line.startsWith("  FAIL: "))).toBe(true);

      const [pass, fail] = await Promise.all([
        runRatchetCli(["--tier", "unit", "--coverage-dir", passing, "--baseline", baselinePath]),
        runRatchetCli(["--tier", "unit", "--coverage-dir", dropped, "--baseline", baselinePath]),
      ]);
      expect(pass.exitCode, pass.stderr).toBe(0);
      const passLines = pass.stdout.split("\n");
      expect(passLines[passLines.findIndex((line) => line.startsWith("[coverage-ratchet:unit] PASS")) + 1]).toBe(AREA_TITLE);
      expect([...rowsByName(passLines).keys()]).toEqual(names);
      expect(
        [...rowsByName(passLines).values()].every((row) => row.pairs.every((pair) => pair.split(" / ")[0] === pair.split(" / ")[1]))
      ).toBe(true);

      expect(fail.exitCode).toBe(1);
      const failLines = fail.stdout.split("\n");
      expect(failLines[failLines.findIndex((line) => line.startsWith("[coverage-ratchet:unit] FAIL")) + 1]).toBe(AREA_TITLE);
      expect(rowsByName(failLines).get("middleware")?.pairs).toEqual(middlewarePairs);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prints each scope's own area figures under its own verdict when all four scopes are checked", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "bcw-cov-area-scopes-"));
    try {
      const scopes = ["unit", "do", "integration", "merged"] as const;
      // Each scope measures another file lower, so that no two show the same figures.
      const summaries = {
        unit: makeRepoReport(),
        do: makeRepoReport({ "middleware/operatorAuth.ts": makeFileEntry(90) }),
        integration: makeRepoReport({ "getUidConfig.ts": makeFileEntry(80) }),
        merged: makeRepoReport({ "keygenerator.ts": makeFileEntry(70) }),
      };
      const reports = path.join(tmp, "reports");
      for (const scope of scopes) {
        mkdirSync(path.join(reports, scope), { recursive: true });
        writeFileSync(path.join(reports, scope, "coverage-summary.json"), JSON.stringify(summaries[scope]));
      }
      const baselinePath = path.join(tmp, "baseline.json");
      const upd = await runRatchetCli(["--tier", "all", "--coverage-dir", reports, "--baseline", baselinePath, "--update-baseline"]);
      expect(upd.exitCode, upd.stderr).toBe(0);

      const check = await runRatchetCli(["--tier", "all", "--coverage-dir", reports, "--baseline", baselinePath]);
      expect(check.exitCode, check.stderr).toBe(0);
      const lines = check.stdout.split("\n");
      const allFiles = scopes.map((scope) => {
        const verdict = lines.findIndex((line) => line.startsWith(`[coverage-ratchet:${scope}] PASS`));
        expect(verdict, `${scope}: its verdict line`).toBeGreaterThan(-1);
        expect(lines[verdict + 1], `${scope}: the block under its verdict`).toBe(AREA_TITLE);
        const total = normalizeCoverageData(summaries[scope], REPO_ROOT).total;
        return { scope, pairs: readAreaBlock(lines.slice(verdict)).rows[0]?.pairs, expected: METRICS.map((metric) => areaPair(total[metric], total[metric])) };
      });
      expect(new Set(allFiles.map((row) => row.pairs?.join("|"))).size, "no two scopes show the same figures").toBe(scopes.length);
      for (const row of allFiles) {
        expect(row.pairs, `${row.scope}: its own all-files figures`).toEqual(row.expected);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses --update-baseline when a report is narrower than coverage.include", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "bcw-cov-narrow-"));
    try {
      const covDir = path.join(tmp, "coverage");
      mkdirSync(path.join(covDir, "unit"), { recursive: true });
      const baselinePath = path.join(tmp, "baseline.json");
      writeFileSync(
        path.join(covDir, "unit", "coverage-summary.json"),
        JSON.stringify(makeRepoReport({}, ["getUidConfig.ts"]), null, 2)
      );

      const res = await runRatchetCli([
        "--tier",
        "unit",
        "--coverage-dir",
        covDir,
        "--baseline",
        baselinePath,
        "--update-baseline",
      ]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("Refusing to write a narrower baseline");
      expect(res.stderr).toContain("getUidConfig.ts");
      expect(existsSync(baselinePath)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("--update-baseline never runs inside a test: a baseline is rewritten by hand", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "bcw-cov-handonly-"));
    try {
      const covDir = path.join(tmp, "coverage");
      mkdirSync(path.join(covDir, "unit"), { recursive: true });
      writeFileSync(path.join(covDir, "unit", "coverage-summary.json"), JSON.stringify(makeRepoReport()));
      const baselinePath = path.join(tmp, "baseline.json");
      writeFileSync(baselinePath, "must-stay-untouched");

      await expect(
        runRatchet({ tier: "unit", coverageDir: covDir, baselinePath, rootDir: REPO_ROOT, updateBaseline: true })
      ).rejects.toThrow(/inside a test run/);

      // A test that spawns the CLI without thinking inherits VITEST, as here.
      const spawned = await runGuardedNodeAsync(
        [RATCHET_CLI, "--tier", "unit", "--coverage-dir", covDir, "--baseline", baselinePath, "--update-baseline"],
        { cwd: REPO_ROOT, env: { VITEST: "true" } }
      );
      expect(spawned.exitCode).toBe(1);
      expect(spawned.stderr).toContain("inside a test run");
      expect(readFileSync(baselinePath, "utf8")).toBe("must-stay-untouched");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when the report or the baseline is missing or malformed", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "bcw-cov-closed-"));
    try {
      const covDir = path.join(tmp, "coverage");
      mkdirSync(path.join(covDir, "unit"), { recursive: true });
      writeFileSync(path.join(covDir, "unit", "coverage-summary.json"), JSON.stringify(makeRepoReport()));

      const malformedPath = path.join(tmp, "malformed.json");
      writeFileSync(malformedPath, JSON.stringify({ version: 1 }));
      const partialPath = path.join(tmp, "partial.json");
      writeFileSync(partialPath, JSON.stringify({ version: 1, provider: "istanbul", tolerance: 0.1, tiers: { unit: { total: {}, areas: {}, files: [] } } }));
      for (const tier of ["do", "integration", "merged"]) {
        mkdirSync(path.join(covDir, tier), { recursive: true });
        writeFileSync(path.join(covDir, tier, "coverage-summary.json"), JSON.stringify(makeRepoReport()));
      }

      const [missingReport, missingBaseline, malformed, partial] = await Promise.all([
        runRatchetCli([
          "--tier",
          "unit",
          "--coverage-dir",
          path.join(tmp, "nope"),
          "--baseline",
          path.join(tmp, "missing-baseline.json"),
        ]),
        runRatchetCli(["--tier", "unit", "--coverage-dir", covDir, "--baseline", path.join(tmp, "no.json")]),
        runRatchetCli(["--tier", "unit", "--coverage-dir", covDir, "--baseline", malformedPath]),
        runRatchetCli(["--tier", "all", "--coverage-dir", covDir, "--baseline", partialPath]),
      ]);
      expect(missingReport.exitCode).toBe(1);
      expect(missingReport.stderr).toContain("Coverage report not found");
      expect(missingBaseline.exitCode).toBe(1);
      expect(missingBaseline.stderr).toContain("Coverage baseline not found");
      expect(malformed.exitCode).toBe(1);
      expect(malformed.stderr).toContain("Malformed coverage baseline");
      expect(partial.exitCode).toBe(1);
      expect(partial.stderr).toContain('baseline missing tier "merged"');
      expect(partial.stdout).toContain("[coverage-ratchet:merged] FAIL");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe.concurrent("scripts/coverage/run.mjs orchestration (stubbed vitest, network guarded)", SPAWNED_PROCESS_TIMEOUT, () => {
  it("passes --coverage and --maxWorkers=2 by default, lets the caller override workers, and maps the exit code", async () => {
    const repo = createTempCoverageRepo();
    try {
      const baselinePath = path.join(repo.root, "baseline.json");
      const upd = await repo.run("unit", ["--baseline", baselinePath, "--update-baseline"]);
      expect(upd.exitCode, upd.stderr).toBe(0);
      expect(repo.vitestCalls()).toEqual([["run", "--coverage", "--maxWorkers=2"]]);
      expect(existsSync(baselinePath)).toBe(true);

      const pass = await repo.run("unit", ["--baseline", baselinePath]);
      expect(pass.exitCode, pass.stderr).toBe(0);
      expect(pass.stdout).toContain("[coverage-ratchet:unit] PASS");

      const overridden = await repo.run("unit", ["--baseline", baselinePath, "--", "--maxWorkers=4"]);
      expect(overridden.exitCode, overridden.stderr).toBe(0);
      expect(repo.vitestCalls().at(-1)).toEqual(["run", "--coverage", "--maxWorkers=4"]);

      const lowered = JSON.parse(readFileSync(baselinePath, "utf8")) as {
        tiers: Record<string, { total: { lines: number } }>;
      };
      lowered.tiers.unit!.total.lines += 5;
      writeFileSync(baselinePath, JSON.stringify(lowered));
      const fail = await repo.run("unit", ["--baseline", baselinePath]);
      expect(fail.exitCode).toBe(1);
      expect(fail.stderr).toContain("total lines dropped");
    } finally {
      repo.cleanup();
    }
  });

  it("stops on a failing vitest tier with that tier's exit code and does not run the ratchet", async () => {
    const repo = createTempCoverageRepo();
    try {
      const res = await repo.run("do", ["--update-baseline"], { STUB_EXIT: "3" });
      expect(res.exitCode).toBe(3);
      expect(res.stdout).not.toContain("coverage-ratchet");
      expect(repo.vitestCalls()).toEqual([["run", "--config", "vitest.do.config.js", "--coverage", "--maxWorkers=2"]]);
      expect(existsSync(path.join(repo.root, "baseline.json"))).toBe(false);
    } finally {
      repo.cleanup();
    }
  });

  it("lists on disk exactly the included files, honoring the exclude list", async () => {
    const repo = createTempCoverageRepo();
    try {
      const listed = await listIncludedSourceFiles(repo.root);
      expect(listed).toEqual([...TEMP_REPORTED_FILES, ...COVERAGE_NO_EXECUTABLE_STATEMENTS].sort());
      expect(listed).not.toContain("durableObjects/cardReplay/routes.ts");
      expect(listed).not.toContain("utils/example.d.ts");
    } finally {
      repo.cleanup();
    }
  });

  it("runs the three tiers in order, merges them, and checks all four scopes in 'all' mode", async () => {
    const repo = createTempCoverageRepo();
    try {
      const baselinePath = path.join(repo.root, "baseline.json");
      const upd = await repo.run("all", ["--baseline", baselinePath, "--update-baseline"]);
      expect(upd.exitCode, upd.stderr).toBe(0);
      const tierOf = (args: string[]): string =>
        args.includes("vitest.do.config.js") ? "do" : args.includes("vitest.integration.config.js") ? "integration" : "unit";
      expect(repo.vitestCalls().map(tierOf)).toEqual(["unit", "do", "integration"]);
      expect(existsSync(path.join(repo.root, "coverage", "merged", "index.html"))).toBe(true);

      const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as { tiers: Record<string, unknown> };
      expect(Object.keys(baseline.tiers)).toEqual(["unit", "do", "integration", "merged"]);

      const merged = JSON.parse(
        readFileSync(path.join(repo.root, "coverage", "merged", "coverage-summary.json"), "utf8")
      ) as { total: { statements: { pct: number; covered: number; total: number } } };
      expect(merged.total.statements).toMatchObject({ covered: TEMP_REPORTED_FILES.length * 2, total: TEMP_REPORTED_FILES.length * 2 });

      const check = await repo.run("all", ["--baseline", baselinePath]);
      expect(check.exitCode, check.stderr).toBe(0);
      for (const scope of ["unit", "do", "integration", "merged"]) {
        expect(check.stdout).toContain(`[coverage-ratchet:${scope}] PASS`);
      }
      expect(check.stdout).toContain("Source files with zero tests (merged): 0");
    } finally {
      repo.cleanup();
    }
  });

  it("supports =value control flags, rejects unknown control flags, and refuses --update-baseline with extra vitest args", async () => {
    const repo = createTempCoverageRepo();
    try {
      const baselinePath = path.join(repo.root, "baseline.json");

      const unknown = await repo.run("unit", ["--unknown-flag"]);
      expect(unknown.exitCode).not.toBe(0);
      expect(unknown.stderr).toContain("Unknown control argument");
      expect(repo.vitestCalls()).toEqual([]);

      const barePositional = await repo.run("unit", ["tests/x.test.ts"]);
      expect(barePositional.exitCode).not.toBe(0);
      expect(barePositional.stderr).toContain("Unknown control argument");
      expect(repo.vitestCalls()).toEqual([]);

      const badTol = await repo.run("unit", ["--tolerance=abc"]);
      expect(badTol.exitCode).not.toBe(0);
      expect(badTol.stderr).toContain("Invalid --tolerance");
      expect(repo.vitestCalls()).toEqual([]);

      const emptyBaseline = await repo.run("unit", ["--baseline="]);
      expect(emptyBaseline.exitCode).not.toBe(0);
      expect(emptyBaseline.stderr).toContain("Missing value for --baseline");
      expect(repo.vitestCalls()).toEqual([]);

      const narrowedUpdate = await repo.run("unit", ["--baseline", baselinePath, "--update-baseline", "--", "tests/x.test.ts"]);
      expect(narrowedUpdate.exitCode).not.toBe(0);
      expect(narrowedUpdate.stderr).toContain("--update-baseline");
      expect(repo.vitestCalls()).toEqual([]);
      expect(existsSync(baselinePath)).toBe(false);

      const eqUpdate = await repo.run("unit", [`--baseline=${baselinePath}`, "--update-baseline"]);
      expect(eqUpdate.exitCode, eqUpdate.stderr).toBe(0);
      expect(existsSync(baselinePath)).toBe(true);

      const lowered = JSON.parse(readFileSync(baselinePath, "utf8")) as {
        tiers: Record<string, { total: { lines: number } }>;
      };
      lowered.tiers.unit!.total.lines += 2;
      writeFileSync(baselinePath, JSON.stringify(lowered));

      const eqTolerance = await repo.run("unit", [`--baseline=${baselinePath}`, "--tolerance=2.5"]);
      expect(eqTolerance.exitCode, eqTolerance.stderr).toBe(0);
      expect(eqTolerance.stdout).toContain("tolerance 2.5");
    } finally {
      repo.cleanup();
    }
  });
});
