import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { BUILD_REVISION, JS_FINGERPRINT, resolveBuildRevision } from "../utils/buildInfo.js";
import { getStaticJsHashes } from "../static/js/registry.js";
import { TAILWIND_CSS, TAILWIND_CSS_HASH } from "../static/tailwind-css.js";
import { TAILWIND_CSS_HASH as PAGE_SHELL_TAILWIND_CSS_HASH } from "../templates/pageShell.js";
import { handleStatus } from "../handlers/statusHandler.js";
import type { Env } from "../types/core.js";
import {
  FILE_ORDER,
  buildExportsContent,
  computeAssetHash,
  jsName,
  normalizeAssetContent,
} from "../scripts/sync-js-exports.mjs";
import {
  buildTailwindCssModule,
  computeTailwindCssHash,
} from "../scripts/sync-tailwind-css.mjs";
import { auditBuildInfo, auditBuildInfoFromMap } from "../scripts/check-build-info.js";
import { auditStaticScripts, auditStaticScriptsFromMap } from "../scripts/check-static-script.js";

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

  it("fails when utils/buildInfo.ts hardcodes a commit SHA with a TypeScript type annotation", () => {
    const files = makeCleanFixtureFiles();
    files["utils/buildInfo.ts"] = [
      `declare const __BUILD_REVISION__: string | undefined;`,
      `export const BUILD_REVISION: string = "267c1d2";`,
      `export const JS_FINGERPRINT: string = "abc";`,
      ``,
    ].join("\n");
    const result = auditBuildInfoFromMap({ files, fileOrder: ["alpha.js", "beta.js"] });
    expect(result.ok).toBe(false);
    expect(result.issues.some((msg: string) => msg.includes("hardcodes a git commit SHA"))).toBe(true);

    files["utils/buildInfo.ts"] = [
      `declare const __BUILD_REVISION__: string | undefined;`,
      `export const BUILD_REVISION: string | undefined = '267c1d2';`,
      `export const JS_FINGERPRINT: string = "abc";`,
      ``,
    ].join("\n");
    const singleQuoted = auditBuildInfoFromMap({ files, fileOrder: ["alpha.js", "beta.js"] });
    expect(singleQuoted.ok).toBe(false);
    expect(singleQuoted.issues.some((msg: string) => msg.includes("hardcodes a git commit SHA"))).toBe(true);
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

  it("checks /status .version against $REV in the CI staging health check step", () => {
    const ciYaml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    const stepMatch = ciYaml.match(
      /- name: Staging health check\n([\s\S]*?)(?=\n\s*- name:|\n  [a-z-]+:|\n$)/
    );
    expect(stepMatch).not.toBeNull();
    const stepBody = stepMatch![1]!;

    expect(stepBody).toContain("REV=$(git rev-parse --short HEAD)");
    expect(stepBody).not.toContain("-o /dev/null");
    expect(stepBody).toContain(".version");
    expect(stepBody).toMatch(/"\$ACTUAL_REV"\s*!=\s*"\$REV"/);
    expect(stepBody).toContain("exit 1");
  });
});

async function sha256Prefix12(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
}

