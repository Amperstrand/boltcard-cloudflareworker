#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALL_BASELINE_SCOPES,
  COVERAGE_METRICS,
  COVERAGE_NO_EXECUTABLE_STATEMENTS,
  CRITICAL_AREAS,
  DEFAULT_SCOPE_TOLERANCES,
  DEFAULT_TOLERANCE,
} from "./config.mjs";
import { loadIstanbulModules } from "./merge.mjs";
import { listIncludedSourceFiles } from "./sourceFiles.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const DEFAULT_BASELINE_PATH = path.join(REPO_ROOT, "tests", "coverage", "baseline.json");
const DEFAULT_COVERAGE_DIR = path.join(REPO_ROOT, "coverage");
const FLOAT_EPSILON = 1e-9;

/**
 * @typedef {object} MetricSnapshot
 * @property {number} total
 * @property {number} covered
 * @property {number} pct
 *
 * @typedef {object} FileCoverage
 * @property {MetricSnapshot} lines
 * @property {MetricSnapshot} statements
 * @property {MetricSnapshot} functions
 * @property {MetricSnapshot} branches
 *
 * @typedef {object} MetricPcts
 * @property {number} lines
 * @property {number} statements
 * @property {number} functions
 * @property {number} branches
 *
 * @typedef {object} MetricCounts
 * @property {{ total: number, covered: number }} lines
 * @property {{ total: number, covered: number }} statements
 * @property {{ total: number, covered: number }} functions
 * @property {{ total: number, covered: number }} branches
 *
 * @typedef {object} AreaSummary
 * @property {number} fileCount
 * @property {string[]} files
 * @property {MetricPcts} metrics
 * @property {MetricCounts} counts
 *
 * @typedef {object} ZeroTestFile
 * @property {string} file
 * @property {number} statements
 * @property {number} lines
 *
 * @typedef {object} NormalizedReport
 * @property {string[]} fileList
 * @property {Record<string, FileCoverage>} files
 * @property {MetricPcts} total
 * @property {MetricCounts} totalCounts
 * @property {Record<string, AreaSummary>} areas
 * @property {ZeroTestFile[]} zeroTestFiles
 *
 * @typedef {object} MetricTotals
 * @property {number} lines
 * @property {number} statements
 * @property {number} functions
 * @property {number} branches
 *
 * @typedef {object} TierBaseline
 * @property {number} tolerance
 * @property {MetricPcts} total
 * @property {MetricTotals} counts
 * @property {Record<string, { fileCount: number, counts: MetricTotals } & MetricPcts>} areas
 * @property {string[]} files
 */

/** Istanbul truncates to two decimals (`Math.floor(tmp / 10) / 100`); mirror it exactly. */
export function istanbulPercent(covered, total) {
  if (total <= 0) return 100;
  const tmp = (1000 * 100 * covered) / total;
  return Math.floor(tmp / 10) / 100;
}

/**
 * @param {string} filePath
 * @param {string} [rootDir]
 * @returns {string}
 */
