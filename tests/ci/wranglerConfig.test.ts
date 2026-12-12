import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const WRANGLER_TOML_PATH = path.join(REPO_ROOT, "wrangler.toml");
const VENUE_DEPLOYMENT_DOC_PATH = path.join(REPO_ROOT, "docs", "VENUE-DEPLOYMENT.md");

const NON_VAR_TOP_LEVEL_KEYS = [
  "routes",
  "route",
  "workers_dev",
  "kv_namespaces",
  "durable_objects",
  "migrations",
  "observability",
  "triggers",
] as const;

interface WranglerEnvConfig {
  name?: unknown;
  workers_dev?: unknown;
  routes?: unknown;
  vars?: Record<string, unknown>;
}

interface WranglerTomlDoc extends WranglerEnvConfig {
  env?: Record<string, WranglerEnvConfig>;
}

function parseTomlString(content: string, sourceLabel: string): Record<string, unknown> {
  const py = [
    "import json, sys, tomllib",
    "print(json.dumps(tomllib.loads(sys.stdin.read())))",
  ].join("\n");
  let out: string;
  try {
    out = execFileSync("python3", ["-c", py], {
      input: content,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr =
      error instanceof Error && "stderr" in error
        ? String((error as { stderr?: unknown }).stderr)
        : String(error);
    throw new Error(
      `tests/ci/wranglerConfig.test.ts failed to parse ${sourceLabel} via python3 tomllib (requires Python 3.11+ on PATH). Parser output: ${stderr.slice(0, 300)}`
    );
  }
  return JSON.parse(out) as Record<string, unknown>;
}

function parseWranglerToml(): WranglerTomlDoc {
  const raw = readFileSync(WRANGLER_TOML_PATH, "utf8");
  return parseTomlString(raw, "wrangler.toml") as WranglerTomlDoc;
}

function assertEnvironmentRouting(
  envName: string,
  envConfig: WranglerEnvConfig | undefined,
  expectedRoutes: string[]
): void {
  expect(envConfig, `${envName} configuration table is missing`).toBeDefined();
  const cfg = envConfig!;

  expect(
    Object.prototype.hasOwnProperty.call(cfg, "routes"),
    `${envName}: routes must be a top-level key of that environment, not nested under [vars]`
  ).toBe(true);
  expect(cfg.routes, `${envName}: routes`).toEqual(expectedRoutes);

  expect(cfg.workers_dev, `${envName}: workers_dev must be false`).toBe(false);

  expect(cfg.vars && typeof cfg.vars === "object" && !Array.isArray(cfg.vars), `${envName}: vars table missing`).toBe(
    true
  );
  const vars = cfg.vars!;
  expect(
    Object.prototype.hasOwnProperty.call(vars, "routes"),
    `${envName}: vars must not contain a misplaced routes key`
  ).toBe(false);
  for (const key of NON_VAR_TOP_LEVEL_KEYS) {
    expect(
      Object.prototype.hasOwnProperty.call(vars, key),
      `${envName}: vars must not contain top-level Wrangler key "${key}"`
    ).toBe(false);
  }
}

describe("wrangler.toml route and environment structure", () => {
  it("keeps TOML table scoping intact when routes is placed below [vars]", () => {
    const broken = [
      'name = "example-worker"',
      "workers_dev = false",
      "[vars]",
      'CURRENCY_LABEL = "credits"',
      'routes = ["https://example.com/*"]',
    ].join("\n");
    const parsed = parseTomlString(broken, "inline-fixture") as WranglerTomlDoc;
    expect(parsed.routes).toBeUndefined();
    expect(parsed.vars?.routes).toEqual(["https://example.com/*"]);
  });

  it("declares routes at top level (not under [vars]) with workers_dev = false for production", () => {
    const config = parseWranglerToml();
    assertEnvironmentRouting("top-level (production)", config, ["https://boltcardpoc.psbt.me/*"]);
  });

  it("declares routes at top level (not under [env.staging.vars]) with workers_dev = false for env.staging", () => {
    const config = parseWranglerToml();
    assertEnvironmentRouting("env.staging", config.env?.staging, ["https://boltcard-staging.psbt.me/*"]);
  });

  it("keeps routes above [vars] in the docs/VENUE-DEPLOYMENT.md wrangler.toml example", () => {
    const doc = readFileSync(VENUE_DEPLOYMENT_DOC_PATH, "utf8");
    const match = doc.match(/Edit `wrangler\.toml`:\s*\n+```toml\n([\s\S]*?)\n```/);
    expect(match?.[1], "wrangler.toml example block missing from docs/VENUE-DEPLOYMENT.md").toBeTruthy();
    const parsed = parseTomlString(match![1]!, "docs/VENUE-DEPLOYMENT.md") as WranglerTomlDoc;
    expect(Array.isArray(parsed.routes), "venue doc example: routes must be top-level").toBe(true);
    expect((parsed.routes as unknown[]).length).toBeGreaterThan(0);
    expect(
      Object.prototype.hasOwnProperty.call(parsed.vars ?? {}, "routes"),
      "venue doc example: vars must not contain routes"
    ).toBe(false);
  });
});
