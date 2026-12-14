import { describe, expect, it } from "vitest";
import {
  DEFAULT_PORT_RANGE,
  DevEnvError,
  descendantsOf,
  envPaths,
  formatPool,
  formatUptime,
  isManagedRoot,
  normalizeEnvName,
  parsePort,
  parsePsTree,
  parseState,
  resolvePersistMode,
  resolvePortPolicy,
  selectPort,
  tailLines,
  wranglerDevArgs,
} from "../../scripts/dev/worker.mjs";

const PERSIST_DIR = "/repo/.wrangler/dev/default/persist";

/** A well-formed state.json document. */
function validState() {
  return {
    version: 1,
    env: "default",
    pid: 4242,
    port: 8890,
    persist_dir: PERSIST_DIR,
    ephemeral: false,
    started_at: "2026-12-10T00:00:00.000Z",
    git_head: "0123456789abcdef",
    node_version: "v22.23.1",
    log_path: "/repo/.wrangler/dev/default/wrangler.log",
  };
}

/** The command line worker.mjs gives the wrangler it spawns for `state`. */
const ownCommandLine = `node /repo/node_modules/wrangler/bin/wrangler.js dev --ip 127.0.0.1 --port 8890 --host 127.0.0.1:8890 --persist-to ${PERSIST_DIR} --show-interactive-dev-session false`;

describe("wranglerDevArgs (issue #157)", () => {
  // `wrangler dev` takes the host of `request.url` from `--host`. Without it the
  // address is inferred from the first configured route, which is the production
  // route, so every local page handed out links that named production.
  it("names the loopback address the Worker listens on as the host it is requested from", () => {
    expect(wranglerDevArgs({ port: 8890, persistDir: PERSIST_DIR })).toEqual([
      "--ip",
      "127.0.0.1",
      "--port",
      "8890",
      "--host",
      "127.0.0.1:8890",
      "--persist-to",
      PERSIST_DIR,
      "--show-interactive-dev-session",
      "false",
    ]);
  });

  it("gives each environment its own port in the host", () => {
    const args = wranglerDevArgs({ port: 8897, persistDir: "/repo/.wrangler/dev/b/persist" });
    expect(args[args.indexOf("--host") + 1]).toBe("127.0.0.1:8897");
  });

  it("names another loopback host when the Worker is reached by that name, and listens where it did", () => {
    const args = wranglerDevArgs({ port: 8890, persistDir: PERSIST_DIR, hostname: "localhost" });
    expect(args[args.indexOf("--ip") + 1]).toBe("127.0.0.1");
    expect(args[args.indexOf("--host") + 1]).toBe("localhost:8890");
  });

  it("refuses a port, a storage path or a host name it cannot name", () => {
    expect(() => wranglerDevArgs({ port: 0, persistDir: PERSIST_DIR })).toThrow(DevEnvError);
    expect(() => wranglerDevArgs({ port: 70000, persistDir: PERSIST_DIR })).toThrow(DevEnvError);
    expect(() => wranglerDevArgs({ port: 8890, persistDir: "   " })).toThrow(DevEnvError);
    // None of these may become part of a command line.
    const notHostnames: unknown[] = ["", "127.0.0.1:8890", "http://127.0.0.1", "[::1]", "--something", "a b", "-x", 42];
    for (const hostname of notHostnames) {
      expect(() => wranglerDevArgs({ port: 8890, persistDir: PERSIST_DIR, hostname: hostname as string })).toThrow(
        DevEnvError,
      );
    }
  });

  it("the command line it builds still passes the kill-safety allowlist", () => {
    const state = parseState(validState());
    if (!state) throw new Error("fixture");
    const args = wranglerDevArgs({ port: state.port, persistDir: state.persist_dir });
    expect(isManagedRoot(`node /repo/node_modules/wrangler/bin/wrangler.js dev ${args.join(" ")}`, state)).toBe(true);
  });
});

describe("parsePort", () => {
  it("accepts integer ports in 1-65535", () => {
    expect(parsePort("8890")).toBe(8890);
    expect(parsePort(" 8897 ")).toBe(8897);
    expect(parsePort(1)).toBe(1);
    expect(parsePort("65535")).toBe(65535);
  });

  it("rejects everything else with null (no guessing, no coercion)", () => {
    for (const bad of ["", " ", "0", "65536", "-1", "abc", "8.9", "1e3", "0x10", "8890.0", "８８９０"]) {
      expect(parsePort(bad)).toBeNull();
    }
    expect(parsePort(undefined)).toBeNull();
    expect(parsePort(null)).toBeNull();
    expect(parsePort({})).toBeNull();
  });
});

