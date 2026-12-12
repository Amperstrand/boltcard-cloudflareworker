#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COVERAGE_TIERS } from "./config.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

export function loadIstanbulModules() {
  const repoReq = createRequire(path.join(REPO_ROOT, "package.json"));
  const covPkgPath = repoReq.resolve("@vitest/coverage-istanbul/package.json");
  const covReq = createRequire(covPkgPath);
  return {
    libCoverage: covReq("istanbul-lib-coverage"),
    libReport: covReq("istanbul-lib-report"),
    reports: covReq("istanbul-reports"),
  };
}

function normalizePathKey(filePath, rootDir) {
  const rel = path.isAbsolute(filePath) ? path.relative(rootDir, filePath) : filePath;
  return rel.split(path.sep).join("/").replace(/^\.\//, "");
}

export function checkMapCompatibility(tierFinals, rootDir = REPO_ROOT) {
  const tierNames = Object.keys(tierFinals);
  if (tierNames.length < 2) {
    return { compatible: true, issues: [] };
  }

  const issues = [];
  const normalizedByTier = {};
  for (const tier of tierNames) {
    const map = new Map();
    for (const [k, v] of Object.entries(tierFinals[tier])) {
      map.set(normalizePathKey(k, rootDir), v);
    }
    normalizedByTier[tier] = map;
  }

  const baseTier = tierNames[0];
  const baseMap = normalizedByTier[baseTier];

  for (const tier of tierNames.slice(1)) {
    const otherMap = normalizedByTier[tier];
    for (const rel of baseMap.keys()) {
      if (!otherMap.has(rel)) {
        issues.push(`file ${rel} present in ${baseTier} but missing in ${tier}`);
      }
    }
    for (const rel of otherMap.keys()) {
      if (!baseMap.has(rel)) {
        issues.push(`file ${rel} present in ${tier} but missing in ${baseTier}`);
      }
    }
    for (const [rel, baseEntry] of baseMap.entries()) {
      const otherEntry = otherMap.get(rel);
      if (!otherEntry) continue;
      if (JSON.stringify(baseEntry.statementMap) !== JSON.stringify(otherEntry.statementMap)) {
        issues.push(`statementMap mismatch for ${rel} between ${baseTier} and ${tier}`);
      }
      if (JSON.stringify(baseEntry.branchMap) !== JSON.stringify(otherEntry.branchMap)) {
        issues.push(`branchMap mismatch for ${rel} between ${baseTier} and ${tier}`);
      }
      if (JSON.stringify(baseEntry.fnMap) !== JSON.stringify(otherEntry.fnMap)) {
        issues.push(`fnMap mismatch for ${rel} between ${baseTier} and ${tier}`);
      }
    }
  }

  return { compatible: issues.length === 0, issues };
}

export function mergeCoverageTiers(options = {}) {
  const rootDir = options.rootDir ?? REPO_ROOT;
  const coverageDir = options.coverageDir ?? path.join(rootDir, "coverage");
  const tiers = options.tiers ?? COVERAGE_TIERS;
  const outDir = options.outDir ?? path.join(coverageDir, "merged");
  const printSummary = options.printSummary ?? true;

  const tierFinals = {};
  for (const tier of tiers) {
    const finalPath = path.join(coverageDir, tier, "coverage-final.json");
    if (!existsSync(finalPath)) {
      throw new Error(`Missing coverage-final.json for tier "${tier}": ${finalPath}`);
    }
    const raw = JSON.parse(readFileSync(finalPath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length === 0) {
      throw new Error(`Empty or invalid coverage-final.json for tier "${tier}": ${finalPath}`);
    }
    tierFinals[tier] = raw;
  }

  const compat = checkMapCompatibility(tierFinals, rootDir);
  if (!compat.compatible) {
    const sample = compat.issues.slice(0, 10).join("\n  - ");
    throw new Error(
      `Cannot merge coverage across tiers (${compat.issues.length} incompatibility issue(s)):\n  - ${sample}`
    );
  }

  const { libCoverage, libReport, reports } = loadIstanbulModules();
  const mergedMap = libCoverage.createCoverageMap({});
  for (const tier of tiers) {
    mergedMap.merge(structuredClone(tierFinals[tier]));
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const ctx = libReport.createContext({
    dir: outDir,
    coverageMap: mergedMap,
  });

  const reporterList = printSummary
    ? ["json", "json-summary", "html", "text-summary"]
    : ["json", "json-summary", "html"];
  for (const name of reporterList) {
    reports.create(name).execute(ctx);
  }

  return {
    outDir,
    tiers,
    fileCount: mergedMap.files().length,
    summary: mergedMap.getCoverageSummary().toJSON(),
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const result = mergeCoverageTiers();
    console.log(
      `Merged coverage (${result.tiers.join(" + ")}) -> ${path.relative(REPO_ROOT, result.outDir)} (${result.fileCount} files)`
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
