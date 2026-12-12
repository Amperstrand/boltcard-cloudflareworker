#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parsePlaywrightTestMatch } from "../check-playwright-testmatch.js";

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const DEFAULT_ALLOWLIST_PATH = path.join(import.meta.dirname, "skip-allowlist.json");

function normalizePath(p) {
  return String(p || "").replace(/\\/g, "/");
}

function fileMatchesRule(actualFile, ruleFile) {
  const actual = normalizePath(actualFile);
  const expected = normalizePath(ruleFile);
  if (actual === expected) return true;
  return actual.endsWith(`/${expected}`);
}

export function validateAllowlist(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.tiers !== "object" || raw.tiers === null) {
    throw new Error("Allow-list must be an object with a 'tiers' map");
  }
  for (const [tierName, cfg] of Object.entries(raw.tiers)) {
    if (!cfg || typeof cfg !== "object") {
      throw new Error(`Allow-list tier '${tierName}' must be an object`);
    }
    if (cfg.format !== "vitest" && cfg.format !== "playwright" && cfg.format !== "vpcsc-transcript") {
      throw new Error(
        `Allow-list tier '${tierName}' has invalid format '${cfg.format}' (expected 'vitest', 'playwright', or 'vpcsc-transcript')`
      );
    }
    if (typeof cfg.minPassed !== "number" || !Number.isInteger(cfg.minPassed) || cfg.minPassed < 1) {
      throw new Error(`Allow-list tier '${tierName}' must define integer minPassed >= 1`);
    }
    if (!Array.isArray(cfg.allowedSkips)) {
      throw new Error(`Allow-list tier '${tierName}' must define an allowedSkips array`);
    }
    for (let i = 0; i < cfg.allowedSkips.length; i++) {
      const rule = cfg.allowedSkips[i];
      if (!rule || typeof rule !== "object") {
        throw new Error(`Allow-list tier '${tierName}' allowedSkips[${i}] must be an object`);
      }
      const hasMatcher =
        typeof rule.file === "string" ||
        typeof rule.title === "string" ||
        typeof rule.titlePattern === "string" ||
        typeof rule.annotation === "string" ||
        typeof rule.annotationPattern === "string";
      if (!hasMatcher) {
        throw new Error(
          `Allow-list tier '${tierName}' allowedSkips[${i}] must specify at least one of file, title, titlePattern, annotation, annotationPattern`
        );
      }
      if (typeof rule.titlePattern === "string") {
        new RegExp(rule.titlePattern);
      }
      if (typeof rule.annotationPattern === "string") {
        new RegExp(rule.annotationPattern);
      }
      if (rule.maxCount !== undefined) {
        if (typeof rule.maxCount !== "number" || !Number.isInteger(rule.maxCount) || rule.maxCount < 1) {
          throw new Error(`Allow-list tier '${tierName}' allowedSkips[${i}] maxCount must be an integer >= 1`);
        }
      }
    }
  }
  return raw;
}

export function matchesSkipRule(skippedTest, rule) {
  if (typeof rule.file === "string" && !fileMatchesRule(skippedTest.file, rule.file)) {
    return false;
  }
  if (typeof rule.title === "string") {
    if (skippedTest.title !== rule.title && skippedTest.fullTitle !== rule.title) {
      return false;
    }
  }
  if (typeof rule.titlePattern === "string") {
    const re = new RegExp(rule.titlePattern);
    if (!re.test(skippedTest.title) && !re.test(skippedTest.fullTitle)) {
      return false;
    }
  }
  if (typeof rule.annotation === "string") {
    const anns = Array.isArray(skippedTest.annotations) ? skippedTest.annotations : [];
    if (!anns.includes(rule.annotation)) {
      return false;
    }
  }
  if (typeof rule.annotationPattern === "string") {
    const re = new RegExp(rule.annotationPattern);
    const anns = Array.isArray(skippedTest.annotations) ? skippedTest.annotations : [];
    if (!anns.some((a) => re.test(a))) {
      return false;
    }
  }
  return true;
}