describe("resolvePortPolicy (allowlist checks)", () => {
  it("defaults to the 8890-8898 pool without restricting an explicit PORT", () => {
    const policy = resolvePortPolicy(undefined);
    expect(policy.restrictExplicit).toBe(false);
    expect(policy.pool).toHaveLength(DEFAULT_PORT_RANGE.end - DEFAULT_PORT_RANGE.start + 1);
    expect(policy.pool[0]).toBe(8890);
    expect(policy.pool.at(-1)).toBe(8898);
    expect(resolvePortPolicy("  ")).toEqual(policy);
  });

  it("DEV_PORTS narrows the pool and turns it into an allowlist for PORT", () => {
    expect(resolvePortPolicy("8890,8897")).toEqual({ pool: [8890, 8897], restrictExplicit: true });
    expect(resolvePortPolicy("8890, 8897")).toEqual({ pool: [8890, 8897], restrictExplicit: true });
  });

  it("accepts lo-hi ranges, sorts and de-duplicates", () => {
    expect(resolvePortPolicy("8897,8890-8891 8897").pool).toEqual([8890, 8891, 8897]);
  });

  it("refuses anything it does not understand", () => {
    expect(() => resolvePortPolicy("8890,nope")).toThrow(DevEnvError);
    expect(() => resolvePortPolicy("0")).toThrow(DevEnvError);
    expect(() => resolvePortPolicy("8898-8890")).toThrow(DevEnvError);
    expect(() => resolvePortPolicy("8787")).not.toThrow(); // a valid port: the operator decides
  });
});

describe("selectPort (port selection)", () => {
  const defaultPolicy = resolvePortPolicy(undefined);
  const narrowPolicy = resolvePortPolicy("8890,8897");
  /** A fake probe: every port in `busy` is taken. */
  const probe = (...busy: number[]) => {
    const taken = new Set(busy);
    return (port: number) => !taken.has(port);
  };

  it("auto-selects the first FREE port of the pool, ascending", () => {
    expect(selectPort({ port: undefined, policy: defaultPolicy, isFree: probe() })).toEqual({
      port: 8890,
      source: "auto",
    });
    expect(selectPort({ port: "", policy: defaultPolicy, isFree: probe(8890, 8891) })).toEqual({
      port: 8892,
      source: "auto",
    });
  });

  it("honours DEV_PORTS when auto-selecting", () => {
    expect(selectPort({ port: undefined, policy: narrowPolicy, isFree: probe(8890) }).port).toBe(8897);
  });

  it("uses PORT when it is valid and free — and never falls back from it", () => {
    expect(selectPort({ port: "8897", policy: defaultPolicy, isFree: probe() })).toEqual({ port: 8897, source: "PORT" });
    expect(() => selectPort({ port: "8897", policy: defaultPolicy, isFree: probe(8897) })).toThrow(/already in use/);
  });

  it("refuses PORT outside a DEV_PORTS allowlist, but allows any valid port without one", () => {
    expect(() => selectPort({ port: "3000", policy: narrowPolicy, isFree: probe() })).toThrow(/not in DEV_PORTS/);
    expect(selectPort({ port: "3000", policy: defaultPolicy, isFree: probe() }).port).toBe(3000);
  });

  it("refuses malformed PORT and an exhausted pool", () => {
    expect(() => selectPort({ port: "nope", policy: defaultPolicy, isFree: probe() })).toThrow(DevEnvError);
    const allBusy = defaultPolicy.pool;
    expect(() => selectPort({ port: undefined, policy: defaultPolicy, isFree: probe(...allBusy) })).toThrow(/No free port/);
  });
});

describe("normalizeEnvName", () => {
  it("defaults to \"default\" and trims", () => {
    expect(normalizeEnvName(undefined)).toBe("default");
    expect(normalizeEnvName("   ")).toBe("default");
    expect(normalizeEnvName(" b ")).toBe("b");
    expect(normalizeEnvName("stage_2-x")).toBe("stage_2-x");
  });

  it("refuses names that could escape .wrangler/dev/<env>/", () => {
    for (const bad of ["../x", "..", "a/b", "a\\b", ".hidden", "a b", "x".repeat(41), "é"]) {
      expect(() => normalizeEnvName(bad)).toThrow(DevEnvError);
    }
  });
});

describe("resolvePersistMode", () => {
  it("is persistent unless ephemeral is asked for", () => {
    expect(resolvePersistMode(undefined)).toBe("persistent");
    expect(resolvePersistMode("Persistent ")).toBe("persistent");
    expect(resolvePersistMode("EPHEMERAL")).toBe("ephemeral");
    expect(() => resolvePersistMode("temp")).toThrow(DevEnvError);
  });
});

describe("envPaths", () => {
  it("keeps every file of an environment under its own directory", () => {
    expect(envPaths("/repo", "b")).toEqual({
      envDir: "/repo/.wrangler/dev/b",
      stateFile: "/repo/.wrangler/dev/b/state.json",
      logFile: "/repo/.wrangler/dev/b/wrangler.log",
      persistDir: "/repo/.wrangler/dev/b/persist",
    });
    expect(envPaths("/repo/", "default").envDir).toBe("/repo/.wrangler/dev/default");
    expect(envPaths("/repo", "default").stateFile).not.toBe(envPaths("/repo", "b").stateFile);
  });
});