export function normalizeRelPath(filePath, rootDir = REPO_ROOT) {
  const rel = path.isAbsolute(filePath) ? path.relative(rootDir, filePath) : filePath;
  return rel.split(path.sep).join("/").replace(/^\.\//, "");
}

/**
 * Report keys are absolute paths of the checkout that produced the report.
 * A key outside `rootDir` means the report was moved from another checkout:
 * refuse it here instead of failing later with every file "not on disk".
 * @param {string} filePath
 * @param {string} rootDir
 * @returns {string}
 */
function reportKeyToRel(filePath, rootDir) {
  const rel = normalizeRelPath(filePath, rootDir);
  if (rel === ".." || rel.startsWith("../")) {
    throw new Error(
      `Coverage report was produced in another checkout (${filePath}); run the ratchet in the checkout that produced it`
    );
  }
  return rel;
}

function isSummaryMetric(obj) {
  return (
    obj !== null &&
    typeof obj === "object" &&
    typeof obj.total === "number" &&
    typeof obj.covered === "number" &&
    typeof obj.pct === "number"
  );
}

function isCoverageSummaryFormat(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  if (!raw.total || typeof raw.total !== "object") return false;
  return COVERAGE_METRICS.every((m) => isSummaryMetric(raw.total[m]));
}

/**
 * @param {{ total: number, covered: number }} metricEntry
 * @returns {MetricSnapshot}
 */
function toMetricSnapshot(metricEntry) {
  return {
    total: metricEntry.total,
    covered: metricEntry.covered,
    pct: istanbulPercent(metricEntry.covered, metricEntry.total),
  };
}

/**
 * @param {FileCoverage[]} fileEntries
 * @returns {{ pcts: MetricPcts, counts: MetricCounts }}
 */
export function aggregateMetrics(fileEntries) {
  const counts = {};
  for (const metric of COVERAGE_METRICS) {
    counts[metric] = { total: 0, covered: 0 };
  }
  for (const entry of fileEntries) {
    for (const metric of COVERAGE_METRICS) {
      counts[metric].total += entry[metric].total;
      counts[metric].covered += entry[metric].covered;
    }
  }
  const result = {};
  for (const metric of COVERAGE_METRICS) {
    result[metric] = istanbulPercent(counts[metric].covered, counts[metric].total);
  }
  return { pcts: result, counts };
}

/**
 * Accepts either report Vitest writes (`coverage-summary.json` or
 * `coverage-final.json`) and returns one normalized shape.
 * @param {unknown} raw
 * @param {string} [rootDir]
 * @returns {NormalizedReport}
 */
export function normalizeCoverageData(raw, rootDir = REPO_ROOT) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Coverage report must be a JSON object");
  }

  /** @type {Record<string, FileCoverage>} */
  const files = {};

  if (isCoverageSummaryFormat(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (key === "total") continue;
      if (!value || typeof value !== "object") {
        throw new Error(`Malformed file summary entry for ${key}`);
      }
      for (const metric of COVERAGE_METRICS) {
        if (!isSummaryMetric(value[metric])) {
          throw new Error(`Malformed "${metric}" metric for ${key}`);
        }
      }
      const rel = reportKeyToRel(key, rootDir);
      files[rel] = {
        lines: toMetricSnapshot(value.lines),
        statements: toMetricSnapshot(value.statements),
        functions: toMetricSnapshot(value.functions),
        branches: toMetricSnapshot(value.branches),
      };
    }
  } else {
    const keys = Object.keys(raw);
    if (keys.length === 0) {
      throw new Error("Coverage report contains zero files");
    }
    const { libCoverage } = loadIstanbulModules();
    for (const [key, value] of Object.entries(raw)) {
      if (!value || typeof value !== "object" || !value.statementMap || !value.s) {
        throw new Error(`Unrecognized coverage report entry for ${key}`);
      }
      const summary = libCoverage.createFileCoverage(value).toSummary().toJSON();
      const rel = reportKeyToRel(key, rootDir);
      files[rel] = {
        lines: toMetricSnapshot(summary.lines),
        statements: toMetricSnapshot(summary.statements),
        functions: toMetricSnapshot(summary.functions),
        branches: toMetricSnapshot(summary.branches),
      };
    }
  }

  const fileList = Object.keys(files).sort();
  if (fileList.length === 0) {
    throw new Error("Coverage report contains zero source files");
  }

  const totalAgg = aggregateMetrics(fileList.map((f) => files[f]));
  /** @type {Record<string, AreaSummary>} */
  const areas = {};
  for (const area of CRITICAL_AREAS) {
    const matchedFiles = fileList.filter((f) => area.match(f));
    const agg = aggregateMetrics(matchedFiles.map((f) => files[f]));
    areas[area.name] = {
      fileCount: matchedFiles.length,
      files: matchedFiles,
      metrics: agg.pcts,
      counts: agg.counts,
    };
  }

  /** @type {ZeroTestFile[]} */
  const zeroTestFiles = fileList
    .filter((f) => files[f].statements.total > 0 && files[f].statements.covered === 0)
    .map((f) => ({
      file: f,
      statements: files[f].statements.total,
      lines: files[f].lines.total,
    }));

  return {
    fileList,
    files,
    total: totalAgg.pcts,
    totalCounts: totalAgg.counts,
    areas,
    zeroTestFiles,
  };
}

/**
 * @param {string} reportPath
 * @param {string} [rootDir]
 * @returns {NormalizedReport}
 */
