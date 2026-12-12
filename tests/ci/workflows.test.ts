import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github", "workflows");

const REPO_OWNED_WORKFLOWS = [
  "ci.yml",
  "ci-fast.yml",
  "ci-extended.yml",
  "ci-soak.yml",
  "ci-hardware.yml",
  "publish-evidence.yml",
  "posture-watch.yml",
];

const NEW_NON_DEPLOY_WORKFLOWS = [
  "ci-fast.yml",
  "ci-extended.yml",
  "ci-soak.yml",
  "ci-hardware.yml",
];

const CLOSED_LOOPBACK_PROXY = "http://127.0.0.1:1";
const HAS_UNSHARE_NET = (() => {
  try {
    execFileSync("unshare", ["-rn", "true"], { stdio: "ignore", timeout: 2_000 });
    return true;
  } catch {
    return false;
  }
})();

interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
}

interface WorkflowJob {
  name?: string;
  uses?: string;
  if?: string;
  needs?: string | string[];
  environment?: string | Record<string, unknown>;
  "runs-on"?: string | string[];
  "timeout-minutes"?: number;
  permissions?: Record<string, string>;
  steps?: WorkflowStep[];
}

interface WorkflowDoc {
  name: string;
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  concurrency?: {
    group: string;
    "cancel-in-progress": boolean | string;
  };
  jobs: Record<string, WorkflowJob>;
}

function parseWorkflowYaml(filename: string): WorkflowDoc {
  const fullPath = path.join(WORKFLOWS_DIR, filename);
  const py = [
    "import json, sys, yaml",
    "def norm(x):",
    "  if isinstance(x, dict):",
    "    return {('on' if k is True else str(k)): norm(v) for k, v in x.items()}",
    "  if isinstance(x, list):",
    "    return [norm(v) for v in x]",
    "  return x",
    "print(json.dumps(norm(yaml.safe_load(open(sys.argv[1], encoding='utf-8')))))",
  ].join("\n");
  let out: string;
  try {
    out = execFileSync("python3", ["-c", py, fullPath], { encoding: "utf8" });
  } catch (error) {
    // This file shells out to python3: say what is missing instead of a raw stack.
    const stderr = error instanceof Error && "stderr" in error ? String((error as { stderr?: unknown }).stderr) : "";
    throw new Error(
      "tests/ci/workflows.test.ts needs python3 with PyYAML on PATH to parse the workflow files " +
        "(present on ubuntu-latest; on a developer machine: python3 -m pip install pyyaml). " +
        "Parser output: " + stderr.slice(0, 300)
    );
  }
  return JSON.parse(out) as WorkflowDoc;
}

function runIsolatedBash(
  script: string,
  env: Record<string, string>,
  cwd: string
): { exitCode: number | null; stdout: string; stderr: string } {
  const cmd = HAS_UNSHARE_NET ? "unshare" : "bash";
  const args = HAS_UNSHARE_NET ? ["-rn", "bash", "-e", "-c", script] : ["-e", "-c", script];
  try {
    const stdout = execFileSync(cmd, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        http_proxy: CLOSED_LOOPBACK_PROXY,
        https_proxy: CLOSED_LOOPBACK_PROXY,
        all_proxy: CLOSED_LOOPBACK_PROXY,
        HTTP_PROXY: CLOSED_LOOPBACK_PROXY,
        HTTPS_PROXY: CLOSED_LOOPBACK_PROXY,
        ALL_PROXY: CLOSED_LOOPBACK_PROXY,
        no_proxy: "",
        NO_PROXY: "",
        ...env,
      },
      timeout: 10_000,
    });
    return { exitCode: 0, stdout, stderr: "" };
  } catch (err: unknown) {
    const e = err as { status?: number | null; stdout?: string; stderr?: string };
    return {
      exitCode: typeof e.status === "number" ? e.status : null,
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : "",
    };
  }
}

