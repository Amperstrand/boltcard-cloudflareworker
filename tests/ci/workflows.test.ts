import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import path from "node:path";
import { listenOnTcpLoopback } from "../vpcsc/guardedShell.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github", "workflows");

const ORG_REUSABLE_WORKFLOWS = new Set(["conflict-sentinel.yml", "gitleaks.yml"]);
const MAIN_PUSH_ALLOWED_WORKFLOWS = new Set(["ci.yml", "publish-evidence.yml"]);
const PRE_EXISTING_WORKFLOWS = new Set(["ci.yml", "publish-evidence.yml", "posture-watch.yml"]);
const CI_DEPLOY_JOB_IDS = new Set(["deploy-staging", "deploy-production"]);

function normalizeJobNeeds(needs: unknown): string[] {
  if (typeof needs === "string") {
    return [needs];
  }
  if (Array.isArray(needs)) {
    return needs.map((entry) => {
      if (typeof entry !== "string" || entry.length === 0) {
        throw new Error(`Invalid job needs entry: ${JSON.stringify(entry)}`);
      }
      return entry;
    });
  }
  if (needs === undefined) {
    return [];
  }
  throw new Error(`Invalid job needs value: ${JSON.stringify(needs)}`);
}

function getDeployGateSets(
  doc: WorkflowDoc,
  gateJobId: string,
  deployJobIds: ReadonlySet<string>
): { expected: Set<string>; actual: Set<string>; rawNeeds: string[] } {
  const expected = new Set(Object.keys(doc.jobs).filter((jobId) => !deployJobIds.has(jobId)));
  const rawNeeds = normalizeJobNeeds(doc.jobs[gateJobId]?.needs);
  const actual = new Set(rawNeeds);
  return { expected, actual, rawNeeds };
}

