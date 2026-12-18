import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  getCiWorkflowStepRun,
  type IsolatedBashRunOptions,
  REPO_ROOT,
  runWorkflowStep,
} from "./ci/buildProvenanceHarness.js";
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
    const smokeStepIndex = steps.findIndex((s) => s === "npm run live:smoke -- https://boltcardpoc.psbt.me");
    expect(revStepIndex).toBeGreaterThan(-1);
    expect(deployStepIndex).toBeGreaterThan(revStepIndex);
    expect(smokeStepIndex).toBeGreaterThan(deployStepIndex);
  });
});

// Note (E1c follow-up): the CI staging health-check step is bash-only (`for ((...))` fails
// closed with exit 2 under POSIX `sh -e`). This unit suite executes the step under `bash -e`
// and calls the real `jq` binary, so running `npm test` requires both `bash` and `jq` on PATH.
// Real outbound network calls are blocked by construction via closed-loopback proxy env vars
// plus `unshare -rn` network namespace isolation when available.
describe("CI staging health check step (executed under bash -e)", () => {
  const STAGING_STATUS_URL = "https://boltcard-staging.psbt.me/status";
  const stepScript = getCiWorkflowStepRun("deploy-staging", "Staging revision read-back");

  it("blocks real outbound network calls even when a script bypasses the curl stub", () => {
    const res = runWorkflowStep(
      '"$REAL_CURL" -fsS --connect-timeout 2 --max-time 2 https://example.com/',
      { rev: "abc1234", responses: [] }
    );
    expect(res.exitCode, `stdout=${res.stdout} stderr=${res.stderr}`).toBe(7);
    expect(res.stderr).toMatch(/Failed to connect|Couldn't connect|Network is unreachable/i);
    expect(res.curlCalls).toBe(0);
  });

  it("exits 0 only when HTTP 200 and /status .version matches $REV", () => {
    const matching = runWorkflowStep(stepScript, {
      rev: "abc1234",
      responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "abc1234" }) }],
    });
    expect(matching.exitCode).toBe(0);
    expect(matching.stdout).toContain("Staging health check passed (200, version=abc1234)");
    expect(matching.curlCalls).toBe(1);
    expect(matching.curlUrls).toEqual([STAGING_STATUS_URL]);
  });

  it("retries on stale version and exits 0 when wrong on the first attempt and right on the third", () => {
    const res = runWorkflowStep(stepScript, {
      rev: "abc1234",
      responses: [
        { status: "200", body: JSON.stringify({ status: "OK", version: "old0001" }) },
        { status: "200", body: JSON.stringify({ status: "OK", version: "old0001" }) },
        { status: "200", body: JSON.stringify({ status: "OK", version: "abc1234" }) },
      ],
    });
    expect(res.exitCode, `stdout=${res.stdout} stderr=${res.stderr}`).toBe(0);
    expect(res.stdout).toContain("Staging health check passed (200, version=abc1234)");
    expect(res.curlCalls).toBe(3);
    expect(res.curlUrls).toEqual(Array(3).fill(STAGING_STATUS_URL));
    expect(res.sleeps).toEqual(["5", "5", "5"]);
  });

  const retryExhaustedCases: Array<{ name: string; options: IsolatedBashRunOptions }> = [
    {
      name: "dev version",
      options: {
        rev: "abc1234",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "dev" }) }],
      },
    },
    {
      name: "different SHA",
      options: {
        rev: "abc1234",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "deadbee" }) }],
      },
    },
  ];

  it.each(retryExhaustedCases)("exits 1 after bounded retries for $name", ({ options }) => {
    const res = runWorkflowStep(stepScript, options);
    expect(res.exitCode, `stdout=${res.stdout} stderr=${res.stderr}`).toBe(1);
    expect(res.curlCalls).toBe(10);
    expect(res.curlUrls).toEqual(Array(10).fill(STAGING_STATUS_URL));
    expect(res.sleeps).toHaveLength(10);
  });

  const immediateFailCases: Array<{
    name: string;
    expectedCurlCalls: number;
    expectedExitCode?: number;
    options: IsolatedBashRunOptions;
  }> = [
    {
      name: "missing version",
      expectedCurlCalls: 1,
      options: {
        rev: "abc1234",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK" }) }],
      },
    },
    {
      name: "number version",
      expectedCurlCalls: 1,
      options: {
        rev: "abc1234",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: 12345 }) }],
      },
    },
    {
      name: "null version",
      expectedCurlCalls: 1,
      options: {
        rev: "abc1234",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: null }) }],
      },
    },
    {
      name: "array version",
      expectedCurlCalls: 1,
      options: {
        rev: "abc1234",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: ["abc1234"] }) }],
      },
    },
    {
      name: "object version",
      expectedCurlCalls: 1,
      options: {
        rev: "abc1234",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: { sha: "abc1234" } }) }],
      },
    },
    {
      name: "trailing NUL byte in version",
      expectedCurlCalls: 1,
      options: {
        rev: "abc1234",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "abc1234\u0000" }) }],
      },
    },
    {
      name: "embedded NUL byte in version",
      expectedCurlCalls: 1,
      options: {
        rev: "abc1234",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "abc\u00001234" }) }],
      },
    },
    {
      name: "ASCII DEL control character in version",
      expectedCurlCalls: 1,
      options: {
        rev: "abc1234",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "abc1234\u007f" }) }],
      },
    },
    {
      name: "carriage return in version",
      expectedCurlCalls: 1,
      options: {
        rev: "abc1234",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "abc1234\r" }) }],
      },
    },
    {
      name: "newline in version",
      expectedCurlCalls: 1,
      options: {
        rev: "abc1234",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "abc1234\n" }) }],
      },
    },
    {
      name: "invalid JSON",
      expectedCurlCalls: 1,
      options: {
        rev: "abc1234",
        responses: [{ status: "200", body: "{not valid json" }],
      },
    },
    {
      name: "empty body",
      expectedCurlCalls: 1,
      options: {
        rev: "abc1234",
        responses: [{ status: "200", body: "" }],
      },
    },
    {
      name: "two concatenated JSON objects",
      expectedCurlCalls: 1,
      options: {
        rev: "abc1234",
        responses: [
          {
            status: "200",
            body: `${JSON.stringify({ status: "OK", version: "abc1234" })}${JSON.stringify({ status: "OK", version: "abc1234" })}`,
          },
        ],
      },
    },
    {
      name: "HTTP 500 with matching version",
      expectedCurlCalls: 1,
      options: {
        rev: "abc1234",
        responses: [{ status: "500", body: JSON.stringify({ status: "OK", version: "abc1234" }) }],
      },
    },
    {
      name: "missing jq",
      expectedCurlCalls: 1,
      options: {
        rev: "abc1234",
        jqMissing: true,
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "abc1234" }) }],
      },
    },
    {
      name: "curl connection failure",
      expectedCurlCalls: 1,
      options: {
        rev: "abc1234",
        responses: [{ status: "000", body: "", curlExitCode: 7 }],
      },
    },
    {
      name: "empty git revision",
      expectedCurlCalls: 0,
      options: {
        rev: "",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "" }) }],
      },
    },
    {
      name: "git rev-parse failure",
      expectedCurlCalls: 0,
      expectedExitCode: 128,
      options: {
        gitFail: true,
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "abc1234" }) }],
      },
    },
  ];

  it.each(immediateFailCases)(
    "exits immediately for $name",
    ({ expectedCurlCalls, expectedExitCode = 1, options }) => {
      const res = runWorkflowStep(stepScript, options);
      expect(res.exitCode, `stdout=${res.stdout} stderr=${res.stderr}`).toBe(expectedExitCode);
      expect(res.curlCalls).toBe(expectedCurlCalls);
      expect(res.curlUrls).toEqual(Array(expectedCurlCalls).fill(STAGING_STATUS_URL));
    }
  );
});