function checkAllowedSkips(tierName, skippedTests, allowedSkips, formatUnexpected, errors) {
  const ruleHits = allowedSkips.map(() => 0);
  for (const skipped of skippedTests) {
    const idx = allowedSkips.findIndex((rule) => matchesSkipRule(skipped, rule));
    if (idx === -1) {
      errors.push(formatUnexpected(skipped));
    } else {
      ruleHits[idx]++;
    }
  }
  for (let i = 0; i < allowedSkips.length; i++) {
    const rule = allowedSkips[i];
    if (typeof rule.maxCount === "number" && ruleHits[i] > rule.maxCount) {
      errors.push(
        `[${tierName}] allowedSkips[${i}] matched ${ruleHits[i]} skipped test(s), exceeding maxCount=${rule.maxCount} (${rule.file || "*"})`
      );
    }
  }
}

export function checkPlaywrightTestMatch(repoRoot = DEFAULT_REPO_ROOT) {
  const errors = [];
  const e2eDir = path.join(repoRoot, "tests", "e2e");
  const configFile = path.join(repoRoot, "playwright.config.ts");

  if (!existsSync(e2eDir)) {
    return { ok: false, diskSpecs: [], listedSpecs: [], errors: [`tests/e2e directory not found at ${e2eDir}`] };
  }
  if (!existsSync(configFile)) {
    return { ok: false, diskSpecs: [], listedSpecs: [], errors: [`playwright.config.ts not found at ${configFile}`] };
  }

  const diskSpecs = readdirSync(e2eDir)
    .filter((f) => f.endsWith(".spec.ts"))
    .sort();
  const configContent = readFileSync(configFile, "utf8");
  const listedSpecs = parsePlaywrightTestMatch(configContent);
  if (!listedSpecs) {
    return {
      ok: false,
      diskSpecs,
      listedSpecs: [],
      errors: ["testMatch audit: cannot find testMatch array in playwright.config.ts"],
    };
  }
  const unlisted = diskSpecs.filter((f) => !listedSpecs.includes(f));
  const orphaned = listedSpecs.filter((f) => !diskSpecs.includes(f));

  if (unlisted.length > 0) {
    errors.push(`Playwright spec files on disk but missing from testMatch: ${unlisted.join(", ")}`);
  }
  if (orphaned.length > 0) {
    errors.push(`playwright.config.ts testMatch entries missing from tests/e2e/: ${orphaned.join(", ")}`);
  }

  return { ok: errors.length === 0, diskSpecs, listedSpecs, errors };
}

function checkVitestReport(tierName, data, tierConfig) {
  const errors = [];
  const requiredNums = ["numTotalTests", "numPassedTests", "numFailedTests", "numPendingTests"];
  for (const k of requiredNums) {
    if (typeof data[k] !== "number" || !Number.isFinite(data[k])) {
      errors.push(`[${tierName}] invalid Vitest JSON report: missing numeric '${k}'`);
    }
  }
  if (!Array.isArray(data.testResults)) {
    errors.push(`[${tierName}] invalid Vitest JSON report: missing 'testResults' array`);
  }
  if (errors.length > 0) {
    return { tier: tierName, format: "vitest", total: 0, passed: 0, failed: 0, skipped: 0, flaky: 0, errors };
  }

  const total = data.numTotalTests;
  const passed = data.numPassedTests;
  const failed = data.numFailedTests;
  const pending = data.numPendingTests;
  const todo = typeof data.numTodoTests === "number" ? data.numTodoTests : 0;
  const failedSuites = typeof data.numFailedTestSuites === "number" ? data.numFailedTestSuites : 0;

  if (total === 0 || passed === 0) {
    errors.push(`[${tierName}] zero tests executed or passed (total=${total}, passed=${passed})`);
  }
  if (failed > 0 || failedSuites > 0 || data.success === false) {
    errors.push(
      `[${tierName}] test failures reported (failedTests=${failed}, failedSuites=${failedSuites}, success=${String(data.success)})`
    );
  }
  if (passed < tierConfig.minPassed) {
    errors.push(`[${tierName}] passed test count ${passed} dropped below committed floor ${tierConfig.minPassed}`);
  }

  const skippedTests = [];
  for (const suite of data.testResults) {
    const file = normalizePath(suite?.name || "");
    if (suite?.status === "failed") {
      errors.push(`[${tierName}] failed test file: ${file || "<unknown>"}`);
    }
    const assertions = Array.isArray(suite?.assertionResults) ? suite.assertionResults : [];
    for (const ar of assertions) {
      const status = ar?.status;
      if (status === "passed") continue;
      if (status === "failed") {
        errors.push(`[${tierName}] failed test: ${file} :: ${ar.fullName || ar.title || "<unnamed>"}`);
        continue;
      }
      skippedTests.push({
        file,
        title: String(ar?.title || ""),
        fullTitle: String(ar?.fullName || ar?.title || ""),
        status: String(status || "unknown"),
        annotations: [],
      });
    }
  }

  const reportedPending = pending + todo;
  if (reportedPending > skippedTests.length) {
    errors.push(
      `[${tierName}] report declares ${reportedPending} pending/todo tests but only ${skippedTests.length} appeared in assertionResults (possible skipped suite)`
    );
  }

  checkAllowedSkips(
    tierName,
    skippedTests,
    tierConfig.allowedSkips,
    (skipped) => `[${tierName}] unexpected skipped test (${skipped.status}): ${skipped.file} :: ${skipped.fullTitle}`,
    errors
  );

  return {
    tier: tierName,
    format: "vitest",
    total,
    passed,
    failed,
    skipped: skippedTests.length,
    flaky: 0,
    errors,
  };
}

