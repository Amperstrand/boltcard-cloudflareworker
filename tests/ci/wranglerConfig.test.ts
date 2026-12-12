import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DurableObject } from "cloudflare:workers";
import * as entryModule from "../../index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const WRANGLER_TOML_PATH = path.join(REPO_ROOT, "wrangler.toml");
const VENUE_DEPLOYMENT_DOC_PATH = path.join(REPO_ROOT, "docs", "VENUE-DEPLOYMENT.md");

const ROUTE_PATTERN_RE = /^https:\/\/[^/]+\/\*$/;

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

interface DurableObjectBindingConfig {
  name?: unknown;
  class_name?: unknown;
}

interface DurableObjectsConfig {
  bindings?: unknown;
}

interface MigrationConfig {
  tag?: unknown;
  new_sqlite_classes?: unknown;
}

interface WranglerEnvConfig {
  name?: unknown;
  workers_dev?: unknown;
  routes?: unknown;
  vars?: Record<string, unknown>;
  durable_objects?: DurableObjectsConfig;
  migrations?: unknown;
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

function assertNoMisplacedTopLevelKeys(label: string, vars: Record<string, unknown> | undefined): void {
  expect(vars && typeof vars === "object" && !Array.isArray(vars), `${label}: vars table missing`).toBe(true);
  const varsObj = vars!;
  for (const key of NON_VAR_TOP_LEVEL_KEYS) {
    expect(
      Object.prototype.hasOwnProperty.call(varsObj, key),
      `${label}: vars must not contain top-level Wrangler key "${key}"`
    ).toBe(false);
  }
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

  assertNoMisplacedTopLevelKeys(envName, cfg.vars);
}

function parseVenueDocExample(): WranglerTomlDoc {
  const doc = readFileSync(VENUE_DEPLOYMENT_DOC_PATH, "utf8");
  const match = doc.match(/Edit `wrangler\.toml`:\s*\n+```toml\n([\s\S]*?)\n```/);
  expect(match?.[1], "wrangler.toml example block missing from docs/VENUE-DEPLOYMENT.md").toBeTruthy();
  return parseTomlString(match![1]!, "docs/VENUE-DEPLOYMENT.md") as WranglerTomlDoc;
}

describe("wrangler.toml route and environment structure", () => {
  it("self-check: python3 tomllib nests keys placed after [vars] inside vars (inline fixture)", () => {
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

  it("keeps routes and workers_dev = false above [vars] with valid route patterns in docs/VENUE-DEPLOYMENT.md", () => {
    const parsed = parseVenueDocExample();
    expect(Array.isArray(parsed.routes), "venue doc example: routes must be top-level").toBe(true);
    const routes = parsed.routes as unknown[];
    expect(routes.length, "venue doc example: routes must be non-empty").toBeGreaterThan(0);
    for (const entry of routes) {
      expect(
        typeof entry === "string" && ROUTE_PATTERN_RE.test(entry),
        `venue doc example: route "${String(entry)}" must match ${ROUTE_PATTERN_RE}`
      ).toBe(true);
    }
    expect(parsed.workers_dev, "venue doc example: workers_dev must be false").toBe(false);
    assertNoMisplacedTopLevelKeys("venue doc example", parsed.vars);
  });

  it("binds only Durable Object classes exported by index.ts in docs/VENUE-DEPLOYMENT.md", () => {
    const parsed = parseVenueDocExample();
    const exportedClasses = new Set(
      Object.entries(entryModule)
        .filter(([, value]) => typeof value === "function" && value.prototype instanceof DurableObject)
        .map(([name]) => name)
    );
    const bindings = parsed.durable_objects?.bindings;
    expect(Array.isArray(bindings) && bindings.length > 0, "venue doc example: durable_objects.bindings missing").toBe(
      true
    );
    for (const binding of bindings as DurableObjectBindingConfig[]) {
      expect(
        typeof binding.class_name === "string" && exportedClasses.has(binding.class_name),
        `venue doc example: durable_objects binding class_name "${String(binding.class_name)}" must be exported by index.ts`
      ).toBe(true);
    }
    const migrations = parsed.migrations;
    expect(Array.isArray(migrations) && migrations.length > 0, "venue doc example: migrations missing").toBe(true);
    let sqliteClassCount = 0;
    for (const migration of migrations as MigrationConfig[]) {
      if (migration.new_sqlite_classes === undefined) continue;
      expect(Array.isArray(migration.new_sqlite_classes), "venue doc example: new_sqlite_classes must be an array").toBe(
        true
      );
      for (const className of migration.new_sqlite_classes as unknown[]) {
        sqliteClassCount += 1;
        expect(
          typeof className === "string" && exportedClasses.has(className),
          `venue doc example: migration new_sqlite_classes entry "${String(className)}" must be exported by index.ts`
        ).toBe(true);
      }
    }
    expect(sqliteClassCount, "venue doc example: migrations must declare new_sqlite_classes").toBeGreaterThan(0);
  });
});