describe("parseState (state parsing)", () => {
  it("accepts a well-formed document", () => {
    const raw = validState();
    expect(parseState(raw)).toEqual(raw);
    expect(parseState({ ...raw, ephemeral: true })).toEqual({ ...raw, ephemeral: true });
    expect(parseState({ ...raw, managed_pids: [4242, 4243] })).toEqual({ ...raw, managed_pids: [4242, 4243] });
  });

  it("rejects anything that is not a complete state document", () => {
    const broken: unknown[] = [
      null,
      undefined,
      [],
      "state",
      {},
      { ...validState(), version: 2 },
      { ...validState(), version: undefined },
      { ...validState(), pid: "4242" },
      { ...validState(), pid: 0 },
      { ...validState(), pid: 1.5 },
      { ...validState(), port: "8890" },
      { ...validState(), port: 0 },
      { ...validState(), port: 65536 },
      { ...validState(), persist_dir: undefined },
      { ...validState(), persist_dir: "" },
      { ...validState(), ephemeral: "no" },
      { ...validState(), started_at: "" },
      { ...validState(), git_head: undefined },
      { ...validState(), log_path: undefined },
      { ...validState(), managed_pids: "4242" },
      { ...validState(), managed_pids: [0] },
      { ...validState(), managed_pids: ["4242"] },
    ];
    for (const raw of broken) expect(parseState(raw)).toBeNull();
  });
});

describe("isManagedRoot (kill-safety allowlist)", () => {
  it("accepts the wrangler process started for THAT environment", () => {
    const state = parseState(validState());
    if (!state) throw new Error("fixture");
    expect(isManagedRoot(ownCommandLine, state)).toBe(true);
    expect(
      isManagedRoot(`npm exec wrangler dev --ip 127.0.0.1 --port 8890 --persist-to ${PERSIST_DIR} --show-interactive-dev-session false`, state)
    ).toBe(true);
  });

  it("refuses anything that is not exactly that process", () => {
    const state = parseState(validState());
    if (!state) throw new Error("fixture");
    // Another checkout's `wrangler dev` that recycled the pid.
    expect(isManagedRoot(ownCommandLine.replace("/repo/.wrangler/dev/default", "/other/.wrangler/dev/default"), state)).toBe(false);
    // The same storage on another port, and a longer port that merely starts with 8890.
    expect(isManagedRoot(ownCommandLine.replace("--port 8890", "--port 8891"), state)).toBe(false);
    expect(isManagedRoot(ownCommandLine.replace("--port 8890", "--port 88901"), state)).toBe(false);
    // A workerd, a plain node server and nothing at all.
    expect(isManagedRoot(`workerd serve --binary --experimental --socket-addr=entry=127.0.0.1:8890`, state)).toBe(false);
    expect(isManagedRoot(`node server.js --port 8890 --persist-to ${PERSIST_DIR}`, state)).toBe(false);
    expect(isManagedRoot("", state)).toBe(false);
    expect(isManagedRoot(undefined, state)).toBe(false);
  });
});

describe("parsePsTree / descendantsOf", () => {
  it("builds the parent -> children map and skips noise", () => {
    const tree = parsePsTree("  100 1 \n 200 100\njunk\n300 200\n\t400 100  \n");
    expect(tree.get(100)).toEqual([200, 400]);
    expect(tree.get(200)).toEqual([300]);
    expect(tree.get(1)).toEqual([100]);
    expect(parsePsTree("").size).toBe(0);
  });

  it("collects the whole tree below the root and survives cycles", () => {
    const tree = new Map([
      [1, [10]],
      [10, [11, 12]],
      [12, [13]],
      [13, [10]], // impossible in practice; must not loop forever
    ]);
    expect(descendantsOf(10, tree)).toEqual([10, 11, 12, 13]);
    expect(descendantsOf(99, tree)).toEqual([99]);
  });
});

describe("formatting helpers", () => {
  it("formatPool compresses runs", () => {
    expect(formatPool([8890, 8891, 8892, 8895])).toBe("8890-8892, 8895");
    expect(formatPool([])).toBe("");
  });

  it("formatUptime drops leading zero units", () => {
    expect(formatUptime(0)).toBe("0s");
    expect(formatUptime(9_999)).toBe("9s");
    expect(formatUptime(3_724_000)).toBe("1h 02m 04s");
    expect(formatUptime(90_061_000)).toBe("1d 01h 01m 01s");
    expect(formatUptime(-5)).toBe("0s");
  });

  it("tailLines returns the last N lines", () => {
    expect(tailLines("a\nb\nc\n", 2)).toEqual(["b", "c"]);
    expect(tailLines("a\nb\nc\n", 50)).toEqual(["a", "b", "c"]);
    expect(tailLines("a\nb\n", 0)).toEqual([]);
    expect(tailLines("", 5)).toEqual([]);
  });
});
