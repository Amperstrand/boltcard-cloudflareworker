import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { E2E_ENV_NAME, E2E_RESULTS_DIR, buildPlaywrightInvocation } from "../../scripts/dev/e2e-local.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

describe("test:e2e:local — what Playwright is invoked with", () => {
  it("targets exactly the Worker the runner started and forbids Playwright to manage a server", () => {
    const invocation = buildPlaywrightInvocation({ baseURL: "http://127.0.0.1:8890" });
    expect(invocation.args).toEqual(["test"]);
    expect(invocation.env).toEqual({
      PLAYWRIGHT_BASE_URL: "http://127.0.0.1:8890",
      PLAYWRIGHT_WEB_SERVER: "none",
      PLAYWRIGHT_RESULTS_DIR: E2E_RESULTS_DIR,
    });
    expect(invocation.resultsDir).toBe(E2E_RESULTS_DIR);
  });

  it("passes extra arguments through to Playwright", () => {
    expect(buildPlaywrightInvocation({ baseURL: "http://127.0.0.1:8890", passthroughArgs: ["tests/e2e/operator-ui.spec.ts", "--grep", "login"] }).args).toEqual([
      "test",
      "tests/e2e/operator-ui.spec.ts",
      "--grep",
      "login",
    ]);
  });

  it("can only be pointed at a loopback Worker", () => {
    for (const base of ["https://boltcard.example", "not a url", "", "http://127.0.0.1:8890/path"]) {
      expect(() => buildPlaywrightInvocation({ baseURL: base })).toThrow();
    }
  });

  it("writes its report inside the repository only", () => {
    expect(() => buildPlaywrightInvocation({ baseURL: "http://127.0.0.1:8890", resultsDir: "/tmp/elsewhere" })).toThrow();
    expect(buildPlaywrightInvocation({ baseURL: "http://127.0.0.1:8890", resultsDir: "test-results/scratch" }).resultsDir).toBe(
      "test-results/scratch"
    );
  });

  it("uses an environment name of its own, so it never collides with npm run dev", () => {
    expect(E2E_ENV_NAME).toBe("e2e-local");
    expect(E2E_ENV_NAME).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
  });

  it("constructs the Playwright invocation inside try/finally so a throw cannot leak the Worker", () => {
    const src = readFileSync(path.join(REPO_ROOT, "scripts/dev/e2e-local.mjs"), "utf8");
    const mainBody = src.slice(src.indexOf("async function main"));
    const finallyIdx = mainBody.indexOf("} finally {");
    const tryIdx = mainBody.lastIndexOf("try {", finallyIdx);
    const callIdx = mainBody.indexOf("const invocation = buildPlaywrightInvocation(");
    expect(tryIdx).toBeGreaterThan(-1);
    expect(callIdx).toBeGreaterThan(tryIdx);
    expect(finallyIdx).toBeGreaterThan(callIdx);
  });

  it("has no dead conditional in scripts/dev/lib.mjs parsePsTree", () => {
    const src = readFileSync(path.join(REPO_ROOT, "scripts/dev/lib.mjs"), "utf8");
    expect(src).not.toContain("1 === 1");
    expect(src).toContain("Number(match[2])");
  });
});
