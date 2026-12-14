import { describe, expect, it } from "vitest";
import {
  PlaywrightTargetError,
  buildWebServer,
  isLoopbackHostname,
  loopbackOnlyUseOptions,
  parseWebServerMode,
  resolvePlaywrightTarget,
  resolveResultsDir,
} from "../../scripts/dev/playwright-target.mjs";
import { wranglerDevArgs } from "../../scripts/dev/worker.mjs";

type Env = Parameters<typeof resolvePlaywrightTarget>[0];

describe("resolvePlaywrightTarget — fail closed", () => {
  it("refuses an unset target instead of defaulting to production", () => {
    for (const unset of [undefined, null, "", "   "]) {
      expect(() => resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: unset })).toThrow(PlaywrightTargetError);
    }
    try {
      resolvePlaywrightTarget({});
      throw new Error("expected a refusal");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toMatch(/FINANCIAL OPERATIONS/);
      expect(message).toMatch(/npm run dev/);
      expect(message).toMatch(/PLAYWRIGHT_BASE_URL=http:\/\/127\.0\.0\.1:<port>/);
      expect(message).toMatch(/PLAYWRIGHT_ALLOW_REMOTE=1/);
      expect(message).toMatch(/npm run test:e2e:local/);
    }
  });

  it("allows a loopback http target and manages a Worker on the URL's port", () => {
    const target = resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://127.0.0.1:8890" });
    expect(target).toEqual({
      baseURL: "http://127.0.0.1:8890",
      isLoopback: true,
      port: 8890,
      hostname: "127.0.0.1",
      webServer: { port: 8890, hostname: "127.0.0.1", reuseExistingServer: true },
    });
    expect(resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "  http://localhost:8897/  " }).baseURL).toBe(
      "http://localhost:8897"
    );
  });

  it("allows a loopback https target", () => {
    const target = resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "https://localhost:8890" });
    expect(target.isLoopback).toBe(true);
    expect(target.webServer?.port).toBe(8890);
  });

  it("recognises only literal loopback addresses and exact localhost as local", () => {
    for (const local of ["127.0.0.1", "127.0.0.2", "127.255.0.1", "localhost", "LOCALHOST", "[::1]"]) {
      expect(isLoopbackHostname(local), local).toBe(true);
    }
    for (const remote of [
      "example.com",
      "boltcard.example",
      "api.localhost",
      "sub.api.localhost",
      "prod-localhost",
      "xlocalhost",
      "localhost.",
      "localhost.example.com",
      "127.0.0.1.example.com",
      "boltcard.localhost.example.com",
      "[::1].example.com",
      "",
    ]) {
      expect(isLoopbackHostname(remote), remote).toBe(false);
    }
    expect(() => resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://api.localhost:8890" })).toThrow(
      PlaywrightTargetError
    );
    // The URL parser normalises alternative loopback spellings before the check.
    expect(resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://127.1:8890" }).isLoopback).toBe(true);
    expect(resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://2130706433:8890" }).isLoopback).toBe(true);
  });

  it("refuses a remote http or https target without PLAYWRIGHT_ALLOW_REMOTE=1", () => {
    for (const base of ["http://boltcard.example", "https://boltcard.example"]) {
      let caught: unknown;
      try {
        resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: base });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PlaywrightTargetError);
      const message = (caught as Error).message;
      expect(message).toMatch(/non-loopback host "boltcard\.example"/);
      expect(message).toMatch(/FINANCIAL OPERATIONS/);
      expect(message).toMatch(/PLAYWRIGHT_BASE_URL=.* PLAYWRIGHT_ALLOW_REMOTE=1 npx playwright test/);
    }
  });

  it("runs a remote target only with the exact interlock, and never manages a server for it", () => {
    const remote: Env = { PLAYWRIGHT_BASE_URL: "https://boltcard.example", PLAYWRIGHT_ALLOW_REMOTE: "1" };
    expect(resolvePlaywrightTarget(remote)).toEqual({
      baseURL: "https://boltcard.example",
      isLoopback: false,
      port: null,
      hostname: "boltcard.example",
      webServer: null,
    });
    expect(resolvePlaywrightTarget({ ...remote, PLAYWRIGHT_BASE_URL: "https://boltcard.example:8443" }).port).toBe(8443);
    for (const notExact of ["true", "on", "yes", "enforce", "0", ""]) {
      expect(() => resolvePlaywrightTarget({ ...remote, PLAYWRIGHT_ALLOW_REMOTE: notExact })).toThrow(PlaywrightTargetError);
    }
    expect(resolvePlaywrightTarget({ ...remote, PLAYWRIGHT_ALLOW_REMOTE: " 1 " }).isLoopback).toBe(false);
  });

  it("refuses malformed targets", () => {
    const malformed = [
      "not a url",
      "127.0.0.1:8890", // no scheme
      "localhost:8890", // parsed as a scheme
      "ftp://127.0.0.1:8890",
      "file:///tmp/x",
      "http://user:pw@127.0.0.1:8890",
      "http://127.0.0.1:8890/operator",
      "http://127.0.0.1:8890?x=1",
      "http://127.0.0.1:8890#frag",
    ];
    for (const base of malformed) {
      let caught: unknown;
      try {
        resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: base });
      } catch (error) {
        caught = error;
      }
      expect(caught, base).toBeInstanceOf(PlaywrightTargetError);
      expect((caught as Error).message, base).toMatch(/malformed/);
    }
  });
});