function collectPlaywrightTests(suites, parentTitles = [], inheritedFile = "") {
  const collected = [];
  const specFiles = new Set();
  for (const suite of suites || []) {
    const file = normalizePath(suite?.file || inheritedFile);
    if (file) specFiles.add(file);
    const title = suite?.title ? String(suite.title) : "";
    const titles = title ? [...parentTitles, title] : parentTitles;

    for (const spec of suite?.specs || []) {
      const specFile = normalizePath(spec?.file || file);
      if (specFile) specFiles.add(specFile);
      const specTitle = String(spec?.title || "");
      const fullTitle = [...titles, specTitle].filter(Boolean).join(" > ");
      for (const test of spec?.tests || []) {
        const annotations = Array.isArray(test?.annotations)
          ? test.annotations
              .filter((a) => a && (a.type === "skip" || a.type === "fixme"))
              .map((a) => String(a.description || ""))
          : [];
        collected.push({
          file: specFile,
          title: specTitle,
          fullTitle,
          status: String(test?.status || "unknown"),
          annotations,
        });
      }
    }

    const nested = collectPlaywrightTests(suite?.suites, titles, file);
    collected.push(...nested.tests);
    for (const f of nested.specFiles) specFiles.add(f);
  }
  return { tests: collected, specFiles };
}

