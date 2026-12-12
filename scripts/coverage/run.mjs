#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mergeCoverageTiers } from "./merge.mjs";
import { runRatchet } from "./ratchet.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

const TIER_CONFIGS = {
  unit: [],
  do: ["--config", "vitest.do.config.js"],
  integration: ["--config", "vitest.integration.config.js"],
};

function resolveVitestBin() {
  const req = createRequire(path.join(REPO_ROOT, "package.json"));
  const vitestPkg = req.resolve("vitest/package.json");
  return path.join(path.dirname(vitestPkg), "vitest.mjs");
}

function hasMaxWorkersFlag(args) {
  return args.some((a) => a === "--maxWorkers" || a.startsWith("--maxWorkers=") || a === "--max-workers" || a.startsWith("--max-workers="));
}

function runVitestTier(tier, extraArgs) {
  const vitestBin = resolveVitestBin();
  const args = ["run", ...TIER_CONFIGS[tier], "--coverage"];
  if (!hasMaxWorkersFlag(extraArgs)) {
    args.push("--maxWorkers=2");
  }
  args.push(...extraArgs);

  const res = spawnSync(process.execPath, [vitestBin, ...args], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
  if (res.error) {
    throw res.error;
  }
  return res.status ?? 1;
}

function main(argv) {
  return run(argv).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

async function run(argv) {
  const mode = argv[0];
  const rawRest = argv.slice(1);
  const sepIdx = rawRest.indexOf("--");
  const controlArgs = sepIdx === -1 ? rawRest : rawRest.slice(0, sepIdx);
  const vitestExtra = sepIdx === -1 ? [] : rawRest.slice(sepIdx + 1);

  let baselinePath;
  let tolerance;
  let updateBaseline = false;
  const passthrough = [];
  for (let i = 0; i < controlArgs.length; i++) {
    const arg = controlArgs[i];
    if (arg === "--baseline") {
      baselinePath = path.resolve(controlArgs[++i]);
    } else if (arg === "--tolerance") {
      tolerance = Number(controlArgs[++i]);
    } else if (arg === "--update-baseline") {
      updateBaseline = true;
    } else {
      passthrough.push(arg);
    }
  }
  const extraVitestArgs = [...passthrough, ...vitestExtra];

  if (mode === "unit" || mode === "do" || mode === "integration") {
    const rc = runVitestTier(mode, extraVitestArgs);
    if (rc !== 0) process.exit(rc);
    const outcome = await runRatchet({
      tier: mode,
      ...(baselinePath ? { baselinePath } : {}),
      ...(tolerance !== undefined ? { tolerance } : {}),
      updateBaseline,
    });
    process.exit(outcome.ok ? 0 : 1);
  }

  if (mode === "all") {
    for (const tier of ["unit", "do", "integration"]) {
      const rc = runVitestTier(tier, extraVitestArgs);
      if (rc !== 0) process.exit(rc);
    }
    mergeCoverageTiers({ printSummary: true });
    const outcome = await runRatchet({
      tier: "all",
      ...(baselinePath ? { baselinePath } : {}),
      ...(tolerance !== undefined ? { tolerance } : {}),
      updateBaseline,
    });
    process.exit(outcome.ok ? 0 : 1);
  }

  console.error("Usage: node scripts/coverage/run.mjs <unit|do|integration|all> [--baseline <path>] [--tolerance <num>] [--update-baseline] [-- ...vitestArgs]");
  process.exit(2);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2));
}