export function loadCoverageReport(reportPath, rootDir = REPO_ROOT) {
  if (!existsSync(reportPath)) {
    throw new Error(`Coverage report not found: ${reportPath}`);
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(reportPath, "utf8"));
  } catch (err) {
    throw new Error(
      `Failed to parse coverage report ${reportPath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return normalizeCoverageData(raw, rootDir);
}

/**
 * @param {MetricCounts} metricCounts
 * @returns {MetricTotals}
 */
function extractTotals(metricCounts) {
  return {
    lines: metricCounts.lines.total,
    statements: metricCounts.statements.total,
    functions: metricCounts.functions.total,
    branches: metricCounts.branches.total,
  };
}

/**
 * @param {NormalizedReport} report
 * @param {{ tolerance?: number }} [options]
 * @returns {TierBaseline}
 */
export function buildTierBaseline(report, options = {}) {
  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
  if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance < 0) {
    throw new Error(`Invalid tolerance: ${String(tolerance)} (expected non-negative finite number)`);
  }
  const areas = {};
  for (const area of CRITICAL_AREAS) {
    const entry = report.areas[area.name];
    areas[area.name] = {
      fileCount: entry.fileCount,
      ...entry.metrics,
      counts: extractTotals(entry.counts),
    };
  }
  return {
    tolerance,
    total: { ...report.total },
    counts: extractTotals(report.totalCounts),
    areas,
    files: [...report.fileList],
  };
}

/**
 * @param {string} tier
 * @param {TierBaseline | undefined} baselineTier
 * @returns {string[]}
 */
export function validateBaselineTier(tier, baselineTier) {
  const errors = [];
  if (!baselineTier || typeof baselineTier !== "object" || Array.isArray(baselineTier)) {
    return [`baseline missing tier "${tier}"`];
  }
  if (
    typeof baselineTier.tolerance !== "number" ||
    !Number.isFinite(baselineTier.tolerance) ||
    baselineTier.tolerance < 0
  ) {
    errors.push(`baseline tier "${tier}" invalid tolerance`);
  }
  if (!baselineTier.total || typeof baselineTier.total !== "object") {
    errors.push(`baseline tier "${tier}" missing total metrics`);
  } else {
    for (const metric of COVERAGE_METRICS) {
      if (typeof baselineTier.total[metric] !== "number" || !Number.isFinite(baselineTier.total[metric])) {
        errors.push(`baseline tier "${tier}" invalid total.${metric}`);
      }
    }
  }
  if (!baselineTier.counts || typeof baselineTier.counts !== "object") {
    errors.push(`baseline tier "${tier}" missing total counts`);
  } else {
    for (const metric of COVERAGE_METRICS) {
      const count = baselineTier.counts[metric];
      if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
        errors.push(`baseline tier "${tier}" invalid counts.${metric}`);
      }
    }
  }
  if (!baselineTier.areas || typeof baselineTier.areas !== "object") {
    errors.push(`baseline tier "${tier}" missing areas`);
  } else {
    for (const [areaName, areaObj] of Object.entries(baselineTier.areas)) {
      if (!areaObj || typeof areaObj !== "object") {
        errors.push(`baseline tier "${tier}" invalid area "${areaName}"`);
        continue;
      }
      if (typeof areaObj.fileCount !== "number" || !Number.isInteger(areaObj.fileCount) || areaObj.fileCount < 0) {
        errors.push(`baseline tier "${tier}" area "${areaName}" invalid fileCount`);
      }
      for (const metric of COVERAGE_METRICS) {
        if (typeof areaObj[metric] !== "number" || !Number.isFinite(areaObj[metric])) {
          errors.push(`baseline tier "${tier}" area "${areaName}" invalid ${metric}`);
        }
      }
      if (!areaObj.counts || typeof areaObj.counts !== "object") {
        errors.push(`baseline tier "${tier}" area "${areaName}" missing counts`);
      } else {
        for (const metric of COVERAGE_METRICS) {
          const count = areaObj.counts[metric];
          if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
            errors.push(`baseline tier "${tier}" area "${areaName}" invalid counts.${metric}`);
          }
        }
      }
    }
  }
  if (!Array.isArray(baselineTier.files) || baselineTier.files.length === 0) {
    errors.push(`baseline tier "${tier}" missing non-empty files list`);
  }
  return errors;
}

/**
 * @param {object} p
 * @param {string} p.tier
 * @param {NormalizedReport} p.report
 * @param {TierBaseline | undefined} p.baselineTier
 * @param {number | null} [p.tolerance]
 * @param {boolean} [p.failOnNewUntested]
 */
export function evaluateTier({
  tier,
  report,
  baselineTier,
  tolerance = undefined,
  failOnNewUntested = tier === "merged",
}) {
  if (tolerance !== undefined && tolerance !== null) {
    if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance < 0) {
      throw new Error(`Invalid tolerance: ${String(tolerance)} (expected non-negative finite number)`);
    }
  }

  const failures = [];
  const validationErrors = validateBaselineTier(tier, baselineTier);
  const effectiveTolerance =
    tolerance !== undefined && tolerance !== null
      ? tolerance
      : typeof baselineTier?.tolerance === "number" &&
          Number.isFinite(baselineTier.tolerance) &&
          baselineTier.tolerance >= 0
        ? baselineTier.tolerance
        : DEFAULT_TOLERANCE;

  if (validationErrors.length > 0) {
    return {
      ok: false,
      tier,
      tolerance: effectiveTolerance,
      failures: validationErrors,
      missingFiles: [],
      newFiles: [],
      newUntestedFiles: [],
      zeroTestFiles: report.zeroTestFiles,
    };
  }

  const currentFiles = new Set(report.fileList);
  const baselineFiles = new Set(baselineTier.files);
  const missingFiles = baselineTier.files.filter((f) => !currentFiles.has(f)).sort();
  const newFiles = report.fileList.filter((f) => !baselineFiles.has(f)).sort();
  const newUntestedFiles = newFiles.filter(
    (f) => report.files[f].statements.total > 0 && report.files[f].statements.covered === 0
  );

  for (const metric of COVERAGE_METRICS) {
    const baseVal = baselineTier.total[metric];
    const actualVal = report.total[metric];
    const drop = baseVal - actualVal;
    if (drop > effectiveTolerance + FLOAT_EPSILON) {
      failures.push(
        `[${tier}] total ${metric} dropped from ${baseVal.toFixed(2)}% to ${actualVal.toFixed(2)}% (-${drop.toFixed(2)} pts, tolerance ${effectiveTolerance})`
      );
    }
    if (missingFiles.length === 0) {
      const baseCount = baselineTier.counts[metric];
      const actualCount = report.totalCounts[metric].total;
      if (actualCount < baseCount) {
        failures.push(
          `[${tier}] total ${metric} count shrank from ${baseCount} to ${actualCount} (-${baseCount - actualCount}) without a file leaving the report`
        );
      }
    }
  }

  for (const [areaName, baseArea] of Object.entries(baselineTier.areas)) {
    const actualArea = report.areas[areaName];
    if (!actualArea) {
      failures.push(`[${tier}] critical area "${areaName}" missing from current area definitions`);
      continue;
    }
    if (baseArea.fileCount > 0 && actualArea.fileCount === 0) {
      failures.push(`[${tier}] critical area "${areaName}" matched 0 files (baseline had ${baseArea.fileCount})`);
      continue;
    }
    const areaDef = CRITICAL_AREAS.find((a) => a.name === areaName);
    const areaMissingFile = areaDef ? missingFiles.some((f) => areaDef.match(f)) : false;
    for (const metric of COVERAGE_METRICS) {
      const baseVal = baseArea[metric];
      const actualVal = actualArea.metrics[metric];
      const drop = baseVal - actualVal;
      if (drop > effectiveTolerance + FLOAT_EPSILON) {
        failures.push(
          `[${tier}] area "${areaName}" ${metric} dropped from ${baseVal.toFixed(2)}% to ${actualVal.toFixed(2)}% (-${drop.toFixed(2)} pts, tolerance ${effectiveTolerance})`
        );
      }
      if (!areaMissingFile) {
        const baseCount = baseArea.counts[metric];
        const actualCount = actualArea.counts[metric].total;
        if (actualCount < baseCount) {
          failures.push(
            `[${tier}] area "${areaName}" ${metric} count shrank from ${baseCount} to ${actualCount} (-${baseCount - actualCount}) without a file leaving the report`
          );
        }
      }
    }
  }

  for (const missing of missingFiles) {
    failures.push(`[${tier}] source file disappeared from coverage report: ${missing}`);
  }

  if (failOnNewUntested) {
    for (const untested of newUntestedFiles) {
      const entry = report.files[untested];
      failures.push(
        `[${tier}] new source file has zero test coverage: ${untested} (0/${entry.statements.total} statements, 0/${entry.lines.total} lines)`
      );
    }
  }

  return {
    ok: failures.length === 0,
    tier,
    tolerance: effectiveTolerance,
    failures,
    missingFiles,
    newFiles,
    newUntestedFiles,
    zeroTestFiles: report.zeroTestFiles,
  };
}

/**
 * Compares a baseline tier's file list against the files matched by
 * `coverage.include` on disk. Stale entries (a baseline file no longer on disk
 * or excluded by a narrowed include list) fail the unit check; new files on
 * disk are left to the ratchet (`coverage:check`).
 * @param {object} p
 * @param {string[]} p.baselineFiles
 * @param {string[]} p.onDisk
 * @param {string[]} p.noExecutableStatements
 */
export function checkBaselineFilesAgainstDisk({ baselineFiles, onDisk, noExecutableStatements }) {
  const noExec = new Set(noExecutableStatements);
  const expectedOnDisk = onDisk.filter((f) => !noExec.has(f)).sort();
  const expectedSet = new Set(expectedOnDisk);
  const baselineSet = new Set(baselineFiles);
  const staleEntries = baselineFiles.filter((f) => !expectedSet.has(f)).sort();
  const newOnDisk = expectedOnDisk.filter((f) => !baselineSet.has(f)).sort();
  return { expectedOnDisk, staleEntries, newOnDisk };
}

/**
 * A report is never allowed to be silently narrower than `coverage.include`:
 * every file the globs match on disk must be in the report, unless it is one
 * of the documented files with no executable statement.
 * @param {object} p
 * @param {string[]} p.onDisk repo-relative files matched by `coverage.include`
 * @param {NormalizedReport} p.report
 * @param {string[]} p.noExecutableStatements
 */
export function evaluateSourceFileInventory({ onDisk, report, noExecutableStatements }) {
  const noExec = new Set(noExecutableStatements);
  const reported = new Set(report.fileList);
  const onDiskSet = new Set(onDisk);
  const missingFromReport = [];
  const expectedAbsent = [];
  for (const f of onDisk) {
    if (reported.has(f)) continue;
    if (noExec.has(f)) expectedAbsent.push(f);
    else missingFromReport.push(f);
  }
  const notOnDisk = report.fileList.filter((f) => !onDiskSet.has(f));
  const staleNoExecutable = noExecutableStatements.filter((f) => !onDiskSet.has(f));
  return { missingFromReport, expectedAbsent, notOnDisk, staleNoExecutable };
}

/**
 * @param {string} tier
 * @param {TierBaseline | null | undefined} oldTier
 * @param {TierBaseline} newTier
 * @returns {string[]}
 */
export function diffTierBaseline(tier, oldTier, newTier) {
  const lines = [`[${tier}] baseline diff:`];
  if (!oldTier) {
    lines.push("  (new tier baseline)");
    lines.push(`  tolerance: ${newTier.tolerance}`);
    for (const metric of COVERAGE_METRICS) {
      lines.push(`  total.${metric}: (none) -> ${newTier.total[metric].toFixed(2)}% (count ${newTier.counts[metric]})`);
    }
    for (const [areaName, area] of Object.entries(newTier.areas)) {
      lines.push(
        `  area ${areaName} (${area.fileCount} files): L=${area.lines.toFixed(2)}% S=${area.statements.toFixed(2)}% F=${area.functions.toFixed(2)}% B=${area.branches.toFixed(2)}%`
      );
    }
    lines.push(`  files: 0 -> ${newTier.files.length}`);
    return lines;
  }

  let changed = false;
  if (oldTier.tolerance !== newTier.tolerance) {
    lines.push(`  tolerance: ${oldTier.tolerance ?? "n/a"} -> ${newTier.tolerance}`);
    changed = true;
  }
  for (const metric of COVERAGE_METRICS) {
    const o = oldTier.total?.[metric];
    const n = newTier.total[metric];
    if (o !== n) {
      const delta = typeof o === "number" ? n - o : 0;
      const sign = delta >= 0 ? "+" : "";
      lines.push(`  total.${metric}: ${o?.toFixed(2) ?? "n/a"}% -> ${n.toFixed(2)}% (${sign}${delta.toFixed(2)})`);
      changed = true;
    }
    const oc = oldTier.counts?.[metric];
    const nc = newTier.counts[metric];
    if (oc !== nc) {
      const delta = typeof oc === "number" ? nc - oc : 0;
      const sign = delta >= 0 ? "+" : "";
      lines.push(`  counts.${metric}: ${oc ?? "n/a"} -> ${nc} (${sign}${delta})`);
      changed = true;
    }
  }

  const areaNames = new Set([...Object.keys(oldTier.areas ?? {}), ...Object.keys(newTier.areas ?? {})]);
  for (const areaName of [...areaNames].sort()) {
    const oArea = oldTier.areas?.[areaName];
    const nArea = newTier.areas?.[areaName];
    if (!oArea) {
      lines.push(`  area ${areaName}: (added, ${nArea.fileCount} files)`);
      changed = true;
      continue;
    }
    if (!nArea) {
      lines.push(`  area ${areaName}: (removed)`);
      changed = true;
      continue;
    }
    for (const metric of COVERAGE_METRICS) {
      if (oArea[metric] !== nArea[metric]) {
        const delta = nArea[metric] - oArea[metric];
        const sign = delta >= 0 ? "+" : "";
        lines.push(
          `  area ${areaName}.${metric}: ${oArea[metric].toFixed(2)}% -> ${nArea[metric].toFixed(2)}% (${sign}${delta.toFixed(2)})`
        );
        changed = true;
      }
      const oc = oArea.counts?.[metric];
      const nc = nArea.counts[metric];
      if (oc !== nc) {
        const delta = typeof oc === "number" ? nc - oc : 0;
        const sign = delta >= 0 ? "+" : "";
        lines.push(`  area ${areaName}.counts.${metric}: ${oc ?? "n/a"} -> ${nc} (${sign}${delta})`);
        changed = true;
      }
    }
  }

  const oldSet = new Set(oldTier.files ?? []);
  const newSet = new Set(newTier.files ?? []);
  const added = newTier.files.filter((f) => !oldSet.has(f));
  const removed = (oldTier.files ?? []).filter((f) => !newSet.has(f));
  if (added.length > 0) {
    lines.push(`  files added (${added.length}): ${added.join(", ")}`);
    changed = true;
  }
  if (removed.length > 0) {
    lines.push(`  files removed (${removed.length}): ${removed.join(", ")}`);
    changed = true;
  }
  if (!changed) {
    lines.push("  (no changes)");
  }
  return lines;
}

/**
 * @param {ZeroTestFile[]} zeroTestFiles
 * @param {string} label
 * @returns {string}
 */
export function formatZeroTestFiles(zeroTestFiles, label) {
  const header = `Source files with zero tests (${label}): ${zeroTestFiles.length}`;
  if (zeroTestFiles.length === 0) {
    return `${header}\n  (none)`;
  }
  const rows = zeroTestFiles.map(
    (item) => `  - ${item.file} (0/${item.statements} statements, 0/${item.lines} lines)`
  );
  return [header, ...rows].join("\n");
}

/** The widest defined area name: no run pads the name column narrower than this. */
const AREA_NAME_WIDTH = Math.max(...CRITICAL_AREAS.map((area) => area.name.length));
const AREA_CELL_WIDTH = 15;

/**
 * The four figures of every critical area, as this run measures them and as the
 * baseline holds them, one line per area in the order of `CRITICAL_AREAS` and in
 * cells of one width, right-aligned with their labels: two runs' logs read line
 * against line. An area with no file has no figure, on either side. An area the
 * baseline still holds and the definitions no longer name is listed last, with no
 * figure for this run; every row takes the widest name the block lists. The first
 * row is every file the scope holds, the figures the verdict line is made of: the
 * areas are parts of it, and a file can be in more than one.
 * @param {NormalizedReport} report
 * @param {TierBaseline | undefined} [baselineTier]
 * @returns {string[]}
 */
export function formatAreaFigures(report, baselineTier = undefined) {
  const heldAreas = baselineTier?.areas ?? {};
  const retired = Object.keys(heldAreas).filter((name) => !report.areas[name]);
  const names = [...CRITICAL_AREAS.map((area) => area.name), ...retired];
  const nameWidth = Math.max(AREA_NAME_WIDTH, ...retired.map((name) => name.length));
  const figure = (value) => (typeof value === "number" && Number.isFinite(value) ? value.toFixed(2) : "-");
  const heldOf = (name) => {
    const held = heldAreas[name];
    return held && held.fileCount > 0 ? held : {};
  };
  const cell = (measured, held) => `${figure(measured)} / ${figure(held)}`.padStart(AREA_CELL_WIDTH);
  const row = (name, files, pairs) =>
    `  ${name.padEnd(nameWidth)}  ${files.padStart(5)}  ${pairs.join("  ")}`.trimEnd();
  return [
    "  Critical areas, % covered: this run / baseline",
    row("area", "files", COVERAGE_METRICS.map((metric) => metric.padStart(AREA_CELL_WIDTH))),
    row(
      "all files",
      String(report.fileList.length),
      COVERAGE_METRICS.map((metric) => cell(report.total[metric], baselineTier?.total?.[metric]))
    ),
    ...names.map((name) => {
      const measured = report.areas[name];
      const held = heldOf(name);
      const figures = measured && measured.fileCount > 0 ? measured.metrics : {};
      return row(
        name,
        measured ? String(measured.fileCount) : "-",
        COVERAGE_METRICS.map((metric) => cell(figures[metric], held[metric]))
      );
    }),
  ];
}

/**
 * @param {string[]} argv
 * @returns {{ tier: string, baselinePath: string, coverageDir: string, reportPath: string | null, tolerance: number | null, updateBaseline: boolean }}
 */
export function parseCliArgs(argv) {
  const opts = {
    tier: "unit",
    baselinePath: DEFAULT_BASELINE_PATH,
    coverageDir: DEFAULT_COVERAGE_DIR,
    reportPath: null,
    tolerance: null,
    updateBaseline: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tier") {
      opts.tier = argv[++i];
    } else if (arg === "--baseline") {
      opts.baselinePath = path.resolve(argv[++i]);
    } else if (arg === "--coverage-dir") {
      opts.coverageDir = path.resolve(argv[++i]);
    } else if (arg === "--report") {
      opts.reportPath = path.resolve(argv[++i]);
    } else if (arg === "--tolerance") {
      opts.tolerance = Number(argv[++i]);
    } else if (arg === "--update-baseline") {
      opts.updateBaseline = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.tier !== "all" && !ALL_BASELINE_SCOPES.includes(opts.tier)) {
    throw new Error(`Invalid --tier "${opts.tier}" (expected one of: ${ALL_BASELINE_SCOPES.join(", ")}, all)`);
  }
  if (opts.tolerance !== null && (!Number.isFinite(opts.tolerance) || opts.tolerance < 0)) {
    throw new Error(`Invalid --tolerance "${opts.tolerance}" (expected non-negative number)`);
  }
  if (opts.reportPath && opts.tier === "all") {
    throw new Error("--report cannot be combined with --tier all");
  }
  return opts;
}

function resolveReportPath(tier, opts) {
  if (opts.reportPath) return opts.reportPath;
  const summaryPath = path.join(opts.coverageDir, tier, "coverage-summary.json");
  if (existsSync(summaryPath)) return summaryPath;
  return path.join(opts.coverageDir, tier, "coverage-final.json");
}

function inventoryFailures(tier, inventory) {
  const failures = [];
  for (const f of inventory.missingFromReport) {
    failures.push(`[${tier}] source file matched by coverage.include but missing from report: ${f}`);
  }
  for (const f of inventory.notOnDisk) {
    failures.push(`[${tier}] in report but not matched by coverage.include on disk: ${f}`);
  }
  return failures;
}

/**
 * @param {object} [options]
 * @param {string} [options.rootDir]
 * @param {string} [options.tier]
 * @param {string} [options.baselinePath]
 * @param {string} [options.coverageDir]
 * @param {string | null} [options.reportPath]
 * @param {number | null} [options.tolerance]
 * @param {boolean} [options.updateBaseline]
 * @param {string[]} [options.onDisk] repo-relative files matched by coverage.include (read from disk when omitted)
 * @param {(msg: string) => void} [options.log]
 * @param {(msg: string) => void} [options.logError]
 */
export async function runRatchet(options = {}) {
  if (options.updateBaseline && process.env.VITEST) {
    throw new Error(
      "--update-baseline refuses to run inside a test run (VITEST is set): a baseline is rewritten by hand, never by a test"
    );
  }
  const rootDir = options.rootDir ?? REPO_ROOT;
  const tier = options.tier ?? "unit";
  const baselinePath = options.baselinePath ?? DEFAULT_BASELINE_PATH;
  const coverageDir = options.coverageDir ?? DEFAULT_COVERAGE_DIR;
  const reportPath = options.reportPath ?? null;
  const cliTolerance = options.tolerance ?? null;
  const updateBaseline = options.updateBaseline ?? false;
  const log = options.log ?? ((msg) => console.log(msg));
  const logError = options.logError ?? ((msg) => console.error(msg));

  const targetTiers = tier === "all" ? [...ALL_BASELINE_SCOPES] : [tier];

  /** @type {Record<string, NormalizedReport>} */
  const reports = {};
  for (const t of targetTiers) {
    const rPath = resolveReportPath(t, { reportPath, coverageDir });
    reports[t] = loadCoverageReport(rPath, rootDir);
  }

  const onDisk = options.onDisk ?? (await listIncludedSourceFiles(rootDir));
  /** @type {Record<string, ReturnType<typeof evaluateSourceFileInventory>>} */
  const inventories = {};
  for (const t of targetTiers) {
    inventories[t] = evaluateSourceFileInventory({
      onDisk,
      report: reports[t],
      noExecutableStatements: COVERAGE_NO_EXECUTABLE_STATEMENTS,
    });
  }

  if (updateBaseline) {
    const blocked = [];
    for (const t of targetTiers) {
      blocked.push(...inventoryFailures(t, inventories[t]));
    }
    for (const f of inventories[targetTiers[0]].staleNoExecutable) {
      blocked.push(`listed in COVERAGE_NO_EXECUTABLE_STATEMENTS but not matched by coverage.include on disk: ${f}`);
    }
    if (blocked.length > 0) {
      throw new Error(
        `Refusing to write a narrower baseline (${blocked.length} problem(s)):\n  - ${blocked.join("\n  - ")}`
      );
    }

    let existing = { version: 1, provider: "istanbul", tolerance: DEFAULT_TOLERANCE, tiers: {} };
    if (existsSync(baselinePath)) {
      const parsed = JSON.parse(readFileSync(baselinePath, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.tiers && typeof parsed.tiers === "object") {
        existing = parsed;
      }
    }

    const updated = {
      version: 1,
      provider: "istanbul",
      tolerance: DEFAULT_TOLERANCE,
      tiers: { ...existing.tiers },
    };

    for (const t of targetTiers) {
      const existingTol = existing.tiers?.[t]?.tolerance;
      const tierTolerance =
        cliTolerance ??
        (typeof existingTol === "number" && Number.isFinite(existingTol) && existingTol >= 0
          ? existingTol
          : DEFAULT_SCOPE_TOLERANCES[t] ?? DEFAULT_TOLERANCE);
      const nextTier = buildTierBaseline(reports[t], { tolerance: tierTolerance });
      const diffLines = diffTierBaseline(t, existing.tiers?.[t] ?? null, nextTier);
      for (const line of diffLines) log(line);
      updated.tiers[t] = nextTier;
    }

    mkdirSync(path.dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, JSON.stringify(updated, null, 2) + "\n", "utf8");
    log(`Updated baseline: ${path.relative(rootDir, baselinePath)}`);
    const summaryTier = targetTiers.includes("merged") ? "merged" : targetTiers[targetTiers.length - 1];
    const expectedAbsent = inventories[summaryTier].expectedAbsent;
    log("");
    log(
      `Listed in coverage.include, no executable statement (no report entry): ${expectedAbsent.length}${
        expectedAbsent.length > 0 ? `\n  - ${expectedAbsent.join("\n  - ")}` : ""
      }`
    );
    log("");
    log(formatZeroTestFiles(reports[summaryTier].zeroTestFiles, summaryTier));
    return { ok: true, updated: true, results: [] };
  }

  if (!existsSync(baselinePath)) {
    throw new Error(`Coverage baseline not found: ${baselinePath}`);
  }
  let baseline;
  try {
    baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  } catch (err) {
    throw new Error(
      `Failed to parse coverage baseline ${baselinePath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!baseline || typeof baseline !== "object" || !baseline.tiers || typeof baseline.tiers !== "object") {
    throw new Error(`Malformed coverage baseline (missing "tiers"): ${baselinePath}`);
  }

  const results = [];
  let allOk = true;
  for (const t of targetTiers) {
    const res = evaluateTier({
      tier: t,
      report: reports[t],
      baselineTier: baseline.tiers[t],
      ...(cliTolerance !== null ? { tolerance: cliTolerance } : {}),
    });
    res.failures.push(...inventoryFailures(t, inventories[t]));
    res.ok = res.failures.length === 0;
    results.push(res);
    const tot = reports[t].total;
    const status = res.ok ? "PASS" : "FAIL";
    log(
      `[coverage-ratchet:${t}] ${status} — lines ${tot.lines.toFixed(2)}%, stmts ${tot.statements.toFixed(2)}%, funcs ${tot.functions.toFixed(2)}%, branches ${tot.branches.toFixed(2)}% (${reports[t].fileList.length} files, tolerance ${res.tolerance})`
    );
    if (!res.ok) {
      allOk = false;
      for (const failure of res.failures) {
        logError(`  FAIL: ${failure}`);
      }
    }
    for (const line of formatAreaFigures(reports[t], baseline.tiers[t])) log(line);
    if (res.newFiles.length > 0) {
      log(
        `  notice: ${res.newFiles.length} source file(s) not in the ${t} baseline (run --update-baseline to ratchet them in): ${res.newFiles.join(", ")}`
      );
    }
  }

  const stale = inventories[targetTiers[0]].staleNoExecutable;
  if (stale.length > 0) {
    allOk = false;
    for (const f of stale) {
      logError(`  FAIL: listed in COVERAGE_NO_EXECUTABLE_STATEMENTS but not matched by coverage.include on disk: ${f}`);
    }
  }

  const summaryTier = targetTiers.includes("merged") ? "merged" : targetTiers[0];
  const expectedAbsent = inventories[summaryTier].expectedAbsent;
  log("");
  log(
    `Listed in coverage.include, no executable statement (no report entry): ${expectedAbsent.length}${
      expectedAbsent.length > 0 ? `\n  - ${expectedAbsent.join("\n  - ")}` : ""
    }`
  );
  log("");
  log(formatZeroTestFiles(reports[summaryTier].zeroTestFiles, summaryTier));

  return { ok: allOk, updated: false, results };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const outcome = await runRatchet(opts);
    process.exit(outcome.ok ? 0 : 1);
  } catch (err) {
    console.error(`coverage-ratchet error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