describe("resolvePlaywrightTarget — port of the local server", () => {
  it("takes the port from PLAYWRIGHT_PORT when the URL has none", () => {
    const target = resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://127.0.0.1", PLAYWRIGHT_PORT: "8897" });
    expect(target).toEqual({
      baseURL: "http://127.0.0.1:8897",
      isLoopback: true,
      port: 8897,
      hostname: "127.0.0.1",
      webServer: { port: 8897, hostname: "127.0.0.1", reuseExistingServer: true },
    });
  });

  it("configures no local server when no port is known at all", () => {
    const target = resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://localhost" });
    expect(target.isLoopback).toBe(true);
    expect(target.port).toBeNull();
    expect(target.webServer).toBeNull();
  });

  it("refuses a PLAYWRIGHT_PORT that disagrees with the URL or is not a port", () => {
    expect(() =>
      resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://127.0.0.1:8890", PLAYWRIGHT_PORT: "8897" })
    ).toThrow(/disagrees/);
    expect(() => resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://127.0.0.1", PLAYWRIGHT_PORT: "nope" })).toThrow(
      PlaywrightTargetError
    );
  });

  it("preserves explicit default ports (:80 / :443) when comparing with PLAYWRIGHT_PORT", () => {
    expect(() =>
      resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://127.0.0.1:80", PLAYWRIGHT_PORT: "8890" })
    ).toThrow(/disagrees/);
    expect(() =>
      resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://127.0.0.1:80/", PLAYWRIGHT_PORT: "8890" })
    ).toThrow(/disagrees/);
    expect(() =>
      resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "https://127.0.0.1:443", PLAYWRIGHT_PORT: "8890" })
    ).toThrow(/disagrees/);
    expect(() =>
      resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://[::1]:80", PLAYWRIGHT_PORT: "8890" })
    ).toThrow(/disagrees/);

    const http80 = resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://127.0.0.1:80", PLAYWRIGHT_PORT: "80" });
    expect(http80.port).toBe(80);
    expect(http80.baseURL).toBe("http://127.0.0.1");

    const https443 = resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "https://127.0.0.1:443", PLAYWRIGHT_PORT: "443" });
    expect(https443.port).toBe(443);
    expect(https443.baseURL).toBe("https://127.0.0.1");

    expect(resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://127.0.0.1:80" }).port).toBe(80);
    expect(resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "https://127.0.0.1:443" }).port).toBe(443);
  });

  it("follows the base URL — the former hard-coded 8787 is gone", () => {
    for (let port = 8890; port <= 8898; port++) {
      expect(resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: `http://127.0.0.1:${port}` }).webServer?.port).toBe(port);
    }
    expect(JSON.stringify(resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://127.0.0.1:8890" }))).not.toContain("8787");
    expect(buildWebServer(8890).command).not.toContain("8787");
    expect(buildWebServer(8890).url).not.toContain("8787");
  });

  // Issue #157: without `--host` the local Worker hands out links that name the
  // production route host, so browser cases see the wrong address on the page.
  // The suite's browser reaches nothing but the Worker's own loopback name. A local
  // page that names another host (issue #157: the production route host) fails
  // where it stands instead of sending the suite's card taps to that host. The
  // options are shaped for `use`: Playwright reads browser flags from
  // `use.launchOptions` and ignores a bare `use.args`.
  it("cuts the browser off from every host but the Worker's own name and localhost", () => {
    expect(loopbackOnlyUseOptions("127.0.0.1")).toEqual({
      launchOptions: {
        args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1"],
      },
    });
    // Exclusions match without brackets, and an address literal is subject to the rule.
    expect(loopbackOnlyUseOptions("[::1]")).toEqual({
      launchOptions: {
        args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE ::1"],
      },
    });
    expect(loopbackOnlyUseOptions("127.0.0.2")).toEqual({
      launchOptions: {
        args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.2"],
      },
    });
    expect(loopbackOnlyUseOptions("localhost")).toEqual({
      launchOptions: { args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost"] },
    });
  });

  it("refuses to cut the browser off for a target that is not loopback", () => {
    for (const hostname of ["example.com", "boltcardpoc.psbt.me", "192.0.2.1", "", undefined, "--x"]) {
      expect(() => loopbackOnlyUseOptions(hostname)).toThrow(PlaywrightTargetError);
    }
  });

  it("starts the Worker with the same arguments npm run dev uses, host included", () => {
    const command = buildWebServer(8890).command;
    expect(command).toContain("--host 127.0.0.1:8890");
    expect(command.split(" ").slice(3)).toEqual(
      wranglerDevArgs({ port: 8890, persistDir: ".wrangler/dev/playwright-webserver/persist" }),
    );
  });

  it("names the Worker by the host the target reaches it by", () => {
    expect(buildWebServer(8890, "localhost").command).toContain("--host localhost:8890");
    expect(buildWebServer(8890, "127.0.0.1").command).toContain("--host 127.0.0.1:8890");
    expect(buildWebServer(8890).command).toContain("--host 127.0.0.1:8890");
  });

  it("refuses to start a Worker for a target that cannot reach the address it listens on", () => {
    for (const hostname of ["::1", "[::1]", "127.0.0.2", "example.com", "", "--evil", 42]) {
      expect(() => buildWebServer(8890, hostname)).toThrow(/listens on 127\.0\.0\.1/);
    }
  });

  it("tells the caller which loopback host the target names", () => {
    expect(resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://localhost:8890" })).toMatchObject({
      hostname: "localhost",
      isLoopback: true,
      webServer: { port: 8890, hostname: "localhost", reuseExistingServer: true },
    });
    expect(resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://[::1]:8890" }).hostname).toBe("::1");
    expect(resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://example.com", PLAYWRIGHT_ALLOW_REMOTE: "1" })).toMatchObject({
      hostname: "example.com",
      isLoopback: false,
      webServer: null,
    });
  });
});

