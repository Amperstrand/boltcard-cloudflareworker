import { beforeAll, describe, it, expect } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import {
  ALL_BASELINE_SCOPES,
  COVERAGE_EXCLUDE,
  COVERAGE_GENERATED_MODULES,
  COVERAGE_INCLUDE,
  COVERAGE_METRICS,
  COVERAGE_NO_EXECUTABLE_STATEMENTS,
  COVERAGE_TYPE_ONLY_EXCLUDES,
  CRITICAL_AREAS,
  DEFAULT_SCOPE_TOLERANCES,
  DEFAULT_TOLERANCE,
  createCoverageConfig,
} from "../../scripts/coverage/config.mjs";
import { checkBaselineFilesAgainstDisk, validateBaselineTier } from "../../scripts/coverage/ratchet.mjs";
import { listIncludedSourceFiles } from "../../scripts/coverage/sourceFiles.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const BASELINE_PATH = path.join(REPO_ROOT, "tests", "coverage", "baseline.json");

type MetricName = "lines" | "statements" | "functions" | "branches";
interface AreaBaseline extends Record<MetricName, number> {
  fileCount: number;
  counts: Record<MetricName, number>;
}
interface TierBaselineJson {
  tolerance: number;
  total: Record<MetricName, number>;
  counts: Record<MetricName, number>;
  areas: Record<string, AreaBaseline>;
  files: string[];
}
interface BaselineJson {
  version: number;
  provider: string;
  tolerance: number;
  tiers: Record<string, TierBaselineJson>;
}

function readBaseline(): BaselineJson {
  return JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as BaselineJson;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

function loadEsbuild() {
  const repoReq = createRequire(path.join(REPO_ROOT, "package.json"));
  const vitestReq = createRequire(repoReq.resolve("vitest/package.json"));
  return vitestReq("esbuild") as {
    build: (options: Record<string, unknown>) => Promise<{
      metafile: { inputs: Record<string, unknown> };
      outputFiles: { text: string }[];
    }>;
    transform: (input: string, options: Record<string, unknown>) => Promise<{ code: string }>;
  };
}

describe("committed coverage configuration", () => {
  it("createCoverageConfig selects the Istanbul provider, the explicit include list, and every report format", () => {
    const config = createCoverageConfig("./coverage/unit");
    expect(config.provider).toBe("istanbul");
    expect(config.include).toEqual(COVERAGE_INCLUDE);
    expect(config.exclude).toEqual(COVERAGE_EXCLUDE);
    expect(config.reportsDirectory).toBe("./coverage/unit");
    expect(config.reporter).toEqual(["text", "json", "json-summary", "html"]);
    expect(config.clean).toBe(true);
    expect(COVERAGE_METRICS).toEqual(["lines", "statements", "functions", "branches"]);
    expect(ALL_BASELINE_SCOPES).toEqual(["unit", "do", "integration", "merged"]);
    expect(DEFAULT_TOLERANCE).toBe(0.1);
  });

  it("lists the Worker source explicitly, including the files the ratchet must never lose", () => {
    for (const required of [
      "cryptoutils.ts",
      "keygenerator.ts",
      "getUidConfig.ts",
      "durableObjects/**/*.ts",
      "middleware/**/*.ts",
      "handlers/**/*.ts",
    ]) {
      expect(COVERAGE_INCLUDE, `coverage.include lacks ${required}`).toContain(required);
    }
    for (const pattern of COVERAGE_INCLUDE) {
      expect(pattern, `${pattern} would pull test or tooling code into the report`).not.toMatch(/^(tests|scripts|coverage)\//);
    }
  });

  it("wires each vitest config through createCoverageConfig for its own report directory", () => {
    const wiring: ReadonlyArray<readonly [string, string]> = [
      ["vitest.config.js", "./coverage/unit"],
      ["vitest.do.config.js", "./coverage/do"],
      ["vitest.integration.config.js", "./coverage/integration"],
    ];
    for (const [file, directory] of wiring) {
      const source = readFileSync(path.join(REPO_ROOT, file), "utf8");
      expect(source, `${file} missing coverage block`).toContain(`coverage: createCoverageConfig("${directory}")`);
      expect(source, `${file} does not import the shared coverage config`).toContain(
        'import { createCoverageConfig } from "./scripts/coverage/config.mjs"'
      );
      expect(source, `${file} must stay on the Istanbul provider`).not.toContain("@vitest/coverage-v8");
    }
  });

  it("keeps the coverage provider a pinned devDependency and out of the default test commands", () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
      scripts: Record<string, string>;
    };

    expect(pkg.dependencies["@vitest/coverage-istanbul"]).toBeUndefined();
    expect(pkg.devDependencies["@vitest/coverage-istanbul"]).toBe("4.1.12");
    expect(pkg.devDependencies["@vitest/coverage-v8"]).toBeUndefined();

    for (const script of ["test", "test:do", "test:integration", "test:all"]) {
      expect(pkg.scripts[script], `${script} must not collect coverage`).not.toContain("coverage");
    }

    expect(pkg.scripts["test:coverage"]).toBe("node scripts/coverage/run.mjs unit");
    expect(pkg.scripts["test:coverage:do"]).toBe("node scripts/coverage/run.mjs do");
    expect(pkg.scripts["test:coverage:integration"]).toBe("node scripts/coverage/run.mjs integration");
    expect(pkg.scripts["coverage:check"]).toBe("node scripts/coverage/run.mjs all");
  });
});