function checkPlaywrightReport(tierName, data, tierConfig, options) {
  const errors = [];
  if (!data || typeof data.stats !== "object" || data.stats === null || !Array.isArray(data.suites)) {
    return {
      tier: tierName,
      format: "playwright",
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      flaky: 0,
      errors: [`[${tierName}] invalid Playwright JSON report: missing 'stats' or 'suites'`],
    };
  }

  const stats = data.stats;
  const passed = Number(stats.expected ?? 0);
  const failed = Number(stats.unexpected ?? 0);
  const skipped = Number(stats.skipped ?? 0);
  const flaky = Number(stats.flaky ?? 0);
  const total = passed + failed + skipped + flaky;
  const maxFlaky = typeof tierConfig.maxFlaky === "number" ? tierConfig.maxFlaky : 0;

  if (total === 0 || passed === 0) {
    errors.push(`[${tierName}] zero tests executed or passed (total=${total}, expected=${passed})`);
  }
  if (failed > 0) {
    errors.push(`[${tierName}] ${failed} unexpected Playwright test failure(s)`);
  }
  if (Array.isArray(data.errors) && data.errors.length > 0) {
    errors.push(`[${tierName}] ${data.errors.length} top-level Playwright error(s)`);
  }
  if (flaky > maxFlaky) {
    errors.push(`[${tierName}] ${flaky} flaky Playwright test(s) exceeded maxFlaky=${maxFlaky}`);
  }
  if (passed < tierConfig.minPassed) {
    errors.push(`[${tierName}] passed test count ${passed} dropped below committed floor ${tierConfig.minPassed}`);
  }

  const { tests, specFiles } = collectPlaywrightTests(data.suites);
  const skippedTests = [];
  let flakyCount = 0;

  for (const t of tests) {
    if (t.status === "expected") continue;
    if (t.status === "flaky") {
      flakyCount++;
      if (maxFlaky === 0) {
        errors.push(`[${tierName}] flaky test: ${t.file} :: ${t.fullTitle}`);
      }
      continue;
    }
    if (t.status === "unexpected") {
      errors.push(`[${tierName}] failed test: ${t.file} :: ${t.fullTitle}`);
      continue;
    }
    if (t.status === "skipped") {
      skippedTests.push(t);
      continue;
    }
    errors.push(`[${tierName}] unknown test status '${t.status}': ${t.file} :: ${t.fullTitle}`);
  }

  if (flakyCount > maxFlaky && flaky <= maxFlaky) {
    errors.push(`[${tierName}] ${flakyCount} flaky test(s) found in suites exceeded maxFlaky=${maxFlaky}`);
  }
  if (skipped > skippedTests.length) {
    errors.push(
      `[${tierName}] stats.skipped=${skipped} exceeds enumerated skipped tests (${skippedTests.length})`
    );
  }

  checkAllowedSkips(
    tierName,
    skippedTests,
    tierConfig.allowedSkips,
    (s) => {
      const annText = s.annotations.length > 0 ? ` [annotations: ${s.annotations.join("; ")}]` : "";
      return `[${tierName}] unexpected skipped test: ${s.file} :: ${s.fullTitle}${annText}`;
    },
    errors
  );

  const shouldCheckTestMatch =
    options.checkPlaywrightTestMatch !== false &&
    (options.checkPlaywrightTestMatch === true || tierConfig.checkPlaywrightTestMatch === true);

  if (shouldCheckTestMatch) {
    const tm = checkPlaywrightTestMatch(options.repoRoot);
    if (!tm.ok) {
      for (const e of tm.errors) errors.push(`[${tierName}] ${e}`);
    } else {
      const missingFromReport = tm.listedSpecs.filter((spec) => !specFiles.has(spec));
      if (missingFromReport.length > 0) {
        errors.push(
          `[${tierName}] Playwright spec file(s) listed in testMatch did not appear in report: ${missingFromReport.join(", ")}`
        );
      }
    }
  }

  return {
    tier: tierName,
    format: "playwright",
    total,
    passed,
    failed,
    skipped: skippedTests.length,
    flaky: Math.max(flaky, flakyCount),
    errors,
  };
}

function checkVpcscTranscriptReport(tierName, data, tierConfig) {
  const errors = [];
  if (!data || typeof data !== "object" || !Array.isArray(data.phases) || typeof data.result !== "string") {
    return {
      tier: tierName,
      format: "vpcsc-transcript",
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      flaky: 0,
      errors: [`[${tierName}] invalid vpcsc transcript report: missing 'phases' array or 'result' string`],
    };
  }

  let passed = 0;
  let failed = 0;
  const seenPhases = new Set();
  for (let i = 0; i < data.phases.length; i++) {
    const entry = data.phases[i];
    if (!entry || typeof entry !== "object" || typeof entry.phase !== "string" || entry.phase.length === 0 || typeof entry.ok !== "boolean") {
      failed++;
      errors.push(`[${tierName}] invalid phase entry at index ${i}`);
      continue;
    }
    if (seenPhases.has(entry.phase)) {
      errors.push(`[${tierName}] duplicate phase name in transcript: ${entry.phase}`);
    }
    seenPhases.add(entry.phase);
    if (entry.ok) {
      passed++;
    } else {
      failed++;
      errors.push(`[${tierName}] failed phase: ${entry.phase}`);
    }
  }

  const total = data.phases.length;
  if (total === 0 || passed === 0) {
    errors.push(`[${tierName}] zero phases executed or passed (total=${total}, passed=${passed})`);
  }
  if (data.result !== "PASS") {
    errors.push(`[${tierName}] transcript result was '${data.result}' (expected 'PASS')`);
  }
  if (passed < tierConfig.minPassed) {
    errors.push(`[${tierName}] passed phase count ${passed} dropped below committed floor ${tierConfig.minPassed}`);
  }

  return {
    tier: tierName,
    format: "vpcsc-transcript",
    total,
    passed,
    failed,
    skipped: 0,
    flaky: 0,
    errors,
  };
}