function pickAbsentJobId(
  jobs: Record<string, WorkflowJob>,
  excluded: ReadonlySet<string>,
  base = "synthetic-verification-tier"
): string {
  let candidate = base;
  let suffix = 1;
  while (Object.prototype.hasOwnProperty.call(jobs, candidate) || excluded.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function validatePushTrigger(file: string, onObj: Record<string, unknown>): string[] {
  if (!Object.prototype.hasOwnProperty.call(onObj, "push")) {
    return [];
  }
  const errors: string[] = [];
  const push = onObj.push;
  if (!push || typeof push !== "object" || Array.isArray(push)) {
    errors.push(`${file} has an unrestricted push trigger (expected push.branches allow-list)`);
    return errors;
  }
  const branches = (push as { branches?: unknown }).branches;
  if (!Array.isArray(branches) || branches.length === 0) {
    errors.push(`${file} has an unrestricted push trigger (missing non-empty push.branches)`);
    return errors;
  }
  if (!MAIN_PUSH_ALLOWED_WORKFLOWS.has(file)) {
    for (const branch of branches) {
      const b = String(branch);
      if (b === "main" || b.includes("*")) {
        errors.push(`${file} must not trigger on push to main or wildcard branch (${b})`);
      }
    }
  }
  return errors;
}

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
  "continue-on-error"?: boolean | string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
}

interface WorkflowJob {
  name?: string;
  uses?: string;
  if?: string | boolean;
  needs?: string | string[];
  "continue-on-error"?: boolean | string;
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
  const repoOwnedWorkflows = allWorkflowFiles.filter((f) => !ORG_REUSABLE_WORKFLOWS.has(f));
  const tierWorkflows = repoOwnedWorkflows.filter((f) => !PRE_EXISTING_WORKFLOWS.has(f));

  it("parses every workflow file as valid YAML with name, on, and jobs", () => {
    expect(repoOwnedWorkflows.length).toBeGreaterThanOrEqual(7);
    for (const file of allWorkflowFiles) {
      const doc = parseWorkflowYaml(file);
      expect(typeof doc.name, `${file} missing name`).toBe("string");
      expect(doc.on && typeof doc.on === "object", `${file} missing on`).toBe(true);
      expect(doc.jobs && typeof doc.jobs === "object", `${file} missing jobs`).toBe(true);
      expect(Object.keys(doc.jobs).length, `${file} has zero jobs`).toBeGreaterThan(0);
      if (ORG_REUSABLE_WORKFLOWS.has(file)) {
        for (const [jobId, job] of Object.entries(doc.jobs)) {
          expect(job.uses, `${file}:${jobId} exempted file must call an Amperstrand org reusable workflow`).toMatch(
            /^Amperstrand\/\.github\//
          );
        }
      }
    }
  });

  it("pins every third-party action in every repo-owned workflow by 40-hex commit SHA and omits pnpm version input", () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      packageManager?: string;
    };
    expect(pkg.packageManager).toMatch(/^pnpm@11\.\d+\.\d+$/);

    for (const file of repoOwnedWorkflows) {
      const raw = readFileSync(path.join(WORKFLOWS_DIR, file), "utf8");
      for (const line of raw.split(/\r?\n/)) {
        if (/^\s*(?:-\s+)?uses:\s*/.test(line)) {
          expect(line, `${file} action pin must carry full semver tag comment (# vX.Y.Z)`).toMatch(
            /^\s*(?:-\s+)?uses:\s*[^@\s]+@[0-9a-f]{40}\s+#\s+v\d+\.\d+\.\d+\s*$/
          );
        }
      }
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
        const isDeployJob = file === "ci.yml" && CI_DEPLOY_JOB_IDS.has(jobId);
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
    const { expected: expectedStagingNeeds, actual: actualStagingNeeds } = getDeployGateSets(
      ci,
      "deploy-staging",
      CI_DEPLOY_JOB_IDS
    );
    expect(
      actualStagingNeeds.has("e2e-local"),
      "deploy-staging.needs must include the browser tier (e2e-local)"
    ).toBe(true);
    expect(actualStagingNeeds, "deploy-staging.needs must equal every non-deploy job in ci.yml").toEqual(
      expectedStagingNeeds
    );
    expect(staging?.["timeout-minutes"]).toBeUndefined();
    expect(prod?.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(prod?.needs).toBe("deploy-staging");
    expect(prod?.environment).toBe("production");
    expect(prod?.["timeout-minutes"]).toBeUndefined();
  });

  it("gates deploy-staging on the full set of non-deploy verification jobs in ci.yml", () => {
    const ci = parseWorkflowYaml("ci.yml");

    expect(ci.jobs["deploy-staging"], "ci.yml missing deploy-staging job").toBeDefined();
    expect(ci.jobs["deploy-production"], "ci.yml missing deploy-production job").toBeDefined();

    const { expected, actual, rawNeeds } = getDeployGateSets(ci, "deploy-staging", CI_DEPLOY_JOB_IDS);
    expect(expected.size, "ci.yml must define verification jobs").toBeGreaterThan(0);
    expect(actual.size, "deploy-staging.needs must not contain duplicate job IDs").toBe(rawNeeds.length);
    expect(actual, "deploy-staging.needs must equal every non-deploy job defined in ci.yml").toEqual(expected);

    const syntheticTierId = pickAbsentJobId(ci.jobs, CI_DEPLOY_JOB_IDS);
    expect(Object.prototype.hasOwnProperty.call(ci.jobs, syntheticTierId)).toBe(false);
    expect(
      pickAbsentJobId({ ...ci.jobs, [syntheticTierId]: { "runs-on": "ubuntu-latest" } }, CI_DEPLOY_JOB_IDS)
    ).not.toBe(syntheticTierId);

    const withAddedTier: WorkflowDoc = {
      ...ci,
      jobs: {
        ...ci.jobs,
        [syntheticTierId]: { "runs-on": "ubuntu-latest" },
      },
    };
    const addedTierCheck = getDeployGateSets(withAddedTier, "deploy-staging", CI_DEPLOY_JOB_IDS);
    expect(addedTierCheck.expected.has(syntheticTierId)).toBe(true);
    expect(addedTierCheck.actual).not.toEqual(addedTierCheck.expected);

    const withAddedTierAndNeeds: WorkflowDoc = {
      ...withAddedTier,
      jobs: {
        ...withAddedTier.jobs,
        "deploy-staging": {
          ...ci.jobs["deploy-staging"],
          needs: [...rawNeeds, syntheticTierId],
        },
      },
    };
    const addedTierWithNeedsCheck = getDeployGateSets(withAddedTierAndNeeds, "deploy-staging", CI_DEPLOY_JOB_IDS);
    expect(addedTierWithNeedsCheck.expected.has(syntheticTierId)).toBe(true);
    expect(addedTierWithNeedsCheck.actual).toEqual(addedTierWithNeedsCheck.expected);

    const stagingIf = String(ci.jobs["deploy-staging"]?.if ?? "");
    const prodIf = String(ci.jobs["deploy-production"]?.if ?? "");
    expect(stagingIf, "deploy-staging.if must not override GitHub Actions success() gate").not.toMatch(
      /\b(?:always|failure|cancelled)\s*\(/
    );
    expect(prodIf, "deploy-production.if must not override GitHub Actions success() gate").not.toMatch(
      /\b(?:always|failure|cancelled)\s*\(/
    );
    expect(new Set(normalizeJobNeeds(ci.jobs["deploy-production"]?.needs))).toEqual(
      new Set(["deploy-staging"])
    );

    for (const jobId of actual) {
      const job = ci.jobs[jobId];
      expect(job, `ci.yml deploy-staging needed job "${jobId}" must exist`).toBeDefined();
      expect(
        job?.if,
        `ci.yml:${jobId} (needed by deploy-staging) must not carry a job-level if`
      ).toBeUndefined();
    }

    for (const [jobId, job] of Object.entries(ci.jobs)) {
      expect(
        job["continue-on-error"],
        `ci.yml:${jobId} must not set job-level continue-on-error`
      ).toBeUndefined();
    }

    const deployNeededJobIds = new Set<string>([
      ...actual,
      ...normalizeJobNeeds(ci.jobs["deploy-production"]?.needs),
    ]);
    for (const jobId of deployNeededJobIds) {
      const job = ci.jobs[jobId];
      expect(job, `ci.yml deploy-needed job "${jobId}" must exist`).toBeDefined();
      for (const [stepIndex, step] of (job?.steps ?? []).entries()) {
        const stepLabel = step.name ?? step.uses ?? `step[${stepIndex}]`;
        expect(
          step["continue-on-error"],
          `ci.yml:${jobId} (${stepLabel}) must not set step-level continue-on-error`
        ).toBeUndefined();
      }
    }
  });

  it("rejects unrestricted or main push triggers across repo-owned workflows and forbids secrets/production/deploy in tier workflows", () => {
    expect(validatePushTrigger("ci-other.yml", { push: null })).not.toEqual([]);
    expect(validatePushTrigger("ci-other.yml", { push: {} })).not.toEqual([]);
    expect(validatePushTrigger("ci-other.yml", { push: { branches: [] } })).not.toEqual([]);
    expect(validatePushTrigger("ci-other.yml", { push: { branches: ["main"] } })).not.toEqual([]);
    expect(validatePushTrigger("ci-other.yml", { push: { branches: ["*"] } })).not.toEqual([]);
    expect(validatePushTrigger("ci-other.yml", { push: { branches: ["campaign/integration"] } })).toEqual([]);
    expect(validatePushTrigger("ci.yml", { push: { branches: ["main"] } })).toEqual([]);
    expect(validatePushTrigger("ci.yml", { push: {} })).not.toEqual([]);

    for (const file of repoOwnedWorkflows) {
      const doc = parseWorkflowYaml(file);
      expect(validatePushTrigger(file, doc.on), `${file} push trigger policy violation`).toEqual([]);
    }

    const forbiddenPatterns = [
      /\bsecrets\./,
      /environment\s*:\s*["']?production\b/,
      /CLOUDFLARE_API_TOKEN/,
      /PUBLISH_NSEC/,
      /wrangler\s+deploy/,
      /scripts\/live-/,
      /scripts\/publish\//,
      /boltcardpoc\.psbt\.me/,
      /boltcard-staging\.psbt\.me/,
    ];

    expect(tierWorkflows).toEqual(
      expect.arrayContaining(["ci-extended.yml", "ci-fast.yml", "ci-hardware.yml", "ci-soak.yml"])
    );
    for (const file of tierWorkflows) {
      const raw = readFileSync(path.join(WORKFLOWS_DIR, file), "utf8");
      const doc = parseWorkflowYaml(file);
      for (const [jobId, job] of Object.entries(doc.jobs)) {
        const envName =
          typeof job.environment === "string"
            ? job.environment
            : (job.environment as { name?: string } | undefined)?.name;
        expect(envName, `${file}:${jobId} must not target production environment`).not.toBe("production");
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

    const vpcscSteps = extended.jobs["vpcsc-roundtrip"]?.steps ?? [];
    const vpcscRun = vpcscSteps.find((s) => s.name === "Check virtual PC/SC capabilities and run roundtrip")?.run ?? "";
    const vpcscCheck = vpcscSteps.find((s) => s.name === "Check virtual PC/SC test results")?.run ?? "";
    expect(vpcscRun).toContain("VPCSC_TRANSCRIPT=test-results/vpcsc/transcript.json");
    expect(vpcscCheck).toContain("--report vpcsc=test-results/vpcsc/vpcsc.json");
    expect(vpcscCheck).toContain("--report vpcsc-transcript=test-results/vpcsc/transcript.json");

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

  it("references hardware-lab environment (approval rules live in repository settings) and requires manual-only trigger, non-existent runner label, and write guardrails on ci-hardware.yml", () => {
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

  it("keeps the HIL jobs on the HP job VM manual-only, lease-labelled, read-only, and honest about a VM that lacks what they need", async () => {
    const raw = readFileSync(path.join(WORKFLOWS_DIR, "ci-hil.yml"), "utf8");
    const hil = parseWorkflowYaml("ci-hil.yml");
    expect(Object.keys(hil.on)).toEqual(["workflow_dispatch"]);
    expect(hil.concurrency?.["cancel-in-progress"]).toBe(false);
    expect(raw).not.toMatch(/\bschedule\b/);
    expect(raw).not.toMatch(/wrangler\s+deploy/);

    const virtualCard = hil.jobs["virtual-card"]!;
    expect(virtualCard["runs-on"]).toEqual(["self-hosted", "ci-jobvm", "node-nfc"]);
    expect(virtualCard.environment).toBeUndefined();
    expect(virtualCard["timeout-minutes"]).toBeGreaterThan(0);

    const phone = hil.jobs["phone-as-reader"]!;
    expect(phone["runs-on"]).toEqual([
      "self-hosted",
      "ci-jobvm",
      "node-nfc",
      "hw-${{ inputs.phone_place }}",
    ]);
    expect(phone.environment).toBe("hardware-lab");
    expect(phone["timeout-minutes"]).toBeGreaterThan(0);
    for (const job of [virtualCard, phone]) {
      expect(job.permissions).toEqual({ contents: "read" });
    }

    // A VM without what the job needs ends as skipped, and says what was missing.
    const virtualSteps = virtualCard.steps ?? [];
    const virtualRun = virtualSteps.find((s) => s.name === "Check the job VM's capabilities and run the virtual card round trip")?.run ?? "";
    expect(virtualRun).toContain('"status":"skipped-missing-capability"');
    expect(virtualRun).toContain("test-results/hil/capability.json");
    expect(virtualRun).toContain("--config tests/vpcsc/vitest.vpcsc.config.js");

    const phoneSteps = phone.steps ?? [];
    const preflight = phoneSteps.find((s) => s.name === "Check what the VM was lent, then refuse what the harness cannot yet do")!;
    expect(preflight.run).toContain('"status":"skipped-missing-capability"');
    expect(preflight.run).toContain("Refusing to report green on an unimplemented tier.");
    const fakeSuite = phoneSteps.find((s) => s.name === "The harness's own fake suite (no hardware, no network) on this VM")?.run ?? "";
    expect(fakeSuite).toContain("python3 -m pytest tests/hil/");
    expect(fakeSuite).not.toContain("--hil");

    const tmp = mkdtempSync(path.join(tmpdir(), "bcw-hil-"));
    try {
      // No lease lent: skipped, with the place named in the record.
      const unleased = runIsolatedBash(preflight.run!, { PHONE_PLACE: "phone-s20", PATH: process.env.PATH ?? "" }, tmp);
      expect(unleased.exitCode).toBe(0);
      const record = JSON.parse(readFileSync(path.join(tmp, "test-results/hil/capability.json"), "utf8")) as {
        status: string;
        missing: string;
        place: string;
      };
      expect(record.status).toBe("skipped-missing-capability");
      expect(record.missing).toContain("LABGRID_LEASE_SOCKETS unset");
      expect(record.place).toBe("phone-s20");

      // A lease lent (one real socket, an adb on the PATH): the job refuses to go green on the
      // tier it cannot run yet, and says why.
      const socketPath = path.join(tmp, "lease-serial.sock");
      const listener = createServer();
      listener.listen(socketPath);
      await new Promise<void>((resolve) => listener.once("listening", resolve));
      try {
        mkdirSync(path.join(tmp, "bin"));
        writeFileSync(path.join(tmp, "bin", "adb"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const lent = runIsolatedBash(
          preflight.run!,
          { PHONE_PLACE: "phone-s20", LABGRID_LEASE_SOCKETS: socketPath, PATH: `${tmp}/bin:${process.env.PATH ?? ""}` },
          tmp
        );
        expect(lent.exitCode).toBe(1);
        expect(lent.stdout).toContain("this tier is not implemented");
        expect(lent.stderr).toContain("Refusing to report green on an unimplemented tier.");
      } finally {
        listener.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps the ecosystem browser executor manual-only, read-only, judged on its report, and run with no network", () => {
    const raw = readFileSync(path.join(WORKFLOWS_DIR, "ci-ecosystem-browser.yml"), "utf8");
    const doc = parseWorkflowYaml("ci-ecosystem-browser.yml");
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
    expect(doc.permissions).toEqual({ contents: "read" });

    const job = doc.jobs["ecosystem-browser"]!;
    expect(job.permissions).toEqual({ contents: "read" });
    const names = (job.steps ?? []).map((s) => s.name);
    const preflightAt = names.indexOf("Preflight, that this runner can provide a network namespace with no network");
    const runAt = names.indexOf("Run the ecosystem journey in the browser tier, with no network");
    const uploadAt = names.indexOf("Upload the ecosystem browser report");
    expect(preflightAt).toBeGreaterThan(-1);
    expect(runAt).toBeGreaterThan(preflightAt);
    expect(uploadAt).toBeGreaterThan(runAt);

    const step = (name: string) => job.steps?.find((s) => s.name === name)?.run ?? "";
    // The preflight tries an unprivileged user namespace first, then root's own
    // network namespace through the runner's sudo (the GitHub runner image
    // refuses the uid map the first one writes), and fails when neither works.
    const preflight = step("Preflight, that this runner can provide a network namespace with no network");
    const unprivileged = preflight.indexOf("unshare --map-root-user --net sh -c 'ip link set lo up'");
    const rooted = preflight.indexOf("sudo unshare --net sh -c 'ip link set lo up'");
    expect(unprivileged).toBeGreaterThan(-1);
    expect(preflight.indexOf("elif")).toBeGreaterThan(unprivileged);
    expect(rooted).toBeGreaterThan(preflight.indexOf("elif"));
    expect(preflight).toMatch(/\n\s*else\n\s*echo "::error::[^"\n]*"\n\s*exit 1\n\s*fi\n/);
    expect(preflight).toContain(`echo "namespace=$NAMESPACE" >> "$GITHUB_ENV"`);
    // The run enters the namespace the preflight chose, carrying the invoking
    // user's home in (root's own namespace has HOME=/root, and the browsers
    // were installed under the invoking user's), and the executor is invoked
    // nowhere else: not outside a namespace, not in the preflight.
    expect(step("Run the ecosystem journey in the browser tier, with no network")).toBe(
      '${{ env.namespace }} sh -c "ip link set lo up && export HOME=$HOME && exec node scripts/dev/ecosystem-browser.mjs"\n'
    );
    expect(preflight).not.toContain("ecosystem-browser.mjs");
    expect(raw.match(/node scripts\/dev\/ecosystem-browser\.mjs/g)?.length).toBe(1);
    expect(job.steps?.[uploadAt]?.if).toBe("always()");
    // The executor judges the run on its JSON report: a reporter of the workflow's own would silence it.
    expect(raw).not.toMatch(/--reporter=/);
    expect(raw).not.toMatch(/npx playwright test/);
  });

  it("checks and conditionally installs PyYAML before running the unit tier in every job that runs it", () => {
    const unitTierRunPattern = /(?:^|\n)\s*(?:npm test\b|npx vitest run\s+--maxWorkers=)/;
    const matchedJobs: string[] = [];

    for (const file of repoOwnedWorkflows) {
      const doc = parseWorkflowYaml(file);
      for (const [jobId, job] of Object.entries(doc.jobs)) {
        const steps = job.steps ?? [];
        const unitIdx = steps.findIndex((s) => s.run && unitTierRunPattern.test(s.run));
        if (unitIdx === -1) continue;
        matchedJobs.push(`${file}:${jobId}`);

        const yamlIdx = steps.findIndex(
          (s) =>
            s.run &&
            s.run.includes('python3 -c "import yaml"') &&
            s.run.includes("python3-yaml")
        );
        expect(yamlIdx, `${file}:${jobId} missing PyYAML prerequisite check step`).toBeGreaterThanOrEqual(0);
        expect(yamlIdx, `${file}:${jobId} must check PyYAML before running unit tests`).toBeLessThan(unitIdx);
      }
    }

    expect(matchedJobs.sort()).toEqual([
      "ci-extended.yml:vitest-core",
      "ci.yml:deploy-production",
      "ci.yml:test",
    ]);
  });

  it("runs the fault-injection suite before a merge, and has the results check judge it", () => {
    const ci = parseWorkflowYaml("ci.yml");
    const steps = ci.jobs["test"]?.steps ?? [];
    const names = steps.map((s) => s.name ?? "");
    const faultAt = names.indexOf("Fault-injection suite");
    const integrationAt = names.indexOf("Integration tests");
    const checkAt = names.findIndex((n) => n.startsWith("Check test results"));
    expect(faultAt, "ci.yml: the test job must run the fault-injection suite").toBeGreaterThan(integrationAt);
    expect(checkAt).toBeGreaterThan(faultAt);
    expect(steps[faultAt]?.run).toBe(
      "npm run test:fault -- --maxWorkers=2 --reporter=default --reporter=json --outputFile=test-results/ci/fault.json"
    );
    const check = steps[checkAt]?.run ?? "";
    for (const report of ["vectors", "unit", "do", "integration", "fault"]) {
      expect(check).toContain(`--report ${report}=test-results/ci/${report}.json`);
    }

    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["test:fault"]).toBe("vitest run --config tests/fault/vitest.fault.config.js");
    expect((pkg.scripts["test:all"] ?? "").split("&&").map((s) => s.trim())).toEqual([
      "npm test",
      "npm run test:do",
      "npm run test:integration",
      "npm run test:fault",
    ]);

    const allowlist = JSON.parse(readFileSync(path.join(REPO_ROOT, "scripts/ci/skip-allowlist.json"), "utf8")) as {
      tiers: Record<string, { format: string; minPassed: number; allowedSkips: unknown[] }>;
    };
    const faultTier = allowlist.tiers.fault;
    expect(faultTier, "skip-allowlist.json: the fault tier must exist").toBeDefined();
    expect(faultTier?.format).toBe("vitest");
    expect(faultTier?.minPassed ?? 0).toBeGreaterThanOrEqual(60);
    expect(faultTier?.allowedSkips).toEqual([]);
  });

  it("skips the virtual PC/SC roundtrip, rather than failing it, whenever a capability the rig needs is absent", () => {
    const doc = parseWorkflowYaml("ci-extended.yml");
    const gate =
      doc.jobs["vpcsc-roundtrip"]?.steps?.find((s) => s.name === "Check virtual PC/SC capabilities and run roundtrip")
        ?.run ?? "";
    expect(gate).not.toBe("");

    const setupVenv = readFileSync(path.join(REPO_ROOT, "tools", "vpcsc", "setup-venv.sh"), "utf8");
    const hostImports = (/HOST_IMPORTS=\(([^)]*)\)/.exec(setupVenv)?.[1] ?? "").trim().split(/\s+/);
    expect(hostImports).toEqual(expect.arrayContaining(["Cryptodome", "virtualsmartcard"]));
    const gateImports = (/HOST_IMPORTS=\(([^)]*)\)/.exec(gate)?.[1] ?? "").trim().split(/\s+/);
    expect([...gateImports].sort(), "the gate probes the host imports the venv needs, all of them and no others").toEqual(
      [...hostImports].sort()
    );
    expect(gate, "the probe must judge what the venv will see, nothing stricter").toContain(
      'python3 -c "import $module"'
    );
    const resultsStep =
      doc.jobs["vpcsc-roundtrip"]?.steps?.find((s) => s.name === "Check virtual PC/SC test results")?.run ?? "";
    expect(resultsStep).not.toBe("");

    const fixture = mkdtempSync(path.join(tmpdir(), "vpcsc-gate-"));
    try {
      const stubs = path.join(fixture, "stubs");
      const scripts: Record<string, string> = {
        python3: [
          "#!/bin/sh",
          'for arg in "$@"; do',
          "  for name in $VPCSC_STUB_MISSING_IMPORTS; do",
          '    [ "$arg" = "import $name" ] && exit 1',
          "  done",
          "done",
          "exit 0",
        ].join("\n"),
        "setup-venv.sh": "#!/bin/sh\ntouch setup-venv-reached",
        npx: "#!/bin/sh\nexit 0",
        pcscd: "#!/bin/sh\nexit 0",
      };
      for (const [name, body] of Object.entries(scripts)) {
        const file =
          name === "setup-venv.sh" ? path.join(fixture, "tools", "vpcsc", name) : path.join(stubs, name);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, `${body}\n`, { mode: 0o755 });
      }
      const driver = path.join(stubs, "libifdvpcd.so");
      writeFileSync(driver, "");

      const runGate = (absent: ReadonlySet<string>) => {
        rmSync(path.join(fixture, "test-results"), { recursive: true, force: true });
        rmSync(path.join(fixture, "setup-venv-reached"), { force: true });
        const result = runIsolatedBash(
          gate,
          {
            PATH: `${stubs}${path.delimiter}${process.env.PATH ?? ""}`,
            VPCSC_STUB_MISSING_IMPORTS: hostImports.filter((name) => absent.has(name)).join(" "),
            VPCSC_PCSCD_BIN: absent.has("pcscd") ? path.join(fixture, "no-pcscd") : path.join(stubs, "pcscd"),
            VPCSC_DRIVER: absent.has("driver") ? path.join(fixture, "no-driver.so") : driver,
          },
          fixture
        );
        const capability = path.join(fixture, "test-results", "vpcsc", "capability.json");
        const report: { status?: unknown; missing?: unknown } = existsSync(capability)
          ? (JSON.parse(readFileSync(capability, "utf8")) as { status?: unknown; missing?: unknown })
          : {};
        return {
          exitCode: result.exitCode,
          stderr: result.stderr,
          status: report.status,
          skipped: typeof report.missing === "string" ? report.missing.split(" ") : [],
          reached: existsSync(path.join(fixture, "setup-venv-reached")),
          resultsExit: runIsolatedBash(resultsStep, {}, fixture).exitCode,
        };
      };

      for (const module of hostImports) {
        const outcome = runGate(new Set([module]));
        expect(outcome.exitCode, `${module} absent: exit code`).toBe(0);
        expect(outcome.reached, `${module} absent: must not reach the venv`).toBe(false);
        expect(outcome.skipped, `${module} absent: must be named`).toContain(`import:${module}`);
        expect(outcome.status).toBe("skipped-missing-capability");
        expect(outcome.resultsExit, `${module} absent: the job's result check must accept the skip`).toBe(0);
      }
      const absentPaths: Record<string, string> = {
        pcscd: path.join(fixture, "no-pcscd"),
        driver: path.join(fixture, "no-driver.so"),
      };
      for (const [capability, where] of Object.entries(absentPaths)) {
        const outcome = runGate(new Set([capability]));
        expect([capability, outcome.exitCode], `${capability} absent: exit code`).toEqual([capability, 0]);
        expect(outcome.reached, `${capability} absent: must not reach the venv`).toBe(false);
        expect(outcome.skipped, `${capability} absent: must be named`).toContain(where);
        expect(outcome.resultsExit, `${capability} absent: the job's result check must accept the skip`).toBe(0);
      }
      const present = runGate(new Set());
      expect(present).toEqual({
        exitCode: 0,
        stderr: "",
        status: undefined,
        skipped: [],
        reached: true,
        resultsExit: 1,
      });
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("gives the virtual PC/SC roundtrip the image's own Python and the packages it takes from the host", () => {
    const doc = parseWorkflowYaml("ci-extended.yml");
    const steps = doc.jobs["vpcsc-roundtrip"]?.steps ?? [];
    for (const step of steps) {
      expect(
        step.uses ?? "",
        "ci-extended.yml:vpcsc-roundtrip must not put another interpreter ahead of the image's own: the apt packages are built for that one"
      ).not.toMatch(/^actions\/setup-python@/);
    }

    const names = steps.map((s) => s.name ?? "");
    const installStep = names.indexOf("Install PC/SC packages");
    expect(installStep, "ci-extended.yml:vpcsc-roundtrip: the install step by its name").toBeGreaterThan(-1);
    const install = steps[installStep]?.run ?? "";
    expect(install).not.toContain("|| true");
    const packages = install.split("\n").filter((line) => line.includes("pcscd libpcsclite-dev"));
    expect(packages).toHaveLength(1);
    expect(packages[0]?.trim().split(/\s+/)).toEqual([
      "sudo",
      "apt-get",
      "install",
      "-y",
      "--no-install-recommends",
      "pcscd",
      "libpcsclite-dev",
      "swig",
      "python3-venv",
      "python3-pycryptodome",
      "python3-virtualsmartcard",
      "vsmartcard-vpcd",
    ]);
    expect(names.indexOf("Check virtual PC/SC capabilities and run roundtrip")).toBeGreaterThan(installStep);
  });

  it.skipIf(!HAS_UNSHARE_NET)("keeps the workflow shell text it runs away from the network", async () => {
    const listener = await listenOnTcpLoopback("reachable");
    const dir = mkdtempSync(path.join(tmpdir(), "bcw-net-guard-"));
    try {
      const probe =
        `node -e "require('node:net').connect(${listener.port}, '127.0.0.1')` +
        `.on('connect', () => process.exit(0)).on('error', () => process.exit(3))"`;
      const guarded = runIsolatedBash(probe, {}, dir);
      expect([guarded.exitCode, guarded.stdout], "inside the guard the listener is unreachable").toEqual([3, ""]);
      let unguarded: number | null = null;
      try {
        execFileSync("bash", ["-e", "-c", probe], { cwd: dir, stdio: "ignore", timeout: 10_000 });
        unguarded = 0;
      } catch (err: unknown) {
        unguarded = (err as { status?: number | null }).status ?? null;
      }
      expect(unguarded, "without the guard the same probe connects").toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await listener.close();
    }
  });
});