describe("committed coverage baseline", () => {
  it("is valid for every scope, has no stale entries against coverage.include on disk, and leaves new files to the ratchet", async () => {
    const onDisk = await listIncludedSourceFiles(REPO_ROOT);
    const baseline = readBaseline();

    expect(baseline.version).toBe(1);
    expect(baseline.provider).toBe("istanbul");
    expect(baseline.tolerance).toBe(DEFAULT_TOLERANCE);
    expect(Object.keys(baseline.tiers)).toEqual(ALL_BASELINE_SCOPES);

    const noExecutable = COVERAGE_NO_EXECUTABLE_STATEMENTS.slice().sort();
    expect(noExecutable).toEqual(["cryptoutils.ts", "replayProtection.ts"]);
    const expectedFiles = onDisk.filter((f) => !noExecutable.includes(f));

    expect(onDisk).toEqual([...expectedFiles, ...noExecutable].sort());
    expect(onDisk.length).toBeGreaterThan(100);
    expect(expectedFiles).toContain("keygenerator.ts");
    expect(expectedFiles).toContain("getUidConfig.ts");
    expect(expectedFiles).toContain("durableObjects/CardReplayStore.ts");

    for (const scope of ALL_BASELINE_SCOPES) {
      const tier = baseline.tiers[scope];
      expect(validateBaselineTier(scope, tier), `${scope} baseline invalid`).toEqual([]);
      expect(tier!.tolerance, `${scope} baseline tolerance`).toBe(
        DEFAULT_SCOPE_TOLERANCES[scope as keyof typeof DEFAULT_SCOPE_TOLERANCES]
      );
      const diskCheck = checkBaselineFilesAgainstDisk({
        baselineFiles: tier!.files,
        onDisk,
        noExecutableStatements: COVERAGE_NO_EXECUTABLE_STATEMENTS,
      });
      expect(diskCheck.staleEntries, `${scope} baseline has stale entries no longer matched on disk`).toEqual([]);
      expect(tier!.files).toEqual([...new Set(tier!.files)].sort());
      expect(tier!.files.every((f) => !f.startsWith("/") && !f.includes("\\"))).toBe(true);
      for (const area of CRITICAL_AREAS) {
        expect(tier!.areas[area.name], `${scope} baseline lacks area ${area.name}`).toBeDefined();
        expect(tier!.areas[area.name]!.fileCount, `${scope} area ${area.name}`).toBeGreaterThan(0);
      }
    }
  });

  it("flags stale baseline entries and narrowed include sets while allowing new files on disk", () => {
    const baselineFiles = ["handlers/topupHandler.ts", "index.ts"];
    const withNewFile = checkBaselineFilesAgainstDisk({
      baselineFiles,
      onDisk: ["cryptoutils.ts", "handlers/newFeature.ts", "handlers/topupHandler.ts", "index.ts", "replayProtection.ts"],
      noExecutableStatements: COVERAGE_NO_EXECUTABLE_STATEMENTS,
    });
    expect(withNewFile.staleEntries).toEqual([]);
    expect(withNewFile.newOnDisk).toEqual(["handlers/newFeature.ts"]);

    const narrowedOrRemoved = checkBaselineFilesAgainstDisk({
      baselineFiles,
      onDisk: ["cryptoutils.ts", "index.ts", "replayProtection.ts"],
      noExecutableStatements: COVERAGE_NO_EXECUTABLE_STATEMENTS,
    });
    expect(narrowedOrRemoved.staleEntries).toEqual(["handlers/topupHandler.ts"]);
    expect(narrowedOrRemoved.newOnDisk).toEqual([]);
  });

  it("defines the financially and security-critical areas and each of them matches files on disk", async () => {
    const onDisk = await listIncludedSourceFiles(REPO_ROOT);
    expect(CRITICAL_AREAS.map((a) => a.name)).toEqual([
      "durableObjects/cardReplay",
      "durableObjects/CardReplayStore",
      "crypto",
      "keygenerator.ts",
      "getUidConfig.ts",
      "middleware",
      "financial-handlers",
    ]);
    for (const area of CRITICAL_AREAS) {
      expect(area.description.length).toBeGreaterThan(10);
      expect(onDisk.filter((f) => area.match(f)).length, `area ${area.name} matches nothing`).toBeGreaterThan(0);
    }
    const areaNamed = (name: string) => CRITICAL_AREAS.find((a) => a.name === name);
    expect(areaNamed("crypto")!.match("cryptoutils.ts")).toBe(true);
    expect(areaNamed("crypto")!.match("boltCardHelper.ts")).toBe(true);
    expect(areaNamed("crypto")!.match("keygenerator.ts")).toBe(false);
    expect(areaNamed("durableObjects/CardReplayStore")!.match("durableObjects/CardReplayStore.ts")).toBe(true);
    expect(areaNamed("durableObjects/CardReplayStore")!.match("durableObjects/cardReplay/balanceHandlers.ts")).toBe(false);
    expect(areaNamed("durableObjects/cardReplay")!.match("durableObjects/cardReplay/balanceHandlers.ts")).toBe(true);
    for (const moneyHandler of [
      "handlers/topupHandler.ts",
      "handlers/posChargeHandler.ts",
      "handlers/refundHandler.ts",
      "handlers/voidHandler.ts",
      "handlers/lnurlwHandler.ts",
      "handlers/lnurlPayHandler.ts",
    ]) {
      expect(areaNamed("financial-handlers")!.match(moneyHandler), moneyHandler).toBe(true);
    }
    expect(areaNamed("keygenerator.ts")!.match("keygenerator.ts")).toBe(true);
    expect(areaNamed("getUidConfig.ts")!.match("getUidConfig.ts")).toBe(true);
    expect(areaNamed("middleware")!.match("middleware/withOperatorAuth.ts")).toBe(true);
  });

  it("allow-lists only files that really are re-export-only", () => {
    for (const rel of COVERAGE_NO_EXECUTABLE_STATEMENTS) {
      expect(COVERAGE_INCLUDE, `${rel} is allow-listed but not included`).toContain(rel);
      const statements = stripComments(readFileSync(path.join(REPO_ROOT, rel), "utf8"))
        .split(";")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      expect(statements.length).toBeGreaterThan(0);
      for (const statement of statements) {
        expect(statement, `${rel} has code other than re-exports; remove it from COVERAGE_NO_EXECUTABLE_STATEMENTS`).toMatch(
          /^export\s+(type\s+)?\{[^}]*\}\s+from\s+["'][^"']+["']$/
        );
      }
    }
  });

  it("excludes by name only *.d.ts, generated modules, and files that emit zero runtime JavaScript", async () => {
    expect(COVERAGE_EXCLUDE).toEqual(["**/*.d.ts", ...COVERAGE_TYPE_ONLY_EXCLUDES, ...COVERAGE_GENERATED_MODULES]);
    expect(COVERAGE_TYPE_ONLY_EXCLUDES).toContain("durableObjects/cardReplay/routes.ts");
    const esbuild = loadEsbuild();
    for (const rel of COVERAGE_TYPE_ONLY_EXCLUDES) {
      const source = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      const transformed = await esbuild.transform(source, { loader: "ts" });
      expect(
        stripComments(transformed.code).trim(),
        `${rel} emits runtime JavaScript; remove it from COVERAGE_TYPE_ONLY_EXCLUDES`
      ).toBe("");
    }
  });
});

