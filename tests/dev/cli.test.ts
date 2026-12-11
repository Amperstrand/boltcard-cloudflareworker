import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDevRepo, isPidAlive, isPortFree, pickTestPort, wait } from "./cliHarness.mjs";

describe("worker.mjs CLI wiring — named environments (Finding 1)", () => {
  let repo: ReturnType<typeof createTempDevRepo> | null = null;

  afterEach(async () => {
    if (repo) {
      await repo.runWorker(["stop"], { DEV_ENV: "alpha" }).catch(() => {});
      await repo.runWorker(["stop"], { DEV_ENV: "default" }).catch(() => {});
      repo.cleanup();
      repo = null;
    }
  });

  it("inspects the requested DEV_ENV in status (does not inspect default when DEV_ENV is set)", async () => {
    repo = createTempDevRepo();
    const portAlpha = await pickTestPort([8897, 8890]);

    const started = await repo.runWorker(["start"], { DEV_ENV: "alpha", PORT: String(portAlpha) });
    expect(started.code, started.stderr).toBe(0);
    expect(started.stdout).toContain(`WORKER_URL=http://127.0.0.1:${portAlpha}`);

    const statusAlpha = await repo.runWorker(["status"], { DEV_ENV: "alpha" });
    expect(statusAlpha.code, statusAlpha.stdout + statusAlpha.stderr).toBe(0);
    expect(statusAlpha.stdout).toContain("DEV_ENV=alpha");
    expect(statusAlpha.stdout).toContain(`PORT=${portAlpha}`);
    expect(statusAlpha.stdout).toContain("RUNNING=true");
    expect(statusAlpha.stdout).toContain("HEALTH=healthy");

    const statusDefault = await repo.runWorker(["status"], {});
    expect(statusDefault.code).toBe(1);
    expect(statusDefault.stdout).toContain("DEV_ENV=default");
    expect(statusDefault.stdout).toContain("RUNNING=false");

    const logsAlpha = await repo.runWorker(["logs", "5"], { DEV_ENV: "alpha" });
    expect(logsAlpha.code).toBe(0);
    expect(logsAlpha.stdout).toContain(`port=${portAlpha}`);

    const stopped = await repo.runWorker(["stop"], { DEV_ENV: "alpha" });
    expect(stopped.code).toBe(0);
    expect(stopped.stdout).toContain('stopped DEV_ENV "alpha"');
    expect(await isPortFree(portAlpha)).toBe(true);
  });

  it("never reports another environment's state under the requested DEV_ENV name", async () => {
    repo = createTempDevRepo();
    const portDefault = await pickTestPort([8890]);
    const portAlpha = await pickTestPort([8897]);

    const startDefault = await repo.runWorker(["start"], { PORT: String(portDefault) });
    expect(startDefault.code, startDefault.stderr).toBe(0);

    const statusAlphaBefore = await repo.runWorker(["status"], { DEV_ENV: "alpha" });
    expect(statusAlphaBefore.code).toBe(1);
    expect(statusAlphaBefore.stdout).toContain("DEV_ENV=alpha");
    expect(statusAlphaBefore.stdout).toContain("RUNNING=false");
    expect(statusAlphaBefore.stdout).not.toContain(`PORT=${portDefault}`);

    // Craft a state file inside alpha whose embedded env says "default": status must refuse it.
    const alphaDir = path.join(repo.root, ".wrangler", "dev", "alpha");
    mkdirSync(alphaDir, { recursive: true });
    const defaultState = repo.readEnvState("default");
    writeFileSync(path.join(alphaDir, "state.json"), JSON.stringify(defaultState, null, 2));

    const statusMismatched = await repo.runWorker(["status"], { DEV_ENV: "alpha" });
    expect(statusMismatched.code).toBe(1);
    expect(statusMismatched.stdout).toContain("DEV_ENV=alpha");
    expect(statusMismatched.stdout).toContain("RUNNING=false");
    expect(statusMismatched.stdout).not.toContain(`PORT=${portDefault}`);

    // Cleanup default; alpha should never have touched portAlpha
    const stopDefault = await repo.runWorker(["stop"], {});
    expect(stopDefault.code).toBe(0);
    expect(await isPortFree(portDefault)).toBe(true);
    expect(await isPortFree(portAlpha)).toBe(true);
  });
});