async function sha256Prefix12(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
}

function lockedTailwindCliPackagePath(): string {
  return createRequire(import.meta.url).resolve("@tailwindcss/cli/package.json");
}

function tailwindCliEnvironment(cliPackagePath: string): NodeJS.ProcessEnv {
  const ownNodeModules = path.dirname(path.dirname(path.dirname(cliPackagePath)));
  const nodePath = [ownNodeModules, process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  return { ...process.env, NODE_PATH: nodePath };
}

function buildTailwindCssFromSources(): string {
  const cliPackagePath = lockedTailwindCliPackagePath();
  const cliPackage = JSON.parse(readFileSync(cliPackagePath, "utf8")) as { bin?: Record<string, string> };
  const cliBin = cliPackage.bin?.tailwindcss;
  if (!cliBin) {
    throw new Error("@tailwindcss/cli declares no tailwindcss bin");
  }
  const outDir = mkdtempSync(path.join(tmpdir(), "boltcard-tailwind-"));
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(path.dirname(cliPackagePath), cliBin),
        "-i",
        "src/input.css",
        "-o",
        path.join(outDir, "tailwind.css"),
        "--minify",
      ],
      { cwd: REPO_ROOT, encoding: "utf8", env: tailwindCliEnvironment(cliPackagePath) }
    );
    if (result.status !== 0) {
      throw new Error(`the Tailwind CLI of the lockfile exited with ${result.status}: ${result.stderr}`);
    }
    return readFileSync(path.join(outDir, "tailwind.css"), "utf8");
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