describe("coverage tooling stays out of the Worker bundle", () => {
  let bundleInputs: string[] = [];
  let bundleText = "";

  beforeAll(async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "bcw-cov-bundle-"));
    try {
      const esbuild = loadEsbuild();
      const res = await esbuild.build({
        absWorkingDir: REPO_ROOT,
        entryPoints: ["index.ts"],
        bundle: true,
        write: false,
        format: "esm",
        platform: "browser",
        target: "es2022",
        conditions: ["workerd", "worker", "browser"],
        external: ["cloudflare:*"],
        metafile: true,
        logLevel: "error",
      });
      bundleInputs = Object.keys(res.metafile.inputs);
      bundleText = res.outputFiles.map((f) => f.text).join("");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("never pulls @vitest/coverage-istanbul or instrumentation dependencies into the bundle built from index.ts", () => {
    expect(bundleInputs).toContain("index.ts");
    expect(bundleInputs.filter((p) => /istanbul|@vitest\/coverage|\bvitest\b|@babel|magicast/i.test(p))).toEqual([]);
    expect(bundleText.length).toBeGreaterThan(1_000_000);
    expect(bundleText).not.toMatch(/istanbul|@vitest\/coverage|__coverage__/i);
  });

  it("covers every file the bundle takes from this repository, except the generated data modules listed by name", async () => {
    const onDisk = await listIncludedSourceFiles(REPO_ROOT);
    const fromRepo = bundleInputs.filter((p) => !p.startsWith("node_modules/") && !p.includes("/node_modules/"));
    expect(fromRepo.length).toBeGreaterThan(100);
    const uncovered = fromRepo.filter((p) => !onDisk.includes(p)).sort();
    // Equality in both directions: nothing else may be uncovered, and every
    // listed generated module must still be a bundle input (no stale entries).
    expect(uncovered).toEqual([...COVERAGE_GENERATED_MODULES].sort());
    for (const generated of COVERAGE_GENERATED_MODULES) {
      expect(COVERAGE_EXCLUDE, `${generated} must be excluded by name`).toContain(generated);
    }
  });
});

