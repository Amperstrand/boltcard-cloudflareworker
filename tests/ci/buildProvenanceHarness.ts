import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
export const CHECK_DEPLOY_VERSION_SCRIPT = path.join(REPO_ROOT, "scripts", "ci", "check-deploy-version.sh");
export const CI_WORKFLOW_PATH = path.join(REPO_ROOT, ".github", "workflows", "ci.yml");

const CLOSED_LOOPBACK_PROXY = "http://127.0.0.1:1";

const REAL_CURL = execFileSync("which", ["curl"], { encoding: "utf8" }).trim();
const REAL_JQ = execFileSync("which", ["jq"], { encoding: "utf8" }).trim();

const HAS_UNSHARE_NET = (() => {
  try {
    execFileSync("unshare", ["-rn", "true"], { stdio: "ignore", timeout: 2_000 });
    return true;
  } catch {
    return false;
  }
})();

export interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, unknown>;
  "timeout-minutes"?: number;
}

export interface WorkflowJob {
  steps?: WorkflowStep[];
}

export interface WorkflowDoc {
  jobs: Record<string, WorkflowJob>;
}

export interface StubHttpResponse {
  status?: string;
  body: string;
  curlExitCode?: number;
  emitStatusOnError?: boolean;
  curlStderr?: string;
}

export interface IsolatedBashRunOptions {
  rev?: string;
  gitFail?: boolean;
  jqMissing?: boolean;
  responses: StubHttpResponse[];
}

export interface IsolatedBashRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  curlCalls: number;
  curlUrls: string[];
  curlArgvs: string[][];
  sleeps: string[];
}

export function parseCiWorkflow(): WorkflowDoc {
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
    out = execFileSync("python3", ["-c", py, CI_WORKFLOW_PATH], { encoding: "utf8" });
  } catch (error) {
    const stderr =
      error instanceof Error && "stderr" in error ? String((error as { stderr?: unknown }).stderr) : "";
    throw new Error(
      "tests/ci/buildProvenanceHarness.ts needs python3 with PyYAML on PATH to parse ci.yml " +
        "(present on ubuntu-latest; on a developer machine: python3 -m pip install pyyaml). " +
        "Parser output: " +
        stderr.slice(0, 300)
    );
  }
  return JSON.parse(out) as WorkflowDoc;
}

export function getCiWorkflowStepRun(jobName: string, stepName: string): string {
  const ci = parseCiWorkflow();
  const step = (ci.jobs[jobName]?.steps ?? []).find((s) => s.name === stepName);
  if (!step?.run) {
    throw new Error(`Could not find '${stepName}' step with a run block in job '${jobName}' of ci.yml`);
  }
  return step.run;
}