const CLASS_SELECTOR =
  /(?<![\w/])\.(-?(?:[_a-zA-Z]|\\[0-9a-f]{1,6} ?|\\.)(?:[-_a-zA-Z0-9]|\\[0-9a-f]{1,6} ?|\\.)*)(?=[\s,{):>~+*\[\]]|$)/g;

function classSelectors(css: string): Set<string> {
  return new Set(
    Array.from(css.matchAll(CLASS_SELECTOR), ([, name]) =>
      (name ?? "")
        .replace(/\\([0-9a-f]{1,6}) ?/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
        .replace(/\\(.)/gs, "$1")
    )
  );
}

function excerptAt(text: string, position: number): string {
  return JSON.stringify(text.slice(position, position + 24));
}

function describeStylesheetDrift(committed: string, fresh: string): string {
  const committedClasses = classSelectors(committed);
  const freshClasses = classSelectors(fresh);
  const onlyFresh = Array.from(freshClasses).filter((name) => !committedClasses.has(name));
  const onlyCommitted = Array.from(committedClasses).filter((name) => !freshClasses.has(name));
  let firstDifference = 0;
  while (firstDifference < committed.length && committed[firstDifference] === fresh[firstDifference]) {
    firstDifference += 1;
  }
  const sizes = `committed: ${committed.length} characters, fresh: ${fresh.length} characters`;
  return [
    "the committed stylesheet is not what the locked Tailwind builds from the current sources",
    `  ${sizes}, first difference at character ${firstDifference} (0-based)`,
    `  committed there: ${excerptAt(committed, firstDifference)}`,
    `  fresh there: ${excerptAt(fresh, firstDifference)}`,
    `  class selectors only in the fresh build: ${onlyFresh.join(" ") || "none"}`,
    `  class selectors only in the committed build: ${onlyCommitted.join(" ") || "none"}`,
    "  fix: run npm run build:css and commit public/static/css/tailwind.css and static/tailwind-css.ts",
  ].join("\n");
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

  it("runs the Tailwind CLI as its bin shim does, with the node_modules directory of its own package on NODE_PATH", () => {
    const cliPackagePath = lockedTailwindCliPackagePath();
    const ownNodeModules = path.dirname(path.dirname(path.dirname(cliPackagePath)));
    expect(tailwindCliEnvironment(cliPackagePath).NODE_PATH?.split(path.delimiter)).toContain(ownNodeModules);
    expect(existsSync(path.join(ownNodeModules, "tailwindcss", "package.json"))).toBe(true);
  });

  it("the committed stylesheet is what the locked Tailwind builds from the current sources", () => {
    const diskCss = readFileSync(new URL("../public/static/css/tailwind.css", import.meta.url), "utf8");
    const freshCss = buildTailwindCssFromSources();
    if (diskCss !== freshCss) {
      throw new Error(describeStylesheetDrift(diskCss, freshCss));
    }
  }, 60_000);

  it("the drift message names a state variant, an escaped leading digit and an arbitrary property (samples the build cannot pick up from this file)", () => {
    const firstRule = ".alpha{color:red}";
    const secondRule = ".beta{color:blue}";
    const fresh = [
      firstRule,
      ".hover\\:zq-17:hover{margin-top:4.25rem}",
      ".\\32 xl\\:zq-17{margin-top:4.25rem}",
      ".\\[DISPLAY\\:CONTENTS\\]{display:contents}",
      ".zq-1\\/3{width:33.333333%}",
      secondRule,
    ].join("");
    const committed = firstRule + secondRule;
    const at = firstRule.length + 1;
    const message = describeStylesheetDrift(committed, fresh);
    expect(message).toContain(
      "class selectors only in the fresh build: hover:zq-17 2xl:zq-17 [DISPLAY:CONTENTS] zq-1/3"
    );
    expect(message).toContain("class selectors only in the committed build: none");
    expect(message).toContain(`first difference at character ${at} (0-based)`);
    expect(message).toContain(`committed there: ${JSON.stringify(committed.slice(at, at + 24))}`);
    expect(message).toContain(`fresh there: ${JSON.stringify(fresh.slice(at, at + 24))}`);
  });

  it("passes static-script audit on the repository checkout with no pageShell exemption", () => {
    const result = auditStaticScripts();
    expect(result.violations).toEqual([]);
    expect(result.registryIssues).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("fails static-script audit if pageShell reverts client-error.js, csrf.js, or tailwind.css to a hand-built address", () => {
    const realPageShell = readFileSync(new URL("../templates/pageShell.ts", import.meta.url), "utf8");
    const registryContent = readFileSync(new URL("../static/js/registry.ts", import.meta.url), "utf8");
    const syncContent = readFileSync(new URL("../scripts/sync-js-exports.mjs", import.meta.url), "utf8");

    const base = {
      handlerFiles: {},
      registryContent,
      syncContent,
    };

    const clientErrorTag = '${staticScript("client-error.js", { defer: false })}';
    const csrfTag = '${csrf ? staticScript("csrf.js", { defer: false }) : ""}';
    expect(realPageShell).toContain(clientErrorTag);
    expect(realPageShell).toContain(csrfTag);

    const revertedClientError = realPageShell.replace(
      clientErrorTag,
      '<script src="/static/js/client-error.js?v=${deployVersion}"></script>'
    );
    expect(revertedClientError).not.toBe(realPageShell);
    const r1 = auditStaticScriptsFromMap({ ...base, templateFiles: { "pageShell.ts": revertedClientError } });
    expect(r1.ok).toBe(false);
    expect(r1.violations.some((v: string) => v.includes("pageShell.ts:") && v.includes("client-error.js"))).toBe(true);

    const revertedCsrf = realPageShell.replace(
      csrfTag,
      '${csrf ? safe(rawHtml`<script src="/static/js/csrf.js?v=${deployVersion}"></script>`) : ""}'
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

    const handBuilt = realPageShell.replace(
      clientErrorTag,
      '<script src="/static/js/client-error.js?v=${encodeURIComponent(getStaticScriptCacheKey("client-error.js"))}"></script>'
    );
    expect(handBuilt).not.toBe(realPageShell);
    const r4 = auditStaticScriptsFromMap({ ...base, templateFiles: { "pageShell.ts": handBuilt } });
    expect(r4.ok).toBe(false);
    expect(r4.violations.some((v: string) => v.includes("pageShell.ts:") && v.includes("client-error.js"))).toBe(true);

    const unregisteredRef = realPageShell.replace(clientErrorTag, '${staticScript("ghost-script.js", { defer: false })}');
    expect(unregisteredRef).not.toBe(realPageShell);
    const r5 = auditStaticScriptsFromMap({ ...base, templateFiles: { "pageShell.ts": unregisteredRef } });
    expect(r5.ok).toBe(false);
    expect(r5.registryIssues.some((v: string) => v.includes("ghost-script.js"))).toBe(true);
  });

  it("flags a hand-built /static/js/ script tag on the same line as a staticScript() call, and takes the helper's own", () => {
    const registryContent = readFileSync(new URL("../static/js/registry.ts", import.meta.url), "utf8");
    const syncContent = readFileSync(new URL("../scripts/sync-js-exports.mjs", import.meta.url), "utf8");
    const base = { handlerFiles: {}, registryContent, syncContent };

    const sameLineBypass = [
      "export function renderSample() {",
      '  return `${staticScript("nfc.js")}<script src="/static/js/helpers.js?v=1"></script>`;',
      "}",
      "",
    ].join("\n");
    const res = auditStaticScriptsFromMap({ ...base, templateFiles: { "sample.ts": sameLineBypass } });
    expect(res.ok).toBe(false);
    expect(res.violations.some((v: string) => v.includes("sample.ts:2:") && v.includes("helpers.js"))).toBe(true);

    const sameLineHandBuilt = [
      "export function renderSample() {",
      '  return `${staticScript("nfc.js")}<script src="/static/js/client-error.js?v=${encodeURIComponent(getStaticScriptCacheKey("client-error.js"))}"></script>`;',
      "}",
      "",
    ].join("\n");
    const handBuiltRes = auditStaticScriptsFromMap({ ...base, templateFiles: { "sample.ts": sameLineHandBuilt } });
    expect(handBuiltRes.ok).toBe(false);
    expect(handBuiltRes.violations.some((v: string) => v.includes("sample.ts:2:") && v.includes("client-error.js"))).toBe(true);

    const sameLineHelper = [
      "export function renderSample() {",
      '  return `${staticScript("nfc.js")}${staticScript("client-error.js", { defer: false })}`;',
      "}",
      "",
    ].join("\n");
    const helperRes = auditStaticScriptsFromMap({ ...base, templateFiles: { "sample.ts": sameLineHelper } });
    expect(helperRes.violations).toEqual([]);
    expect(helperRes.registryIssues).toEqual([]);
    expect(helperRes.ok).toBe(true);
  });

  it("flags a raw /static/js/ script tag split across lines, hand-built or not, and takes a multi-line tag whose address comes from the helper", () => {
    const registryContent = readFileSync(new URL("../static/js/registry.ts", import.meta.url), "utf8");
    const syncContent = readFileSync(new URL("../scripts/sync-js-exports.mjs", import.meta.url), "utf8");
    const base = { handlerFiles: {}, registryContent, syncContent };

    const splitTag = [
      "export function renderSample() {",
      "  return `<script",
      '    src="/static/js/helpers.js?v=1"',
      "  ></script>`;",
      "}",
      "",
    ].join("\n");
    const splitRes = auditStaticScriptsFromMap({ ...base, templateFiles: { "split.ts": splitTag } });
    expect(splitRes.ok).toBe(false);
    expect(splitRes.violations.some((v: string) => v.includes("split.ts:3:") && v.includes("helpers.js"))).toBe(true);

    const splitUnquoted = [
      "export function renderSample() {",
      "  return `<script",
      "    src=/static/js/helpers.js",
      "  ></script>`;",
      "}",
      "",
    ].join("\n");
    const unquotedRes = auditStaticScriptsFromMap({ ...base, templateFiles: { "unquoted.ts": splitUnquoted } });
    expect(unquotedRes.ok).toBe(false);
    expect(unquotedRes.violations.some((v: string) => v.includes("unquoted.ts:3:") && v.includes("helpers.js"))).toBe(true);

    const splitDynamic = [
      "export function renderSample() {",
      "  return `<script",
      '    src=${"/static/js/helpers.js"}',
      "  ></script>`;",
      "}",
      "",
    ].join("\n");
    const dynamicRes = auditStaticScriptsFromMap({ ...base, templateFiles: { "dynamic.ts": splitDynamic } });
    expect(dynamicRes.ok).toBe(false);
    expect(dynamicRes.violations.some((v: string) => v.includes("dynamic.ts:3:") && v.includes("helpers.js"))).toBe(true);

    const splitHandBuilt = [
      "export function renderSample() {",
      "  return `<script",
      '    src="/static/js/client-error.js?v=${encodeURIComponent(getStaticScriptCacheKey("client-error.js"))}"',
      "  ></script>`;",
      "}",
      "",
    ].join("\n");
    const handBuiltRes = auditStaticScriptsFromMap({ ...base, templateFiles: { "handbuilt.ts": splitHandBuilt } });
    expect(handBuiltRes.ok).toBe(false);
    expect(handBuiltRes.violations.some((v: string) => v.includes("handbuilt.ts:3:") && v.includes("client-error.js"))).toBe(true);

    const splitValid = [
      "export function renderSample() {",
      "  return `<script",
      '    src="${staticJsUrl("client-error.js")}"',
      "  ></script>`;",
      "}",
      "",
    ].join("\n");
    const validRes = auditStaticScriptsFromMap({ ...base, templateFiles: { "valid.ts": splitValid } });
    expect(validRes.violations).toEqual([]);
    expect(validRes.registryIssues).toEqual([]);
    expect(validRes.ok).toBe(true);
  });
});
