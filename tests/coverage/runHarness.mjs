import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { COVERAGE_NO_EXECUTABLE_STATEMENTS } from "../../scripts/coverage/config.mjs";
import { runGuardedNodeAsync } from "./guardedSpawn.mjs";

const REAL_REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const SCRIPTS_DIR = path.join(REAL_REPO_ROOT, "scripts", "coverage");

// One file per `COVERAGE_INCLUDE` glob and per critical area, plus the two
// excluded cases (`**/*.d.ts`, `durableObjects/cardReplay/routes.ts`).
export const TEMP_SOURCE_FILES = [
  "index.ts",
  "boltCardHelper.ts",
  "cryptoutils.ts",
  "getUidConfig.ts",
  "keygenerator.ts",
  "rateLimiter.ts",
  "replayProtection.ts",
  "handlers/topupHandler.ts",
  "handlers/otherHandler.ts",
  "routes/api.ts",
  "middleware/operatorAuth.ts",
  "utils/cmacScan.ts",
  "card/doFacade.ts",
  "durableObjects/CardReplayStore.ts",
  "durableObjects/cardReplay/balanceHandlers.ts",
  "durableObjects/cardReplay/routes.ts",
  "templates/page.ts",
  "static/js/registry.ts",
  "static/pwa-assets.ts",
  "utils/example.d.ts",
];

/** The temp files a report carries: included, minus the excluded and the two without executable statement. */
export const TEMP_REPORTED_FILES = TEMP_SOURCE_FILES.filter(
  (f) => !COVERAGE_NO_EXECUTABLE_STATEMENTS.includes(f) && f !== "durableObjects/cardReplay/routes.ts" && !f.endsWith(".d.ts")
).sort();

const STUB_VITEST = `import { appendFileSync, cpSync, mkdirSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
appendFileSync(process.env.STUB_CALLS_FILE, JSON.stringify(args) + "\\n");
const cfgIdx = args.indexOf("--config");
const cfg = cfgIdx >= 0 ? args[cfgIdx + 1] : "vitest.config.js";
const tier = cfg.includes(".do.") ? "do" : cfg.includes(".integration.") ? "integration" : "unit";
if (process.env.STUB_EXIT === undefined || process.env.STUB_EXIT === "0") {
  const outDir = path.join(process.env.STUB_REPO_ROOT, "coverage", tier);
  mkdirSync(outDir, { recursive: true });
  cpSync(path.join(process.env.STUB_REPO_ROOT, ".stub-reports", tier), outDir, { recursive: true });
}
process.exit(Number(process.env.STUB_EXIT ?? "0"));
`;

// Two statements per file. `unit` covers the two outside durableObjects/,
// `do` the two inside it, `integration` one of each: merging then covers all.
function statementCounts(tier, rel) {
  const inDo = rel.startsWith("durableObjects/");
  if (tier === "unit") return inDo ? [0, 0] : [1, 1];
  if (tier === "do") return inDo ? [1, 1] : [0, 0];
  return [1, 0];
}

function metric(covered, total) {
  const pct = total <= 0 ? 100 : Math.floor((10000 * covered) / total) / 100;
  return { total, covered, skipped: 0, pct };
}

function writeTierReports(root) {
  for (const tier of ["unit", "do", "integration"]) {
    const summary = {};
    const final = {};
    const totals = { lines: [0, 0], statements: [0, 0], functions: [0, 0], branches: [0, 0] };
    for (const rel of TEMP_REPORTED_FILES) {
      const abs = path.join(root, rel);
      const counts = statementCounts(tier, rel);
      const covered = counts.filter((c) => c > 0).length;
      summary[abs] = {
        lines: metric(covered, 2),
        statements: metric(covered, 2),
        functions: metric(covered, 1),
        branches: metric(0, 0),
      };
      totals.lines[0] += 2;
      totals.lines[1] += covered;
      totals.statements[0] += 2;
      totals.statements[1] += covered;
      totals.functions[0] += 1;
      totals.functions[1] += covered;
      const span = (line) => ({ start: { line, column: 0 }, end: { line, column: 10 } });
      final[abs] = {
        path: abs,
        statementMap: { "0": span(1), "1": span(2) },
        fnMap: { "0": { name: "fn", decl: span(1).start, loc: { start: { line: 1, column: 0 }, end: { line: 2, column: 10 } } } },
        branchMap: {},
        s: { "0": counts[0], "1": counts[1] },
        f: { "0": covered > 0 ? 1 : 0 },
        b: {},
      };
    }
    summary.total = {
      lines: metric(totals.lines[1], totals.lines[0]),
      statements: metric(totals.statements[1], totals.statements[0]),
      functions: metric(totals.functions[1], totals.functions[0]),
      branches: metric(0, 0),
    };
    const dir = path.join(root, ".stub-reports", tier);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "coverage-summary.json"), JSON.stringify(summary));
    writeFileSync(path.join(dir, "coverage-final.json"), JSON.stringify(final));
  }
}

