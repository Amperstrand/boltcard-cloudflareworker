import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDevRepo, isPortFree, pickTestPort } from "./cliHarness.mjs";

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