export function evaluateReports({
  reports,
  allowlist,
  repoRoot = DEFAULT_REPO_ROOT,
  checkPlaywrightTestMatch: checkTm = undefined,
}) {
  const validated = validateAllowlist(allowlist);
  const errors = [];
  const summaries = [];

  if (!Array.isArray(reports) || reports.length === 0) {
    errors.push("No reports specified (pass at least one --report <tier>=<path>)");
    return { ok: false, summaries, errors };
  }

  for (const entry of reports) {
    const { tier, path: reportPath } = entry;
    const tierConfig = validated.tiers[tier];
    if (!tierConfig) {
      errors.push(`Unknown tier '${tier}' (not defined in allow-list)`);
      continue;
    }
    if (!reportPath || !existsSync(reportPath)) {
      errors.push(`[${tier}] report file missing: ${reportPath || "<empty>"}`);
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(reportPath, "utf8"));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`[${tier}] failed to parse JSON report ${reportPath}: ${msg}`);
      continue;
    }

    let res;
    if (tierConfig.format === "vitest") {
      res = checkVitestReport(tier, parsed, tierConfig);
    } else if (tierConfig.format === "vpcsc-transcript") {
      res = checkVpcscTranscriptReport(tier, parsed, tierConfig);
    } else {
      res = checkPlaywrightReport(tier, parsed, tierConfig, {
        repoRoot,
        checkPlaywrightTestMatch: checkTm,
      });
    }
    summaries.push(res);
    errors.push(...res.errors);
  }

  if (checkTm === true && !summaries.some((s) => s.format === "playwright")) {
    const tm = checkPlaywrightTestMatch(repoRoot);
    if (!tm.ok) {
      errors.push(...tm.errors);
    }
  }

  return { ok: errors.length === 0, summaries, errors };
}

export function parseCliArgs(argv) {
  let allowlistPath = DEFAULT_ALLOWLIST_PATH;
  let repoRoot = DEFAULT_REPO_ROOT;
  let checkTm = undefined;
  const reports = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--allowlist") {
      allowlistPath = argv[++i];
      if (!allowlistPath) throw new Error("--allowlist requires a path");
    } else if (arg === "--repo-root") {
      repoRoot = argv[++i];
      if (!repoRoot) throw new Error("--repo-root requires a path");
    } else if (arg === "--report") {
      const spec = argv[++i];
      if (!spec || !spec.includes("=")) {
        throw new Error(`--report expects <tier>=<path>, got '${spec || ""}'`);
      }
      const eq = spec.indexOf("=");
      reports.push({ tier: spec.slice(0, eq), path: spec.slice(eq + 1) });
    } else if (arg === "--check-playwright-testmatch") {
      checkTm = true;
    } else if (arg === "--no-check-playwright-testmatch") {
      checkTm = false;
    } else if (arg === "--help" || arg === "-h") {
      return { help: true, allowlistPath, repoRoot, checkTm, reports };
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { help: false, allowlistPath, repoRoot, checkTm, reports };
}

function main(argv) {
  let parsedArgs;
  try {
    parsedArgs = parseCliArgs(argv);
  } catch (err) {
    console.error(`check-test-results: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  if (parsedArgs.help) {
    console.log(
      "Usage: node scripts/ci/check-test-results.mjs [--allowlist <file>] [--repo-root <dir>] [--check-playwright-testmatch | --no-check-playwright-testmatch] --report <tier>=<path> ..."
    );
    return 0;
  }

  if (!existsSync(parsedArgs.allowlistPath)) {
    console.error(`check-test-results: allow-list file missing: ${parsedArgs.allowlistPath}`);
    return 1;
  }

  let allowlist;
  try {
    allowlist = JSON.parse(readFileSync(parsedArgs.allowlistPath, "utf8"));
  } catch (err) {
    console.error(
      `check-test-results: failed to parse allow-list ${parsedArgs.allowlistPath}: ${err instanceof Error ? err.message : String(err)}`
    );
    return 1;
  }

  const result = evaluateReports({
    reports: parsedArgs.reports,
    allowlist,
    repoRoot: parsedArgs.repoRoot,
    checkPlaywrightTestMatch: parsedArgs.checkTm,
  });

  for (const s of result.summaries) {
    const status = s.errors.length === 0 ? "PASS" : "FAIL";
    console.log(
      `[${status}] ${s.tier} (${s.format}): total=${s.total} passed=${s.passed} failed=${s.failed} skipped=${s.skipped} flaky=${s.flaky}`
    );
  }

  if (!result.ok) {
    console.error("\ncheck-test-results FAILED:");
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    return 1;
  }

  console.log("check-test-results: OK");
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