describe("shell asset content hashes and static-script audit", () => {
  it("computes TAILWIND_CSS_HASH matching the served CSS bytes and sync-tailwind-css output", async () => {
    const expected = await sha256Prefix12(TAILWIND_CSS);
    const diskCss = readFileSync(new URL("../public/static/css/tailwind.css", import.meta.url), "utf8");
    const trackedModule = readFileSync(new URL("../static/tailwind-css.ts", import.meta.url), "utf8");
    expect(TAILWIND_CSS_HASH).toBe(expected);
    expect(PAGE_SHELL_TAILWIND_CSS_HASH).toBe(TAILWIND_CSS_HASH);
    expect(computeTailwindCssHash(TAILWIND_CSS)).toBe(expected);
    expect(computeTailwindCssHash(diskCss)).toBe(expected);
    expect(buildTailwindCssModule(diskCss)).toBe(trackedModule);

    const sampleCss = "body { color: #10b981; }";
    const sampleHash = await sha256Prefix12(sampleCss);
    const moduleSource = buildTailwindCssModule(sampleCss);
    expect(moduleSource).toContain(`export const TAILWIND_CSS = \`${sampleCss}\`;`);
    expect(moduleSource).toContain(`export const TAILWIND_CSS_HASH = "${sampleHash}";`);
  });

  it("passes static-script audit on the repository checkout with no pageShell exemption", () => {
    const result = auditStaticScripts();
    expect(result.violations).toEqual([]);
    expect(result.registryIssues).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("fails static-script audit if pageShell reverts client-error.js, csrf.js, or tailwind.css to deployVersion", () => {
    const realPageShell = readFileSync(new URL("../templates/pageShell.ts", import.meta.url), "utf8");
    const registryContent = readFileSync(new URL("../static/js/registry.ts", import.meta.url), "utf8");
    const syncContent = readFileSync(new URL("../scripts/sync-js-exports.mjs", import.meta.url), "utf8");

    const base = {
      handlerFiles: {},
      registryContent,
      syncContent,
    };

    const revertedClientError = realPageShell.replace(
      'src="/static/js/client-error.js?v=${encodeURIComponent(getStaticScriptCacheKey("client-error.js"))}"',
      'src="/static/js/client-error.js?v=${deployVersion}"'
    );
    expect(revertedClientError).not.toBe(realPageShell);
    const r1 = auditStaticScriptsFromMap({ ...base, templateFiles: { "pageShell.ts": revertedClientError } });
    expect(r1.ok).toBe(false);
    expect(r1.violations.some((v: string) => v.includes("pageShell.ts:") && v.includes("client-error.js"))).toBe(true);

    const revertedCsrf = realPageShell.replace(
      'src="/static/js/csrf.js?v=${encodeURIComponent(getStaticScriptCacheKey("csrf.js"))}"',
      'src="/static/js/csrf.js?v=${deployVersion}"'
    );
    expect(revertedCsrf).not.toBe(realPageShell);
    const r2 = auditStaticScriptsFromMap({ ...base, templateFiles: { "pageShell.ts": revertedCsrf } });
    expect(r2.ok).toBe(false);
    expect(r2.violations.some((v: string) => v.includes("pageShell.ts:") && v.includes("csrf.js"))).toBe(true);

    const revertedCss = realPageShell.replace(
      'href="/static/css/tailwind.css?v=${encodeURIComponent(TAILWIND_CSS_HASH)}"',
      'href="/static/css/tailwind.css?v=${deployVersion}"'
    );
    expect(revertedCss).not.toBe(realPageShell);
    const r3 = auditStaticScriptsFromMap({ ...base, templateFiles: { "pageShell.ts": revertedCss } });
    expect(r3.ok).toBe(false);
    expect(r3.violations.some((v: string) => v.includes("pageShell.ts:") && v.includes("tailwind.css"))).toBe(true);

    const mismatchedKey = realPageShell.replace(
      'src="/static/js/client-error.js?v=${encodeURIComponent(getStaticScriptCacheKey("client-error.js"))}"',
      'src="/static/js/client-error.js?v=${encodeURIComponent(getStaticScriptCacheKey("csrf.js"))}"'
    );
    const r4 = auditStaticScriptsFromMap({ ...base, templateFiles: { "pageShell.ts": mismatchedKey } });
    expect(r4.ok).toBe(false);
    expect(r4.violations.some((v: string) => v.includes("client-error.js"))).toBe(true);

    const unregisteredRef = realPageShell.replace(
      'src="/static/js/client-error.js?v=${encodeURIComponent(getStaticScriptCacheKey("client-error.js"))}"',
      'src="/static/js/ghost-script.js?v=${encodeURIComponent(getStaticScriptCacheKey("ghost-script.js"))}"'
    );
    const r5 = auditStaticScriptsFromMap({ ...base, templateFiles: { "pageShell.ts": unregisteredRef } });
    expect(r5.ok).toBe(false);
    expect(r5.registryIssues.some((v: string) => v.includes("ghost-script.js"))).toBe(true);
  });
});