describe("PLAYWRIGHT_WEB_SERVER", () => {
  it("is \"auto\" by default and accepts only known spellings", () => {
    expect(parseWebServerMode(undefined)).toBe("auto");
    expect(parseWebServerMode(" AUTO ")).toBe("auto");
    expect(parseWebServerMode("1")).toBe("auto");
    expect(parseWebServerMode("none")).toBe("none");
    expect(parseWebServerMode("External")).toBe("none");
    expect(parseWebServerMode("off")).toBe("none");
    expect(() => parseWebServerMode("maybe")).toThrow(PlaywrightTargetError);
  });

  it("\"none\" leaves the server to something else (npm run dev, npm run test:e2e:local)", () => {
    const target = resolvePlaywrightTarget({ PLAYWRIGHT_BASE_URL: "http://127.0.0.1:8890", PLAYWRIGHT_WEB_SERVER: "none" });
    expect(target.isLoopback).toBe(true);
    expect(target.webServer).toBeNull();
  });
});

describe("buildWebServer", () => {
  it("runs the same non-interactive wrangler on the given port", () => {
    const server = buildWebServer(8897);
    expect(server.command).toBe(
      "npx wrangler dev --ip 127.0.0.1 --port 8897 --host 127.0.0.1:8897 --persist-to .wrangler/dev/playwright-webserver/persist --show-interactive-dev-session false"
    );
    expect(server.url).toBe("http://127.0.0.1:8897/status");
    expect(server.reuseExistingServer).toBe(true);
    expect(server.timeout).toBe(60_000);
  });

  it("refuses ports that are not ports", () => {
    for (const bad of ["8890", 0, 65536, null, undefined]) expect(() => buildWebServer(bad)).toThrow(PlaywrightTargetError);
  });
});

describe("resolveResultsDir", () => {
  it("keeps the repository defaults unless a directory is named", () => {
    expect(resolveResultsDir({})).toEqual({
      outputDir: "test-results/artifacts",
      jsonReport: "test-results/report.json",
      htmlReport: "test-results/html-report",
    });
    expect(resolveResultsDir({ PLAYWRIGHT_RESULTS_DIR: " test-results/e2e-local/ " })).toEqual({
      outputDir: "test-results/e2e-local/artifacts",
      jsonReport: "test-results/e2e-local/report.json",
      htmlReport: "test-results/e2e-local/html-report",
    });
  });

  it("refuses locations outside the repository", () => {
    for (const bad of ["/tmp/x", "../x", "test-results/../../x", "C:\\x"]) {
      expect(() => resolveResultsDir({ PLAYWRIGHT_RESULTS_DIR: bad })).toThrow(PlaywrightTargetError);
    }
  });
});
