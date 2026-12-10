import { describe, expect, it } from "vitest";
import { E2E_ENV_NAME, E2E_RESULTS_DIR, buildPlaywrightInvocation } from "../../scripts/dev/e2e-local.mjs";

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
});