export function runInIsolatedEnv(
  bashArgs: string[],
  options: IsolatedBashRunOptions
): IsolatedBashRunResult {
  const stubDir = mkdtempSync(path.join(tmpdir(), "bcw-deploy-readback-"));
  const binDir = path.join(stubDir, "bin");
  try {
    mkdirSync(binDir);
    writeFileSync(path.join(stubDir, "curl_count"), "0");
    writeFileSync(path.join(stubDir, "curl_urls"), "");
    writeFileSync(path.join(stubDir, "sleeps"), "");

    options.responses.forEach((resp, index) => {
      const n = index + 1;
      writeFileSync(path.join(stubDir, `resp_${n}.status`), resp.status ?? "200");
      writeFileSync(path.join(stubDir, `resp_${n}.body`), resp.body);
      writeFileSync(path.join(stubDir, `resp_${n}.rc`), String(resp.curlExitCode ?? 0));
      writeFileSync(path.join(stubDir, `resp_${n}.emit_on_err`), resp.emitStatusOnError ? "1" : "0");
      writeFileSync(path.join(stubDir, `resp_${n}.stderr`), resp.curlStderr ?? "");
    });

    const gitStub = [
      "#!/usr/bin/env bash",
      'if [ "${1:-}" = "rev-parse" ] && [ "${2:-}" = "--short" ] && [ "${3:-}" = "HEAD" ]; then',
      '  if [ "${STUB_GIT_FAIL:-0}" = "1" ]; then',
      "    exit 128",
      "  fi",
      '  printf "%s\\n" "$STUB_REV"',
      "  exit 0",
      "fi",
      'echo "unexpected git invocation: $*" >&2',
      "exit 1",
      "",
    ].join("\n");

    const sleepStub = [
      "#!/usr/bin/env bash",
      'printf "%s\\n" "$*" >> "$STUB_DIR/sleeps"',
      "exit 0",
      "",
    ].join("\n");

    const jqStub = [
      "#!/usr/bin/env bash",
      'if [ "${STUB_JQ_MISSING:-0}" = "1" ]; then',
      '  echo "jq: command not found" >&2',
      "  exit 127",
      "fi",
      'exec "$REAL_JQ" "$@"',
      "",
    ].join("\n");

    const curlStub = [
      "#!/usr/bin/env bash",
      'idx=$(cat "$STUB_DIR/curl_count")',
      "idx=$((idx + 1))",
      'printf "%s" "$idx" > "$STUB_DIR/curl_count"',
      "if [ $# -gt 0 ]; then",
      '  printf "%s\\0" "$@" > "$STUB_DIR/curl_argv_${idx}"',
      "else",
      '  : > "$STUB_DIR/curl_argv_${idx}"',
      "fi",
      'out_file=""',
      'write_out=""',
      'url=""',
      "show_error=0",
      "while [ $# -gt 0 ]; do",
      '  case "$1" in',
      '    -o) out_file="$2"; shift 2 ;;',
      '    -w) write_out="$2"; shift 2 ;;',
      "    -S|-sS|--show-error) show_error=1; shift ;;",
      "    -s|-f|-L|--silent) shift ;;",
      "    --max-time|--connect-timeout) shift 2 ;;",
      '    http://*|https://*) url="$1"; shift ;;',
      "    *) shift ;;",
      "  esac",
      "done",
      'printf "%s\\n" "$url" >> "$STUB_DIR/curl_urls"',
      'pick="$idx"',
      'if [ "$pick" -gt "$STUB_RESPONSE_COUNT" ]; then',
      '  pick="$STUB_RESPONSE_COUNT"',
      "fi",
      'if [ -n "$out_file" ]; then',
      '  cp "$STUB_DIR/resp_${pick}.body" "$out_file"',
      "fi",
      'rc=$(cat "$STUB_DIR/resp_${pick}.rc")',
      'emit_on_err=$(cat "$STUB_DIR/resp_${pick}.emit_on_err")',
      'if [ "$rc" != "0" ]; then',
      '  if [ "$show_error" = "1" ] && [ -s "$STUB_DIR/resp_${pick}.stderr" ]; then',
      '    cat "$STUB_DIR/resp_${pick}.stderr" >&2',
      "  fi",
      '  if [ "$emit_on_err" = "1" ] && [ "$write_out" = "%{http_code}" ]; then',
      '    cat "$STUB_DIR/resp_${pick}.status"',
      "  fi",
      '  exit "$rc"',
      "fi",
      'if [ "$write_out" = "%{http_code}" ]; then',
      '  cat "$STUB_DIR/resp_${pick}.status"',
      "fi",
      "exit 0",
      "",
    ].join("\n");

    const stubTargets: string[] = [];
    for (const [name, content] of [
      ["git", gitStub],
      ["sleep", sleepStub],
      ["jq", jqStub],
      ["curl", curlStub],
    ] as const) {
      const target = path.join(binDir, name);
      writeFileSync(target, content);
      stubTargets.push(target);
    }
    execFileSync("chmod", ["0755", ...stubTargets], { stdio: "ignore" });

    let exitCode: number | null = 0;
    let stdout = "";
    let stderr = "";
    const cmd = HAS_UNSHARE_NET ? "unshare" : "bash";
    const args = HAS_UNSHARE_NET ? ["-rn", "bash", ...bashArgs] : bashArgs;

    try {
      stdout = execFileSync(cmd, args, {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          http_proxy: CLOSED_LOOPBACK_PROXY,
          https_proxy: CLOSED_LOOPBACK_PROXY,
          all_proxy: CLOSED_LOOPBACK_PROXY,
          HTTP_PROXY: CLOSED_LOOPBACK_PROXY,
          HTTPS_PROXY: CLOSED_LOOPBACK_PROXY,
          ALL_PROXY: CLOSED_LOOPBACK_PROXY,
          no_proxy: "",
          NO_PROXY: "",
          REAL_JQ,
          REAL_CURL,
          STUB_DIR: stubDir,
          STUB_REV: options.rev ?? "abc1234",
          STUB_GIT_FAIL: options.gitFail ? "1" : "0",
          STUB_JQ_MISSING: options.jqMissing ? "1" : "0",
          STUB_RESPONSE_COUNT: String(options.responses.length),
        },
        timeout: 10_000,
      });
    } catch (err: unknown) {
      if (typeof err === "object" && err !== null) {
        const execErr = err as { status?: number | null; stdout?: string; stderr?: string };
        exitCode = typeof execErr.status === "number" ? execErr.status : null;
        stdout = typeof execErr.stdout === "string" ? execErr.stdout : "";
        stderr = typeof execErr.stderr === "string" ? execErr.stderr : "";
      } else {
        throw err;
      }
    }

    const curlCalls = Number(readFileSync(path.join(stubDir, "curl_count"), "utf8").trim() || "0");
    const curlUrls = readFileSync(path.join(stubDir, "curl_urls"), "utf8")
      .split("\n")
      .filter((l) => l.length > 0);
    const curlArgvs: string[][] = [];
    for (let i = 1; i <= curlCalls; i++) {
      const rawArgv = readFileSync(path.join(stubDir, `curl_argv_${i}`), "utf8");
      curlArgvs.push(rawArgv.length === 0 ? [] : rawArgv.slice(0, -1).split("\0"));
    }
    const sleeps = readFileSync(path.join(stubDir, "sleeps"), "utf8")
      .split("\n")
      .filter((l) => l.length > 0);

    return { exitCode, stdout, stderr, curlCalls, curlUrls, curlArgvs, sleeps };
  } finally {
    rmSync(stubDir, { recursive: true, force: true });
  }
}

export function runCheckScript(
  cliArgs: string[],
  options: IsolatedBashRunOptions
): IsolatedBashRunResult {
  return runInIsolatedEnv([CHECK_DEPLOY_VERSION_SCRIPT, ...cliArgs], options);
}

export function runWorkflowStep(
  stepRun: string,
  options: IsolatedBashRunOptions
): IsolatedBashRunResult {
  return runInIsolatedEnv(["-e", "-c", stepRun], options);
}