/** Walk up from a resolved entry file to the directory holding its package.json. */
function packageDir(entryPath) {
  let dir = path.dirname(entryPath);
  while (!existsSync(path.join(dir, "package.json"))) {
    dir = path.dirname(dir);
  }
  return dir;
}

/**
 * An isolated repository with copies of scripts/coverage/*.mjs, a small source
 * tree, prebuilt per-tier reports, and a stub `vitest` that records its
 * arguments and copies the report of the tier it was asked to run.
 */
export function createTempCoverageRepo() {
  const root = mkdtempSync(path.join(tmpdir(), "bcw-cov-run-"));
  mkdirSync(path.join(root, "scripts", "coverage"), { recursive: true });
  for (const file of readdirSync(SCRIPTS_DIR)) {
    if (file.endsWith(".mjs")) {
      copyFileSync(path.join(SCRIPTS_DIR, file), path.join(root, "scripts", "coverage", file));
    }
  }
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "stub-coverage-repo", type: "module" }, null, 2));
  for (const rel of TEMP_SOURCE_FILES) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, rel.endsWith(".d.ts") ? "export declare const example: string;\n" : "export const example = 1;\n");
  }
  writeTierReports(root);

  // The glob libraries and the Istanbul provider resolve from the temp root
  // through symlinks to the real packages, as they do in the real repository.
  const realReq = createRequire(path.join(REAL_REPO_ROOT, "package.json"));
  const vitestReq = createRequire(realReq.resolve("vitest/package.json"));
  const links = [
    [path.join("node_modules", "picomatch"), packageDir(vitestReq.resolve("picomatch"))],
    [path.join("node_modules", "tinyglobby"), packageDir(vitestReq.resolve("tinyglobby"))],
    [
      path.join("node_modules", "@vitest", "coverage-istanbul"),
      path.dirname(realReq.resolve("@vitest/coverage-istanbul/package.json")),
    ],
  ];
  for (const [link, realDir] of links) {
    mkdirSync(path.dirname(path.join(root, link)), { recursive: true });
    symlinkSync(realDir, path.join(root, link), "dir");
  }

  const stubVitestRoot = path.join(root, "node_modules", "vitest");
  mkdirSync(stubVitestRoot, { recursive: true });
  writeFileSync(
    path.join(stubVitestRoot, "package.json"),
    JSON.stringify({ name: "vitest", version: "0.0.0-stub", type: "module", exports: { "./package.json": "./package.json" } })
  );
  writeFileSync(path.join(stubVitestRoot, "vitest.mjs"), STUB_VITEST);

  const callsFile = path.join(root, ".stub-calls.log");
  writeFileSync(callsFile, "");

  // Asynchronous so that tests which spawn processes can run at the same time
  // (a synchronous wait would block this worker's event loop).
  /**
   * @param {string} mode
   * @param {string[]} [args]
   * @param {Record<string, string>} [extraEnv]
   * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
   */
  function run(mode, args = [], extraEnv = {}) {
    return runGuardedNodeAsync([path.join(root, "scripts", "coverage", "run.mjs"), mode, ...args], {
      cwd: root,
      env: { STUB_CALLS_FILE: callsFile, STUB_REPO_ROOT: root, ...extraEnv },
    });
  }

  /** @returns {string[][]} the recorded argument lists of every stubbed vitest run */
  function vitestCalls() {
    return readFileSync(callsFile, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line));
  }

  return {
    root,
    run,
    vitestCalls,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