describe(".github/workflows/coverage.yml", () => {
  const raw = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "coverage.yml"), "utf8");
  const triggers = raw.match(/^on:\r?\n((?:[ \t]+.*\r?\n)+)/m)?.[1] ?? "";

  it("runs nightly and on request only, never on a pull request", () => {
    expect(triggers, "on: block not found").not.toBe("");
    expect(triggers).toMatch(/^[ \t]+schedule:\r?\n/m);
    expect(triggers).toMatch(/^[ \t]+workflow_dispatch:/m);
    expect(triggers).not.toMatch(/^[ \t]+(?:push|pull_request|pull_request_target):/m);
    expect(raw).toMatch(/cron: "\d+ \d+ \* \* \*"/);
  });

  it("runs the tiers only through the ratchet script and lets a ratchet failure fail the job", () => {
    expect(raw).toContain("run: npm run coverage:check");
    expect(raw).not.toMatch(/npm test\b|npx vitest run|npm run test:coverage/);
    expect(raw).not.toMatch(/continue-on-error/);
    expect(raw).not.toContain("--update-baseline");
    expect(raw).toContain("pnpm install --frozen-lockfile");
  });

  it("uploads the reports even when the ratchet fails, so a red run can be inspected", () => {
    const uploadIdx = raw.indexOf("uses: actions/upload-artifact@");
    expect(uploadIdx).toBeGreaterThan(0);
    const preceding = raw.slice(0, uploadIdx);
    expect(preceding.trimEnd().endsWith("if: always()")).toBe(true);
    expect(raw).toContain("path: coverage/");
  });
});

describe("the coverage tests on a continuous-integration runner", () => {
  // The GitHub-hosted runner has no unprivileged network namespaces. A test that
  // skips without them is skipped in CI, and CI fails on every skipped test that
  // is not on scripts/ci/skip-allowlist.json. A test asserts what holds on the
  // host it runs on instead.
  it("contain nothing that skips, on any host", () => {
    const files = readdirSync(import.meta.dirname)
      .filter((f) => /\.test\.(?:ts|js|mjs)$/.test(f))
      .sort();
    expect(files).toContain("config.test.ts");
    expect(files).toContain("ratchet.test.ts");
    for (const file of files) {
      const source = stripComments(readFileSync(path.join(import.meta.dirname, file), "utf8"));
      expect(source, `${file} contains a skip, a todo or a runIf; assert the behaviour of the host instead`).not.toMatch(
        /\.(?:skip|todo|runIf)(?:\.[a-z]+)*\s*\(|\.skipIf\s*\(/
      );
    }
  });
});
