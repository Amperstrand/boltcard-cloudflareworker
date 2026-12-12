import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CHECK_SCRIPT = path.join(REPO_ROOT, "scripts", "ci", "check-deploy-version.sh");
const CI_WORKFLOW = path.join(REPO_ROOT, ".github", "workflows", "ci.yml");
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

interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, unknown>;
}

interface WorkflowJob {
  steps?: WorkflowStep[];
}

interface WorkflowDoc {
  jobs: Record<string, WorkflowJob>;
}

interface StubHttpResponse {
  status?: string;
  body: string;
  curlExitCode?: number;
  emitStatusOnError?: boolean;
  curlStderr?: string;
}

interface RunOptions {
  rev?: string;
  gitFail?: boolean;
  jqMissing?: boolean;
  responses: StubHttpResponse[];
}

interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  curlCalls: number;
  curlUrls: string[];
  curlArgvs: string[][];
  sleeps: string[];
}

function parseCiWorkflow(): WorkflowDoc {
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
  const out = execFileSync("python3", ["-c", py, CI_WORKFLOW], { encoding: "utf8" });
  return JSON.parse(out) as WorkflowDoc;
}

function runInIsolatedEnv(bashArgs: string[], options: RunOptions): RunResult {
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
      'show_error=0',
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

function runCheckScript(cliArgs: string[], options: RunOptions): RunResult {
  return runInIsolatedEnv([CHECK_SCRIPT, ...cliArgs], options);
}

function runWorkflowStep(stepRun: string, options: RunOptions): RunResult {
  return runInIsolatedEnv(["-e", "-c", stepRun], options);
}

describe("deploy version read-back (scripts/ci/check-deploy-version.sh and ci.yml)", () => {
  const TEST_HOST = "https://example.com";
  const TEST_STATUS_URL = `${TEST_HOST}/status`;

  it("blocks real outbound network calls even when bypassing the stubbed curl binary", () => {
    const res = runInIsolatedEnv(
      ["-e", "-c", '"$REAL_CURL" -fsS --connect-timeout 2 --max-time 2 https://example.com/'],
      { responses: [] }
    );
    expect(res.exitCode, `stdout=${res.stdout} stderr=${res.stderr}`).toBe(7);
    expect(res.stderr).toMatch(/Failed to connect|Couldn't connect|Network is unreachable/i);
    expect(res.curlCalls).toBe(0);
  });

  it("wires both deploy-staging and deploy-production to scripts/ci/check-deploy-version.sh in order", () => {
    expect(existsSync(CHECK_SCRIPT)).toBe(true);
    execFileSync("bash", ["-n", CHECK_SCRIPT], { stdio: "pipe" });

    const ci = parseCiWorkflow();
    const stagingSteps = ci.jobs["deploy-staging"]?.steps ?? [];
    const prodSteps = ci.jobs["deploy-production"]?.steps ?? [];

    const stagingDeployIdx = stagingSteps.findIndex((s) => s.name === "Deploy to staging");
    const stagingCheckIdx = stagingSteps.findIndex((s) => s.name === "Staging revision read-back");
    expect(stagingDeployIdx).toBeGreaterThanOrEqual(0);
    expect(stagingCheckIdx).toBeGreaterThan(stagingDeployIdx);
    expect(stagingSteps[stagingCheckIdx]?.run).toContain("scripts/ci/check-deploy-version.sh");
    expect(stagingSteps[stagingCheckIdx]?.run).toContain("https://boltcard-staging.psbt.me");
    expect(stagingSteps[stagingCheckIdx]?.env).toBeUndefined();

    const prodDeployIdx = prodSteps.findIndex((s) => s.name === "Deploy to production");
    const prodCheckIdx = prodSteps.findIndex((s) => s.name === "Production revision read-back");
    const prodSmokeIdx = prodSteps.findIndex((s) => s.name === "Production smoke test");
    expect(prodDeployIdx).toBeGreaterThanOrEqual(0);
    expect(prodCheckIdx).toBeGreaterThan(prodDeployIdx);
    expect(prodSmokeIdx).toBeGreaterThan(prodCheckIdx);
    expect(prodSteps[prodDeployIdx]?.run).toContain('npx wrangler deploy --define "__BUILD_REVISION__:\\"$REV\\""');
    expect(prodSteps[prodCheckIdx]?.run).toContain("scripts/ci/check-deploy-version.sh");
    expect(prodSteps[prodCheckIdx]?.run).toContain("https://boltcardpoc.psbt.me");
    expect(prodSteps[prodCheckIdx]?.env).toBeUndefined();
    expect(prodSteps[prodSmokeIdx]?.run).toContain("node scripts/live-smoke-test.mjs https://boltcardpoc.psbt.me");
  });

  it("does not expose CLOUDFLARE_API_TOKEN to either revision read-back step", () => {
    const ci = parseCiWorkflow();
    const stagingStep = (ci.jobs["deploy-staging"]?.steps ?? []).find(
      (s) => s.name === "Staging revision read-back"
    );
    const prodStep = (ci.jobs["deploy-production"]?.steps ?? []).find(
      (s) => s.name === "Production revision read-back"
    );
    expect(stagingStep, "Staging revision read-back step missing from deploy-staging").toBeDefined();
    expect(prodStep, "Production revision read-back step missing from deploy-production").toBeDefined();
    for (const step of [stagingStep!, prodStep!]) {
      expect(step.env).toBeUndefined();
      expect(JSON.stringify(step)).not.toContain("CLOUDFLARE_API_TOKEN");
    }
  });

  function expectCurlContract(argv: string[] | undefined, expectedUrl: string): void {
    expect(argv).toBeDefined();
    const args = argv!;
    const hasSilent = args.includes("-s") || args.includes("-sS") || args.includes("--silent");
    const hasShowError = args.includes("-S") || args.includes("-sS") || args.includes("--show-error");
    expect(hasSilent, `missing silent flag (-s/-sS) in ${JSON.stringify(args)}`).toBe(true);
    expect(hasShowError, `missing show-error flag (-S/-sS) in ${JSON.stringify(args)}`).toBe(true);

    const connectIdx = args.indexOf("--connect-timeout");
    expect(connectIdx, `missing --connect-timeout in ${JSON.stringify(args)}`).toBeGreaterThanOrEqual(0);
    expect(args[connectIdx + 1]).toBe("10");

    const maxTimeIdx = args.indexOf("--max-time");
    expect(maxTimeIdx, `missing --max-time in ${JSON.stringify(args)}`).toBeGreaterThanOrEqual(0);
    expect(args[maxTimeIdx + 1]).toBe("30");

    const outIdx = args.indexOf("-o");
    expect(outIdx, `missing -o in ${JSON.stringify(args)}`).toBeGreaterThanOrEqual(0);
    expect(args[outIdx + 1]).toMatch(/^[^-].+/);

    const writeOutIdx = args.indexOf("-w");
    expect(writeOutIdx, `missing -w in ${JSON.stringify(args)}`).toBeGreaterThanOrEqual(0);
    expect(args[writeOutIdx + 1]).toBe("%{http_code}");

    expect(args[args.length - 1]).toBe(expectedUrl);
  }

  it("accepts HTTP 200 with a matching version, works when executed directly, and normalizes trailing slashes", () => {
    const res = runCheckScript([`${TEST_HOST}///`, "8411be9", "Production"], {
      responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "8411be9" }) }],
    });
    expect(res.exitCode, `stdout=${res.stdout} stderr=${res.stderr}`).toBe(0);
    expect(res.stdout).toContain("Production health check passed (200, version=8411be9) on attempt 1/10");
    expect(res.curlCalls).toBe(1);
    expect(res.curlUrls).toEqual([TEST_STATUS_URL]);
    expectCurlContract(res.curlArgvs[0], TEST_STATUS_URL);
    expect(res.sleeps).toEqual(["5"]);

    const directExec = runInIsolatedEnv(["-e", "-c", `./scripts/ci/check-deploy-version.sh "${TEST_HOST}" "8411be9" "Production"`], {
      responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "8411be9" }) }],
    });
    expect(directExec.exitCode, `stdout=${directExec.stdout} stderr=${directExec.stderr}`).toBe(0);
    expect(directExec.stdout).toContain("Production health check passed (200, version=8411be9) on attempt 1/10");
    expect(directExec.curlCalls).toBe(1);
    expect(directExec.curlUrls).toEqual([TEST_STATUS_URL]);
    expectCurlContract(directExec.curlArgvs[0], TEST_STATUS_URL);
  });

  it("uses default label when omitted", () => {
    const res = runCheckScript([TEST_HOST, "8411be9"], {
      responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "8411be9" }) }],
    });
    expect(res.exitCode, `stdout=${res.stdout} stderr=${res.stderr}`).toBe(0);
    expect(res.stdout).toContain("Deploy health check passed (200, version=8411be9) on attempt 1/10");
    expect(res.curlCalls).toBe(1);
    expect(res.curlUrls).toEqual([TEST_STATUS_URL]);
  });

  it("retries on stale version and succeeds once the expected revision appears", () => {
    const res = runCheckScript([TEST_HOST, "8411be9", "Production"], {
      responses: [
        { status: "200", body: JSON.stringify({ status: "OK", version: "old0001" }) },
        { status: "200", body: JSON.stringify({ status: "OK", version: "old0001" }) },
        { status: "200", body: JSON.stringify({ status: "OK", version: "8411be9" }) },
      ],
    });
    expect(res.exitCode, `stdout=${res.stdout} stderr=${res.stderr}`).toBe(0);
    expect(res.stdout).toContain("Production health check passed (200, version=8411be9) on attempt 3/10");
    expect(res.curlCalls).toBe(3);
    expect(res.curlUrls).toEqual(Array(3).fill(TEST_STATUS_URL));
    expect(res.sleeps).toEqual(["5", "5", "5"]);
  });

  it.each([
    { name: "wrong commit SHA", version: "deadbee" },
    { name: "unbaked dev version", version: "dev" },
    { name: "reported version extends the expected revision", version: "8411be90" },
  ])("fails after bounded retries for $name", ({ version }) => {
    const res = runCheckScript([TEST_HOST, "8411be9", "Production"], {
      responses: [{ status: "200", body: JSON.stringify({ status: "OK", version }) }],
    });
    expect(res.exitCode, `stdout=${res.stdout} stderr=${res.stderr}`).toBe(1);
    expect(res.stdout).toContain(`expected version=8411be9, got version=${version}`);
    expect(res.curlCalls).toBe(10);
    expect(res.curlUrls).toEqual(Array(10).fill(TEST_STATUS_URL));
    expect(res.sleeps).toHaveLength(10);
  });

  const immediateFailCases: Array<{
    name: string;
    cliArgs?: string[];
    expectedCurlCalls: number;
    options: RunOptions;
  }> = [
    {
      name: "missing version field",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: JSON.stringify({ status: "OK" }) }] },
    },
    {
      name: "empty version string",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "" }) }] },
    },
    {
      name: "whitespace-only version string",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "   " }) }] },
    },
    {
      name: "version containing internal space",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "8411 be9" }) }] },
    },
    {
      name: "null version",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: null }) }] },
    },
    {
      name: "numeric version",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: 8411 }) }] },
    },
    {
      name: "boolean version",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: true }) }] },
    },
    {
      name: "array version",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: ["8411be9"] }) }] },
    },
    {
      name: "object version",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: { rev: "8411be9" } }) }] },
    },
    {
      name: "control character (newline) in version",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "8411be9\n" }) }] },
    },
    {
      name: "control character (NUL) in version",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "8411be9\u0000" }) }] },
    },
    {
      name: "control character (DEL) in version",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "8411be9\u007f" }) }] },
    },
    {
      name: "non-ASCII character in version",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "8411be9\u00a0" }) }] },
    },
    {
      name: "HTTP 500 with matching version",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "500", body: JSON.stringify({ status: "OK", version: "8411be9" }) }] },
    },
    {
      name: "HTTP 503 with matching version",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "503", body: JSON.stringify({ status: "OK", version: "8411be9" }) }] },
    },
    {
      name: "HTTP 404 with matching version",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "404", body: JSON.stringify({ status: "OK", version: "8411be9" }) }] },
    },
    {
      name: "HTTP 302 with matching version",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "302", body: JSON.stringify({ status: "OK", version: "8411be9" }) }] },
    },
    {
      name: "unparseable JSON body",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: "{not-valid-json" }] },
    },
    {
      name: "HTML error page with HTTP 200",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: "<html><body>OK</body></html>" }] },
    },
    {
      name: "empty response body with HTTP 200",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: "" }] },
    },
    {
      name: "JSON array body instead of object",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: JSON.stringify([{ status: "OK", version: "8411be9" }]) }] },
    },
    {
      name: "JSON string body instead of object",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "200", body: JSON.stringify("8411be9") }] },
    },
    {
      name: "two concatenated JSON objects",
      expectedCurlCalls: 1,
      options: {
        responses: [
          {
            status: "200",
            body: `${JSON.stringify({ status: "OK", version: "8411be9" })}${JSON.stringify({ status: "OK", version: "8411be9" })}`,
          },
        ],
      },
    },
    {
      name: "curl connection failure emitting 000",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "000", body: "", curlExitCode: 7, emitStatusOnError: true }] },
    },
    {
      name: "curl timeout failure",
      expectedCurlCalls: 1,
      options: { responses: [{ status: "000", body: "", curlExitCode: 28 }] },
    },
    {
      name: "missing jq binary",
      expectedCurlCalls: 1,
      options: {
        jqMissing: true,
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "8411be9" }) }],
      },
    },
    {
      name: "missing target URL",
      cliArgs: [],
      expectedCurlCalls: 0,
      options: { responses: [] },
    },
    {
      name: "invalid non-http URL",
      cliArgs: ["ftp://example.com", "8411be9", "Production"],
      expectedCurlCalls: 0,
      options: { responses: [] },
    },
    {
      name: "plain http URL (non-https)",
      cliArgs: ["http://example.com", "8411be9", "Production"],
      expectedCurlCalls: 0,
      options: { responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "8411be9" }) }] },
    },
    {
      name: "empty host URL",
      cliArgs: ["https://", "8411be9", "Production"],
      expectedCurlCalls: 0,
      options: { responses: [] },
    },
    {
      name: "URL containing query string",
      cliArgs: ["https://example.com?foo=1", "8411be9", "Production"],
      expectedCurlCalls: 0,
      options: { responses: [] },
    },
    {
      name: "URL containing fragment",
      cliArgs: ["https://example.com#section", "8411be9", "Production"],
      expectedCurlCalls: 0,
      options: { responses: [] },
    },
    {
      name: "empty expected revision",
      cliArgs: [TEST_HOST, "", "Production"],
      expectedCurlCalls: 0,
      options: { responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "" }) }] },
    },
    {
      name: "whitespace in expected revision",
      cliArgs: [TEST_HOST, "8411 be9", "Production"],
      expectedCurlCalls: 0,
      options: { responses: [] },
    },
    {
      name: "too many arguments",
      cliArgs: [TEST_HOST, "8411be9", "Production", "extra"],
      expectedCurlCalls: 0,
      options: { responses: [] },
    },
  ];

  it.each(immediateFailCases)("refuses $name immediately", ({ cliArgs, expectedCurlCalls, options }) => {
    const res = runCheckScript(cliArgs ?? [TEST_HOST, "8411be9", "Production"], options);
    expect(res.exitCode, `stdout=${res.stdout} stderr=${res.stderr}`).toBe(1);
    expect(res.curlCalls).toBe(expectedCurlCalls);
    expect(res.curlUrls).toEqual(Array(expectedCurlCalls).fill(TEST_STATUS_URL));
  });

  it("reports HTTP 000 and curl transport error cause cleanly on curl failure without duplicated status lines", () => {
    const res = runCheckScript([TEST_HOST, "8411be9", "Production"], {
      responses: [
        {
          status: "000",
          body: "",
          curlExitCode: 7,
          emitStatusOnError: true,
          curlStderr: "curl: (7) Failed to connect to example.com port 443: Connection refused\n",
        },
      ],
    });
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toContain("got HTTP 000\n");
    expect(res.stdout).not.toContain("000\n000");
    expect(res.stderr).toContain("Failed to connect to example.com port 443: Connection refused");
  });

  describe("CI deploy-production revision read-back step (extracted from ci.yml)", () => {
    const PROD_STATUS_URL = "https://boltcardpoc.psbt.me/status";

    function getProductionCheckRun(): string {
      const ci = parseCiWorkflow();
      const step = (ci.jobs["deploy-production"]?.steps ?? []).find(
        (s) => s.name === "Production revision read-back"
      );
      expect(step?.run, "Production revision read-back step missing from deploy-production").toBeTruthy();
      return step!.run!;
    }

    it("passes on HTTP 200 with matching production /status version", () => {
      const res = runWorkflowStep(getProductionCheckRun(), {
        rev: "8411be9",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "8411be9" }) }],
      });
      expect(res.exitCode, `stdout=${res.stdout} stderr=${res.stderr}`).toBe(0);
      expect(res.stdout).toContain("Production health check passed (200, version=8411be9) on attempt 1/10");
      expect(res.curlCalls).toBe(1);
      expect(res.curlUrls).toEqual([PROD_STATUS_URL]);
    });

    it("retries on stale production version and succeeds on attempt 3", () => {
      const res = runWorkflowStep(getProductionCheckRun(), {
        rev: "8411be9",
        responses: [
          { status: "200", body: JSON.stringify({ status: "OK", version: "prev001" }) },
          { status: "200", body: JSON.stringify({ status: "OK", version: "prev001" }) },
          { status: "200", body: JSON.stringify({ status: "OK", version: "8411be9" }) },
        ],
      });
      expect(res.exitCode, `stdout=${res.stdout} stderr=${res.stderr}`).toBe(0);
      expect(res.stdout).toContain("Production health check passed (200, version=8411be9) on attempt 3/10");
      expect(res.curlCalls).toBe(3);
      expect(res.curlUrls).toEqual(Array(3).fill(PROD_STATUS_URL));
      expect(res.sleeps).toEqual(["5", "5", "5"]);
    });

    it("fails the production job when version never updates, is missing/empty, or /status is non-200 or invalid", () => {
      const wrong = runWorkflowStep(getProductionCheckRun(), {
        rev: "8411be9",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "stale00" }) }],
      });
      expect(wrong.exitCode).toBe(1);
      expect(wrong.curlCalls).toBe(10);
      expect(wrong.curlUrls).toEqual(Array(10).fill(PROD_STATUS_URL));

      for (const bad of [
        { status: "200", body: JSON.stringify({ status: "OK" }) },
        { status: "200", body: JSON.stringify({ status: "OK", version: "" }) },
        { status: "502", body: JSON.stringify({ status: "OK", version: "8411be9" }) },
        { status: "200", body: "not-json" },
        { status: "000", body: "", curlExitCode: 7 },
      ]) {
        const res = runWorkflowStep(getProductionCheckRun(), {
          rev: "8411be9",
          responses: [bad],
        });
        expect(res.exitCode).toBe(1);
        expect(res.curlCalls).toBe(1);
        expect(res.curlUrls).toEqual([PROD_STATUS_URL]);
      }

      const emptyRev = runWorkflowStep(getProductionCheckRun(), {
        rev: "",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "" }) }],
      });
      expect(emptyRev.exitCode).toBe(1);
      expect(emptyRev.curlCalls).toBe(0);

      const gitFail = runWorkflowStep(getProductionCheckRun(), {
        gitFail: true,
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "8411be9" }) }],
      });
      expect(gitFail.exitCode).toBe(128);
      expect(gitFail.curlCalls).toBe(0);
    });

    it("also keeps deploy-staging revision read-back working via the shared script", () => {
      const ci = parseCiWorkflow();
      const step = (ci.jobs["deploy-staging"]?.steps ?? []).find(
        (s) => s.name === "Staging revision read-back"
      );
      expect(step?.run).toBeTruthy();
      const res = runWorkflowStep(step!.run!, {
        rev: "8411be9",
        responses: [{ status: "200", body: JSON.stringify({ status: "OK", version: "8411be9" }) }],
      });
      expect(res.exitCode, `stdout=${res.stdout} stderr=${res.stderr}`).toBe(0);
      expect(res.stdout).toContain("Staging health check passed (200, version=8411be9) on attempt 1/10");
      expect(res.curlCalls).toBe(1);
      expect(res.curlUrls).toEqual(["https://boltcard-staging.psbt.me/status"]);
    });
  });
});
