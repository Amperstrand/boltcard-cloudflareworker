import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { BUILD_REVISION, JS_FINGERPRINT, resolveBuildRevision } from "../utils/buildInfo.js";
import { getStaticJsHashes } from "../static/js/registry.js";
import { handleStatus } from "../handlers/statusHandler.js";
import type { Env } from "../types/core.js";
import {
  FILE_ORDER,
  buildExportsContent,
  computeAssetHash,
  jsName,
  normalizeAssetContent,
} from "../scripts/sync-js-exports.mjs";
import { auditBuildInfo, auditBuildInfoFromMap } from "../scripts/check-build-info.js";

function makeCleanFixtureFiles(): Record<string, string> {
  const alphaRaw = "console.log('alpha');\n";
  const betaRaw = "console.log('beta');\n";
  const entries = [
    {
      filename: "alpha.js",
      constName: jsName("alpha.js"),
      content: normalizeAssetContent(alphaRaw),
      hash: computeAssetHash(alphaRaw),
    },
    {
      filename: "beta.js",
      constName: jsName("beta.js"),
      content: normalizeAssetContent(betaRaw),
      hash: computeAssetHash(betaRaw),
    },
  ];

  return {
    "static/js/alpha.js": alphaRaw,
    "static/js/beta.js": betaRaw,
    "static/js/exports.ts": buildExportsContent(entries),
    "static/js/registry.ts": [
      `import { ALPHA_JS, ALPHA_JS_HASH, BETA_JS, BETA_JS_HASH } from "./exports.js";`,
      `const STATIC_JS_FILES = {`,
      `  "alpha.js": { content: ALPHA_JS, hash: ALPHA_JS_HASH },`,
      `  "beta.js": { content: BETA_JS, hash: BETA_JS_HASH },`,
      `};`,
      `export { STATIC_JS_FILES };`,
      ``,
    ].join("\n"),
    "utils/buildInfo.ts": [
      `declare const __BUILD_REVISION__: string | undefined;`,
      `export const BUILD_REVISION = typeof __BUILD_REVISION__ === "string" ? __BUILD_REVISION__ : "dev";`,
      `export const JS_FINGERPRINT = "";`,
      ``,
    ].join("\n"),
    "utils/rawTemplate.ts": [
      `import { getStaticJsHash } from "../static/js/registry.js";`,
      `export function staticScript(f: string) { return getStaticJsHash(f); }`,
      ``,
    ].join("\n"),
  };
}

describe("content-addressed cache key function", () => {
  it("returns the same 12-char hex key for identical content", () => {
    const key1 = computeAssetHash("window.boltcard = 1;");
    const key2 = computeAssetHash("window.boltcard = 1;");
    expect(key1).toBe(key2);
    expect(key1).toMatch(/^[0-9a-f]{12}$/);
  });

  it("changes key when a single byte of content changes", () => {
    const key1 = computeAssetHash("window.boltcard = 1;");
    const key2 = computeAssetHash("window.boltcard = 2;");
    expect(key1).not.toBe(key2);
  });

  it("normalizes a single trailing newline to match served asset bytes", () => {
    const withNewline = computeAssetHash("const x = 1;\n");
    const withoutNewline = computeAssetHash("const x = 1;");
    expect(withNewline).toBe(withoutNewline);
    expect(normalizeAssetContent("const x = 1;\n")).toBe("const x = 1;");
  });
});

describe("build-time provenance resolution", () => {
  it("falls back to 'dev' when no compile-time revision is injected", () => {
    expect(resolveBuildRevision(undefined)).toBe("dev");
    expect(resolveBuildRevision("")).toBe("dev");
    expect(resolveBuildRevision("   ")).toBe("dev");
    expect(resolveBuildRevision(null)).toBe("dev");
    expect(resolveBuildRevision(12345)).toBe("dev");
  });

  it("uses injected revision when provided and trims whitespace", () => {
    expect(resolveBuildRevision("6772dd4")).toBe("6772dd4");
    expect(resolveBuildRevision("  abc1234  ")).toBe("abc1234");
  });

  it("defaults BUILD_REVISION to 'dev' in local/test builds without --define", () => {
    expect(BUILD_REVISION).toBe("dev");
  });

  it("derives JS_FINGERPRINT from the served static JS content hashes", () => {
    const expected = Object.values(getStaticJsHashes()).sort().join(",");
    expect(JS_FINGERPRINT).toBe(expected);
    expect(JS_FINGERPRINT.split(",")).toHaveLength(FILE_ORDER.length);
  });

  it("reports BUILD_REVISION in GET /status", async () => {
    const store = new Map<string, string>();
    const env = {
      UID_CONFIG: {
        get: async (k: string) => store.get(k) ?? null,
        put: async (k: string, v: string) => { store.set(k, v); },
        delete: async (k: string) => { store.delete(k); },
      },
    } as unknown as Env;
    const res = await handleStatus(new Request("https://example.com/status"), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.version).toBe("dev");
    expect(body.version).toBe(BUILD_REVISION);
  });
});