describe("GitHub Actions workflow hygiene, tiers, and deployment safety", () => {
  const allWorkflowFiles = readdirSync(WORKFLOWS_DIR)
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .sort();

  it("parses every workflow file as valid YAML with name, on, and jobs", () => {
    expect(allWorkflowFiles.length).toBeGreaterThanOrEqual(REPO_OWNED_WORKFLOWS.length);
    for (const file of allWorkflowFiles) {
      const doc = parseWorkflowYaml(file);
      expect(typeof doc.name, `${file} missing name`).toBe("string");
      expect(doc.on && typeof doc.on === "object", `${file} missing on`).toBe(true);
      expect(doc.jobs && typeof doc.jobs === "object", `${file} missing jobs`).toBe(true);
      expect(Object.keys(doc.jobs).length, `${file} has zero jobs`).toBeGreaterThan(0);
    }
  });

  it("pins every third-party action in repo-owned workflows by 40-hex commit SHA and omits pnpm version input", () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      packageManager?: string;
    };
    expect(pkg.packageManager).toMatch(/^pnpm@11\.\d+\.\d+$/);

    for (const file of REPO_OWNED_WORKFLOWS) {
      const doc = parseWorkflowYaml(file);
      expect(doc.permissions, `${file} missing workflow permissions`).toEqual({ contents: "read" });
      expect(doc.concurrency, `${file} missing concurrency`).toBeTruthy();
      if ("pull_request" in doc.on) {
        expect(doc.concurrency?.group, `${file} PR concurrency must key on pull_request.number || ref`).toContain(
          "github.event.pull_request.number || github.ref"
        );
        expect(doc.concurrency?.group, `${file} PR concurrency must not key on head_ref`).not.toContain(
          "github.head_ref"
        );
      }

      for (const [jobId, job] of Object.entries(doc.jobs)) {
        expect(job.permissions, `${file}:${jobId} missing job permissions`).toEqual({ contents: "read" });
        const isDeployJob = file === "ci.yml" && (jobId === "deploy-staging" || jobId === "deploy-production");
        if (isDeployJob) {
          expect(job["timeout-minutes"], `${file}:${jobId} must not add timeout-minutes`).toBeUndefined();
        } else {
          expect(typeof job["timeout-minutes"], `${file}:${jobId} missing timeout-minutes`).toBe("number");
          expect(job["timeout-minutes"]!).toBeGreaterThan(0);
          expect(job["timeout-minutes"]!).toBeLessThanOrEqual(30);
        }

        for (const step of job.steps ?? []) {
          if (step.uses) {
            expect(step.uses, `${file}:${jobId} unpinned action ${step.uses}`).toMatch(
              /^[^@]+@[0-9a-f]{40}$/
            );
            if (step.uses.startsWith("pnpm/action-setup@")) {
              expect(
                step.with?.version,
                `${file}:${jobId} must not pass version to pnpm/action-setup (single source of truth is package.json packageManager)`
              ).toBeUndefined();
            }
          }
          if (step.run) {
            expect(step.run, `${file}:${jobId} still clones ../ntag424-crypto`).not.toContain(
              "../ntag424-crypto"
            );
          }
        }
      }
    }
  });

  it("preserves deploy safety in ci.yml and removes smoke-only from pull requests", () => {
    const ci = parseWorkflowYaml("ci.yml");
    expect(Object.keys(ci.on).sort()).toEqual(["pull_request", "push"]);
    expect((ci.on.push as { branches?: string[] }).branches).toEqual(["main"]);
    expect((ci.on.pull_request as { branches?: string[] }).branches).toEqual(["main"]);

    expect(ci.concurrency?.["cancel-in-progress"]).toBe("${{ github.event_name == 'pull_request' }}");
    expect(ci.jobs["smoke-only"]).toBeUndefined();
    expect(ci.jobs.test).toBeDefined();
    expect(ci.jobs.test?.["timeout-minutes"]).toBe(30);
    expect(ci.jobs["e2e-local"]).toBeDefined();
    expect(ci.jobs["e2e-local"]?.["timeout-minutes"]).toBe(30);

    const staging = ci.jobs["deploy-staging"];
    const prod = ci.jobs["deploy-production"];
    expect(staging?.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(staging?.needs).toBe("test");
    expect(staging?.["timeout-minutes"]).toBeUndefined();
    expect(prod?.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(prod?.needs).toBe("deploy-staging");
    expect(prod?.environment).toBe("production");
    expect(prod?.["timeout-minutes"]).toBeUndefined();
  });

  it("ensures new tier workflows never trigger on push to main and never reference deploy/live hosts or secrets", () => {
    const forbiddenPatterns = [
      /CLOUDFLARE_API_TOKEN/,
      /PUBLISH_NSEC/,
      /wrangler\s+deploy/,
      /scripts\/live-/,
      /scripts\/publish\//,
      /boltcardpoc\.psbt\.me/,
      /boltcard-staging\.psbt\.me/,
    ];

    for (const file of NEW_NON_DEPLOY_WORKFLOWS) {
      const raw = readFileSync(path.join(WORKFLOWS_DIR, file), "utf8");
      const doc = parseWorkflowYaml(file);
      const pushTrigger = doc.on.push as { branches?: string[] } | undefined;
      if (pushTrigger) {
        expect(pushTrigger.branches ?? [], `${file} must never trigger on push to main`).not.toContain("main");
      }
      for (const re of forbiddenPatterns) {
        expect(raw, `${file} matched forbidden pattern ${re}`).not.toMatch(re);
      }
    }

    const fast = parseWorkflowYaml("ci-fast.yml");
    expect((fast.on.push as { branches?: string[] }).branches).toEqual(["campaign/integration"]);
    expect(fast.on.pull_request).toBeDefined();

    const extended = parseWorkflowYaml("ci-extended.yml");
    expect(extended.on.schedule).toBeDefined();
    expect(extended.on.workflow_dispatch).toBeDefined();
    expect(extended.on.push).toBeUndefined();

    const soak = parseWorkflowYaml("ci-soak.yml");
    expect(soak.on.schedule).toBeDefined();
    expect(soak.on.workflow_dispatch).toBeDefined();
    expect(soak.on.push).toBeUndefined();
  });

  it("keeps publish-evidence.yml and posture-watch.yml behaviour intact while applying hygiene", () => {
    const pubRaw = readFileSync(path.join(WORKFLOWS_DIR, "publish-evidence.yml"), "utf8");
    const pub = parseWorkflowYaml("publish-evidence.yml");
    expect(pub.concurrency?.["cancel-in-progress"]).toBe(false);
    expect(pubRaw).not.toContain("sync-js-exports.mjs");
    expect(pubRaw).not.toContain("../ntag424-crypto");
    expect(pubRaw).toContain("publish_evidence.py");
    expect(pubRaw).toContain("NAK_SHA256");

    const postureRaw = readFileSync(path.join(WORKFLOWS_DIR, "posture-watch.yml"), "utf8");
    const posture = parseWorkflowYaml("posture-watch.yml");
    expect(posture.concurrency?.["cancel-in-progress"]).toBe(false);
    expect(postureRaw).toContain("37 5 * * *");
    expect(postureRaw).toContain("scripts/live-flag-verify.mjs https://boltcardpoc.psbt.me --expect default-off");
  });

  it("enforces manual-only trigger, environment approval, non-existent runner label, and write guardrails on ci-hardware.yml", () => {
    const hw = parseWorkflowYaml("ci-hardware.yml");
    expect(Object.keys(hw.on)).toEqual(["workflow_dispatch"]);
    expect(hw.concurrency?.["cancel-in-progress"]).toBe(false);

    const job = hw.jobs.hardware!;
    expect(job.environment).toBe("hardware-lab");
    expect(job["runs-on"]).toEqual(["self-hosted", "linux", "nfc-hardware-lab"]);

    const guardStep = job.steps?.find((s) => s.name === "Validate hardware tier authorization guardrails");
    expect(guardStep?.run).toBeTruthy();

    const tmp = mkdtempSync(path.join(tmpdir(), "bcw-hw-guard-"));
    try {
      const h0Ok = runIsolatedBash(
        guardStep!.run!,
        { HW_TIER: "H0-discovery", HW_PLACE: "bench-0", I_AUTHORIZE_CARD_WRITES: "NO" },
        tmp
      );
      expect(h0Ok.exitCode).toBe(0);

      const h0WithWriteFlag = runIsolatedBash(
        guardStep!.run!,
        { HW_TIER: "H0-discovery", HW_PLACE: "bench-0", I_AUTHORIZE_CARD_WRITES: "YES" },
        tmp
      );
      expect(h0WithWriteFlag.exitCode).toBe(1);

      const h2WithoutYes = runIsolatedBash(
        guardStep!.run!,
        { HW_TIER: "H2-write-ephemeral", HW_PLACE: "bench-0", I_AUTHORIZE_CARD_WRITES: "NO" },
        tmp
      );
      expect(h2WithoutYes.exitCode).toBe(1);

      const h3WithoutYes = runIsolatedBash(
        guardStep!.run!,
        { HW_TIER: "H3-write-burn", HW_PLACE: "bench-0", I_AUTHORIZE_CARD_WRITES: "yes" },
        tmp
      );
      expect(h3WithoutYes.exitCode).toBe(1);

      const h2WithYes = runIsolatedBash(
        guardStep!.run!,
        { HW_TIER: "H2-write-ephemeral", HW_PLACE: "bench-0", I_AUTHORIZE_CARD_WRITES: "YES" },
        tmp
      );
      expect(h2WithYes.exitCode).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
