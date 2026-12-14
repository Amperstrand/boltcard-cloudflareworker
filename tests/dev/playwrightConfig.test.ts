import { describe, expect, it, vi } from "vitest";

// Issue #157. playwright.config.ts builds its `use` block from the environment when it is
// loaded, so it is loaded fresh for each target here. The browser flags reach Chromium only
// through `use.launchOptions`: Playwright ignores a bare `use.args`, and the type checker
// does not object to it.

type Config = {
  use?: { baseURL?: string; launchOptions?: { args?: string[] }; args?: string[] };
  webServer?: { command?: string } | null;
  workers?: number;
};

const ENVIRONMENT = [
  "PLAYWRIGHT_BASE_URL",
  "PLAYWRIGHT_ALLOW_REMOTE",
  "PLAYWRIGHT_PORT",
  "PLAYWRIGHT_WEB_SERVER",
  "PLAYWRIGHT_RESULTS_DIR",
] as const;

async function loadConfig(env: Record<string, string | undefined>): Promise<Config> {
  const saved = new Map<string, string | undefined>();
  for (const name of ENVIRONMENT) {
    saved.set(name, process.env[name]);
    if (env[name] === undefined) delete process.env[name];
    else process.env[name] = env[name]!;
  }
  try {
    vi.resetModules();
    const mod = (await import("../../playwright.config.js")) as { default: Config };
    return mod.default;
  } finally {
    for (const name of ENVIRONMENT) {
      const value = saved.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe("playwright.config.ts: what reaches the browser", () => {
  it("gives the browser the loopback-only resolver rule for a loopback target", async () => {
    const config = await loadConfig({
      PLAYWRIGHT_BASE_URL: "http://127.0.0.1:8890",
      PLAYWRIGHT_WEB_SERVER: "none",
    });
    expect(config.use?.launchOptions?.args).toEqual([
      "--no-proxy-server",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
    ]);
    expect(config.use?.args).toBeUndefined();
    expect(config.workers).toBe(1);
  });

  it("names the Worker it starts by the host the target reaches it by", async () => {
    const config = await loadConfig({ PLAYWRIGHT_BASE_URL: "http://localhost:8890" });
    expect(config.webServer?.command).toContain("--host localhost:8890");
    expect(config.webServer?.command).toContain("--ip 127.0.0.1");
    expect(config.use?.launchOptions?.args).toEqual([
      "--no-proxy-server",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost",
    ]);
  });

  it("starts nothing and adds nothing for a remote target an owner allowed", async () => {
    const config = await loadConfig({
      PLAYWRIGHT_BASE_URL: "https://example.com",
      PLAYWRIGHT_ALLOW_REMOTE: "1",
    });
    expect(config.use?.launchOptions).toBeUndefined();
    expect(config.use?.args).toBeUndefined();
    expect(config.webServer).toBeUndefined();
  });

  it("still refuses to load without a target", async () => {
    await expect(loadConfig({})).rejects.toThrow(/FINANCIAL OPERATIONS/);
  });
});