describe("build-info audit (clean checkout without sync)", () => {
  it("passes on the repository checkout without running sync-js-exports.mjs", () => {
    const result = auditBuildInfo();
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.checkedFiles).toBe(FILE_ORDER.length);
  });

  it("passes on a clean fixture without any git metadata or HEAD stamp", () => {
    const files = makeCleanFixtureFiles();
    const result = auditBuildInfoFromMap({ files, fileOrder: ["alpha.js", "beta.js"] });
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.checkedFiles).toBe(2);
  });

  it("fails when a static JS file changes by one byte without re-syncing exports.ts", () => {
    const files = makeCleanFixtureFiles();
    files["static/js/alpha.js"] = "console.log('alpha!');\n";
    const result = auditBuildInfoFromMap({ files, fileOrder: ["alpha.js", "beta.js"] });
    expect(result.ok).toBe(false);
    expect(result.issues.some((msg: string) => msg.includes("hash mismatch for alpha.js"))).toBe(true);
    expect(result.issues.some((msg: string) => msg.includes("content mismatch for alpha.js"))).toBe(true);
  });

  it("fails when exports.ts carries a stale hash constant", () => {
    const files = makeCleanFixtureFiles();
    files["static/js/exports.ts"] = [
      `export const ALPHA_JS = \`console.log('alpha');\`;`,
      `export const ALPHA_JS_HASH = "000000000000";`,
      `export const BETA_JS = \`console.log('beta');\`;`,
      `export const BETA_JS_HASH = "${computeAssetHash("console.log('beta');")}";`,
      ``,
    ].join("\n");
    const result = auditBuildInfoFromMap({ files, fileOrder: ["alpha.js", "beta.js"] });
    expect(result.ok).toBe(false);
    expect(result.issues.some((msg: string) => msg.includes("hash mismatch for alpha.js"))).toBe(true);
  });

  it("fails when registry.ts binds a file to another asset's hash", () => {
    const files = makeCleanFixtureFiles();
    files["static/js/registry.ts"] = [
      `import { ALPHA_JS, BETA_JS, BETA_JS_HASH } from "./exports.js";`,
      `const STATIC_JS_FILES = {`,
      `  "alpha.js": { content: ALPHA_JS, hash: BETA_JS_HASH },`,
      `  "beta.js": { content: BETA_JS, hash: BETA_JS_HASH },`,
      `};`,
      `export { STATIC_JS_FILES };`,
      ``,
    ].join("\n");
    const result = auditBuildInfoFromMap({ files, fileOrder: ["alpha.js", "beta.js"] });
    expect(result.ok).toBe(false);
    expect(result.issues.some((msg: string) => msg.includes("binds alpha.js hash to BETA_JS_HASH"))).toBe(true);
  });

  it("fails when utils/buildInfo.ts hardcodes a git commit SHA stamp", () => {
    const files = makeCleanFixtureFiles();
    files["utils/buildInfo.ts"] = [
      `export const BUILD_REVISION = "267c1d2";`,
      `export const JS_FINGERPRINT = "abc";`,
      ``,
    ].join("\n");
    const result = auditBuildInfoFromMap({ files, fileOrder: ["alpha.js", "beta.js"] });
    expect(result.ok).toBe(false);
    expect(result.issues.some((msg: string) => msg.includes("hardcodes a git commit SHA"))).toBe(true);
  });

  it("fails when utils/rawTemplate.ts stops using getStaticJsHash", () => {
    const files = makeCleanFixtureFiles();
    files["utils/rawTemplate.ts"] = `export function staticScript(f: string) { return f; }\n`;
    const result = auditBuildInfoFromMap({ files, fileOrder: ["alpha.js", "beta.js"] });
    expect(result.ok).toBe(false);
    expect(result.issues.some((msg: string) => msg.includes("getStaticJsHash"))).toBe(true);
  });
});

describe("manual deploy script provenance", () => {
  it("computes REV and passes --define __BUILD_REVISION__ to wrangler deploy in package.json", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8")
    ) as { scripts?: Record<string, string> };
    const deployScript = pkg.scripts?.deploy;
    expect(typeof deployScript).toBe("string");

    const steps = deployScript!.split("&&").map((s) => s.trim());
    const deployStepIndex = steps.findIndex((s) => /\bwrangler\s+deploy\b/.test(s));
    expect(deployStepIndex).toBeGreaterThan(-1);

    const wranglerStep = steps[deployStepIndex]!;
    expect(wranglerStep).toContain('--define "__BUILD_REVISION__:\\"$REV\\""');

    const revStepIndex = steps.findIndex((s) => s === "REV=$(git rev-parse --short HEAD)");
    const smokeStepIndex = steps.findIndex((s) => s === "npm run live:smoke");
    expect(revStepIndex).toBeGreaterThan(-1);
    expect(deployStepIndex).toBeGreaterThan(revStepIndex);
    expect(smokeStepIndex).toBeGreaterThan(deployStepIndex);
  });
});