describe("worker.mjs CLI wiring — orphan recovery and decoy refusal (Finding 2)", () => {
  let repo: ReturnType<typeof createTempDevRepo> | null = null;

  afterEach(async () => {
    if (repo) {
      await repo.runWorker(["stop"], { DEV_ENV: "orphan" }).catch(() => {});
      await repo.runWorker(["stop"], { DEV_ENV: "decoy" }).catch(() => {});
      repo.cleanup();
      repo = null;
    }
  });

  it("stops orphaned wrangler-dist/cli.js + workerd descendants when the recorded root pid is killed", async () => {
    repo = createTempDevRepo();
    const port = await pickTestPort([8890, 8897]);

    const started = await repo.runWorker(["start"], { DEV_ENV: "orphan", PORT: String(port) });
    expect(started.code, started.stderr).toBe(0);

    const state = repo.readEnvState("orphan");
    expect(state).not.toBeNull();
    expect(Array.isArray(state.managed_pids)).toBe(true);
    expect(state.managed_pids.length).toBeGreaterThanOrEqual(2);
    for (const p of state.managed_pids) repo.trackPid(p);

    // Hard-kill ONLY the recorded outer launcher pid; wrangler-dist/cli.js and stub-workerd survive.
    (process as unknown as { kill(pid: number, sig: string): void }).kill(state.pid, "SIGKILL");
    await wait(250);
    expect(await isPortFree(port)).toBe(false);

    // status must say which processes actually serve the environment, not the dead launcher pid.
    const status = await repo.runWorker(["status"], { DEV_ENV: "orphan" });
    expect(status.code, status.stdout + status.stderr).toBe(0);
    expect(status.stdout).toContain("DEV_ENV=orphan");
    expect(status.stdout).toContain("RUNNING=true");
    expect(status.stdout).toContain("HEALTH=healthy");
    const liveLine = status.stdout.split("\n").find((l) => l.startsWith("LIVE_PIDS="));
    expect(liveLine, "status must list the live managed pids").toBeDefined();
    const live = (liveLine ?? "").slice("LIVE_PIDS=".length).split(",").map(Number);
    expect(live).not.toContain(state.pid);
    const survivor = state.managed_pids.find((p: number) => p !== state.pid);
    expect(live).toContain(survivor);
    expect(status.stdout).toContain(`NOTE=recorded launcher pid ${state.pid} is gone`);

    const stopped = await repo.runWorker(["stop"], { DEV_ENV: "orphan" });
    expect(stopped.code, stopped.stdout + stopped.stderr).toBe(0);
    expect(stopped.stdout).toContain('stopped DEV_ENV "orphan"');
    expect(await isPortFree(port)).toBe(true);
  });

  it("exits non-zero and says so plainly if something still answers on the port after stop", async () => {
    repo = createTempDevRepo();
    const port = await pickTestPort([8897, 8890]);

    const started = await repo.runWorker(["start"], { DEV_ENV: "orphan", PORT: String(port) });
    expect(started.code, started.stderr).toBe(0);
    const state = repo.readEnvState("orphan");
    expect(state).not.toBeNull();

    // Simulate a legacy state file without managed_pids whose root launcher died while stub-workerd still listens.
    const stateFile = path.join(repo.root, ".wrangler", "dev", "orphan", "state.json");
    const legacyState = { ...state };
    delete legacyState.managed_pids;
    writeFileSync(stateFile, JSON.stringify(legacyState, null, 2));

    // Kill the outer launcher so recorded pid is dead, while descendants still answer on port.
    (process as unknown as { kill(pid: number, sig: string): void }).kill(state.pid, "SIGKILL");
    if (Array.isArray(state.managed_pids)) {
      for (const p of state.managed_pids) {
        if (p !== state.pid) repo.trackPid(p);
      }
    }
    await wait(250);
    expect(await isPortFree(port)).toBe(false);

    const stopped = await repo.runWorker(["stop"], { DEV_ENV: "orphan" });
    expect(stopped.code).not.toBe(0);
    expect(stopped.stderr).toMatch(/NOT stopped/i);
    expect(stopped.stderr).toMatch(new RegExp(`port ${port}`));

    // Clean up the surviving stub tree via its recorded managed_pids so the port is freed.
    writeFileSync(stateFile, JSON.stringify(state, null, 2));
    const cleaned = await repo.runWorker(["stop"], { DEV_ENV: "orphan" });
    expect(cleaned.code, cleaned.stderr).toBe(0);
    expect(await isPortFree(port)).toBe(true);
  });

  it("refuses all five decoy state files and never signals any decoy process", async () => {
    repo = createTempDevRepo();
    const port = await pickTestPort([8890, 8897]);
    const persistDir = path.join(repo.root, ".wrangler", "dev", "decoy", "persist");
    const otherPersistDir = path.join(repo.root, ".wrangler", "dev", "other", "persist");
    const stateFile = path.join(repo.root, ".wrangler", "dev", "decoy", "state.json");
    mkdirSync(path.dirname(stateFile), { recursive: true });

    const decoys = [
      {
        name: "1. another checkout's wrangler (wrong persist_dir)",
        script: path.join(repo.root, "decoys", "wrangler.js"),
        args: ["dev", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", otherPersistDir],
      },
      {
        name: "2. wrangler with same persist_dir on a different port",
        script: path.join(repo.root, "decoys", "wrangler.js"),
        args: ["dev", "--ip", "127.0.0.1", "--port", String(port + 1), "--persist-to", persistDir],
      },
      {
        name: "3. wrangler with prefix-matching port",
        script: path.join(repo.root, "decoys", "wrangler.js"),
        args: ["dev", "--ip", "127.0.0.1", "--port", `${port}1`, "--persist-to", persistDir],
      },
      {
        name: "4. workerd without wrangler launcher token",
        script: path.join(repo.root, "decoys", "workerd"),
        args: ["serve", "--port", String(port), "--persist-to", persistDir],
      },
      {
        name: "5. plain node server with matching port and persist_dir",
        script: path.join(repo.root, "decoys", "server.js"),
        args: ["--port", String(port), "--persist-to", persistDir],
      },
    ];

    for (const spec of decoys) {
      const proc = await repo.spawnDecoy(spec.script, spec.args);
      try {
        writeFileSync(
          stateFile,
          JSON.stringify(
            {
              version: 1,
              env: "decoy",
              pid: proc.pid,
              managed_pids: [proc.pid],
              port,
              persist_dir: persistDir,
              ephemeral: false,
              started_at: new Date().toISOString(),
              git_head: "0123456789abcdef",
              node_version: "v22.0.0",
              log_path: path.join(repo.root, ".wrangler", "dev", "decoy", "wrangler.log"),
            },
            null,
            2
          )
        );

        const stopped = await repo.runWorker(["stop"], { DEV_ENV: "decoy" });
        await wait(150);
        expect(isPidAlive(proc.pid), `${spec.name}: decoy pid must NOT be signalled`).toBe(true);
        expect(stopped.stdout, spec.name).toContain("was not signalled");
        expect(existsSync(stateFile), spec.name).toBe(false);
      } finally {
        proc.kill();
      }
    }
  });
});

describe("e2e-local.mjs — SIGINT and SIGTERM during Worker start (Finding 3)", () => {
  let repo: ReturnType<typeof createTempDevRepo> | null = null;

  afterEach(async () => {
    if (repo) {
      await repo.runWorker(["stop"], { DEV_ENV: "e2e-local" }).catch(() => {});
      repo.cleanup();
      repo = null;
    }
  });

  for (const [signal, expectedCode] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    it(`aborts Worker startup on ${signal}, stops the Worker, cleans ephemeral storage and exits ${expectedCode} without spawning Playwright`, async () => {
      repo = createTempDevRepo();
      const port = await pickTestPort([8890, 8897]);
      const marker = path.join(repo.root, "pw-ran.json");

      const handle = repo.spawnE2eLocal([], {
        DEV_PORTS: String(port),
        STUB_WRANGLER_DELAY_MS: "5000",
        STUB_PW_MARKER: marker,
      });

      // Wait until e2e-local has spawned stub wrangler and written state.json.
      let state = null;
      for (let i = 0; i < 40; i++) {
        state = repo.readEnvState("e2e-local");
        if (state) break;
        await wait(100);
      }
      expect(state).not.toBeNull();
      repo.trackDir(state.persist_dir);

      const t0 = Date.now();
      handle.sendSignal(signal);
      const res = await handle.done;
      const elapsedMs = Date.now() - t0;

      expect(res.code, res.stdout + res.stderr).toBe(expectedCode);
      expect(elapsedMs).toBeLessThan(4000);
      expect(existsSync(marker)).toBe(false);
      expect(isPidAlive(state.pid)).toBe(false);
      expect(existsSync(state.persist_dir)).toBe(false);
      expect(repo.readEnvState("e2e-local")).toBeNull();
      expect(await isPortFree(port)).toBe(true);
    }, 15000);
  }
});

describe("e2e-local.mjs — recovery after a hard kill (Finding 4)", () => {
  let repo: ReturnType<typeof createTempDevRepo> | null = null;

  afterEach(async () => {
    if (repo) {
      await repo.runWorker(["stop"], { DEV_ENV: "e2e-local" }).catch(() => {});
      repo.cleanup();
      repo = null;
    }
  });

  it("stops a leftover e2e-local Worker from a hard-killed run before starting a fresh one", async () => {
    repo = createTempDevRepo();
    const port = await pickTestPort([8890, 8897]);
    const marker1 = path.join(repo.root, "pw-run1.json");
    const marker2 = path.join(repo.root, "pw-run2.json");

    const first = repo.spawnE2eLocal([], {
      DEV_PORTS: String(port),
      STUB_PW_SLEEP_MS: "10000",
      STUB_PW_MARKER: marker1,
    });

    for (let i = 0; i < 60; i++) {
      if (existsSync(marker1)) break;
      await wait(100);
    }
    expect(existsSync(marker1)).toBe(true);
    const leftoverState = repo.readEnvState("e2e-local");
    expect(leftoverState).not.toBeNull();
    repo.trackDir(leftoverState.persist_dir);

    // Hard-kill the runner (and stub playwright) so finally never runs and Worker survives.
    first.sendSignal("SIGKILL");
    await first.done;
    const pw1 = JSON.parse(readFileSync(marker1, "utf8"));
    try { (process as unknown as { kill(pid: number, sig: string): void }).kill(pw1.pid, "SIGKILL"); } catch {}

    expect(isPidAlive(leftoverState.pid)).toBe(true);
    expect(await isPortFree(port)).toBe(false);

    // Second run must automatically stop the leftover e2e-local Worker and succeed.
    const second = await repo.runE2eLocal([], {
      DEV_PORTS: String(port),
      STUB_PW_MARKER: marker2,
    });
    expect(second.code, second.stdout + second.stderr).toBe(0);
    expect(second.stderr).toMatch(/stopped leftover e2e-local Worker/i);
    expect(existsSync(marker2)).toBe(true);
    expect(isPidAlive(leftoverState.pid)).toBe(false);
    expect(existsSync(leftoverState.persist_dir)).toBe(false);
    expect(repo.readEnvState("e2e-local")).toBeNull();
    expect(await isPortFree(port)).toBe(true);
  }, 20000);

  it("prints the exact DEV_ENV=e2e-local commands when leftover cleanup is refused", async () => {
    repo = createTempDevRepo();
    const port = await pickTestPort([8897, 8890]);

    // Start a real stub worker for e2e-local, then strip managed_pids and SIGKILL root so port stays held by unverified child.
    const started = await repo.runWorker(["start"], { DEV_ENV: "e2e-local", PORT: String(port) });
    expect(started.code, started.stderr).toBe(0);
    const fullState = repo.readEnvState("e2e-local");
    expect(fullState).not.toBeNull();
    const stateFile = path.join(repo.root, ".wrangler", "dev", "e2e-local", "state.json");
    const stripped = { ...fullState };
    delete stripped.managed_pids;
    writeFileSync(stateFile, JSON.stringify(stripped, null, 2));
    (process as unknown as { kill(pid: number, sig: string): void }).kill(fullState.pid, "SIGKILL");
    await wait(250);

    const rerun = await repo.runE2eLocal([], { DEV_PORTS: String(port) });
    expect(rerun.code).not.toBe(0);
    expect(rerun.stderr).toContain("DEV_ENV=e2e-local npm run dev:status");
    expect(rerun.stderr).toContain("DEV_ENV=e2e-local npm run dev:stop");

    // Restore fullState and clean up so port is freed.
    writeFileSync(stateFile, JSON.stringify(fullState, null, 2));
    const cleaned = await repo.runWorker(["stop"], { DEV_ENV: "e2e-local" });
    expect(cleaned.code, cleaned.stderr).toBe(0);
    expect(await isPortFree(port)).toBe(true);
  }, 15000);
});

describe("CLI wiring — reset and e2e-local end-to-end invocation (Finding 9)", () => {
  let repo: ReturnType<typeof createTempDevRepo> | null = null;

  afterEach(async () => {
    if (repo) {
      await repo.runWorker(["stop"], { DEV_ENV: "reset-env" }).catch(() => {});
      await repo.runWorker(["stop"], { DEV_ENV: "e2e-local" }).catch(() => {});
      repo.cleanup();
      repo = null;
    }
  });

  it("resets a named environment by wiping its persist dir and restarting cleanly", async () => {
    repo = createTempDevRepo();
    const port = await pickTestPort([8890, 8897]);

    const started = await repo.runWorker(["start"], { DEV_ENV: "reset-env", PORT: String(port) });
    expect(started.code, started.stderr).toBe(0);
    const state1 = repo.readEnvState("reset-env");
    expect(state1).not.toBeNull();

    const marker = path.join(state1.persist_dir, "sentinel.txt");
    writeFileSync(marker, "before-reset");
    expect(existsSync(marker)).toBe(true);

    const reset = await repo.runWorker(["reset"], { DEV_ENV: "reset-env", PORT: String(port) });
    expect(reset.code, reset.stderr).toBe(0);
    expect(reset.stdout).toContain(`WORKER_URL=http://127.0.0.1:${port}`);
    expect(existsSync(marker)).toBe(false);

    const status = await repo.runWorker(["status"], { DEV_ENV: "reset-env" });
    expect(status.code, status.stdout + status.stderr).toBe(0);
    expect(status.stdout).toContain("DEV_ENV=reset-env");
    expect(status.stdout).toContain("HEALTH=healthy");

    const stopped = await repo.runWorker(["stop"], { DEV_ENV: "reset-env" });
    expect(stopped.code).toBe(0);
    expect(await isPortFree(port)).toBe(true);
  });

  it("passes target env and passthrough args to Playwright, propagates non-zero exit code and always stops Worker", async () => {
    repo = createTempDevRepo();
    const port = await pickTestPort([8897, 8890]);
    const marker = path.join(repo.root, "pw-args.json");

    const res = await repo.runE2eLocal(["tests/e2e/operator-ui.spec.ts", "--grep", "login"], {
      DEV_PORTS: String(port),
      STUB_PW_MARKER: marker,
      STUB_PW_EXIT_CODE: "2",
    });
    expect(res.code, res.stdout + res.stderr).toBe(2);
    expect(existsSync(marker)).toBe(true);

    const invoked = JSON.parse(readFileSync(marker, "utf8"));
    expect(invoked.argv).toEqual(["test", "tests/e2e/operator-ui.spec.ts", "--grep", "login"]);
    expect(invoked.PLAYWRIGHT_BASE_URL).toBe(`http://127.0.0.1:${port}`);
    expect(invoked.PLAYWRIGHT_WEB_SERVER).toBe("none");
    expect(invoked.PLAYWRIGHT_RESULTS_DIR).toBe("test-results/e2e-local");

    expect(repo.readEnvState("e2e-local")).toBeNull();
    expect(await isPortFree(port)).toBe(true);
  });
});
