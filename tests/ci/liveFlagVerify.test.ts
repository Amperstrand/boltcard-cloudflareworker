// The posture script (scripts/live-flag-verify.mjs), under a harness that answers its requests from a list and makes
// a real network call impossible. Run by hand the script records the flag posture of the deployment, and with
// `--expect default-off` it is the daily posture watch. These tests never leave the machine (issue #241).

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const PRELOAD = path.join(REPO_ROOT, "tests", "ci", "liveFlagVerifyPreload.mjs");
const SCRIPT = path.join(REPO_ROOT, "scripts", "live-flag-verify.mjs");
const BASE = "https://flags.example";
/** What the harness's guard throws; a pin on the preload's wording. */
const GUARD_MESSAGE = "live-flag harness: a real network call was attempted";

/** What a deployment with every flag off answers, in the order the script asks: the second answer hands the tap its own `c` back as `k1`. */
const DEFAULT_OFF = [{ status: 200 }, { status: 200, k1: "$c" }, { status: 200 }, { status: 200 }, { status: 200 }];
/** `K1_FRESH` on (a 32-hex k1 that is not the card's `c`), `REPLAY_ENFORCE` on (409 on the replay) and `ALLOWED_HOSTS` set (400 on the other port). */
const ARMED = [{ status: 200 }, { status: 200, k1: "00".repeat(16) }, { status: 409 }, { status: 400 }, { status: 200 }];

const ROW_NAMES = [
  "/status health",
  "step-1 fresh tap",
  "k1 shape",
  "step-1 replay",
  "url.host port-variant (:8443)",
  "/status :8443 (unpinned surface)",
];

interface Call {
  url: string;
  method: string;
}

interface Row {
  name: string;
  expect: unknown;
  observed: unknown;
  pass: boolean | null;
  detail?: string;
}

interface Run {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  calls: Call[];
  rows: Row[];
  /** The script's last line before its rows, e.g. `3/3 hard assertions met; 3 posture observations above.` */
  met: string;
  labels: Record<"PASS" | "DIFF" | "POSTURE", number>;
}

let dir: string;
let runs: number;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "live-flag-"));
  runs = 0;
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The script once, under the harness. `answers` are what it is answered, in the order it asks. */
function runFlag(args: string[], answers: unknown[], env: Record<string, string> = {}): Run {
  runs++;
  const callsFile = path.join(dir, `calls-${runs}.jsonl`);
  const { FLAG_HARNESS_NO_GUARD: _ignored, ...inherited } = process.env;
  const res = spawnSync(process.execPath, ["--import", PRELOAD, SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...inherited,
      FLAG_HARNESS_ANSWERS: JSON.stringify(answers),
      FLAG_HARNESS_CALLS: callsFile,
      ...env,
    },
  });
  const calls: Call[] = existsSync(callsFile)
    ? readFileSync(callsFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Call)
    : [];
  // The script ends with its rows as JSON.
  const rowsAt = res.stdout.lastIndexOf("\n[\n");
  const rows = rowsAt === -1 ? [] : (JSON.parse(res.stdout.slice(rowsAt + 1)) as Row[]);
  return {
    exitCode: res.signal === null ? res.status : null,
    stdout: res.stdout,
    stderr: res.stderr,
    calls,
    rows,
    met: /(\d+\/\d+ hard assertions met; \d+ posture observations above\.)/.exec(res.stdout)?.[1] ?? "",
    labels: {
      PASS: (res.stdout.match(/\] PASS /g) ?? []).length,
      DIFF: (res.stdout.match(/\] DIFF /g) ?? []).length,
      POSTURE: (res.stdout.match(/\] POSTURE /g) ?? []).length,
    },
  };
}

/** Node once, under the harness's guard alone, running a snippet that tries the network. */
function runSnippet(code: string, env: Record<string, string> = {}): { exitCode: number | null; stderr: string } {
  const res = spawnSync(process.execPath, ["--import", PRELOAD, "-e", code], {
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env, ...env },
  });
  return { exitCode: res.signal === null ? res.status : null, stderr: res.stderr };
}

/** The same, with the snippet read as an ES module, so that its named imports resolve through the guard. */
function runModuleSnippet(code: string): { exitCode: number | null; stderr: string } {
  const res = spawnSync(process.execPath, ["--import", PRELOAD, "--input-type=module", "-e", code], {
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env },
  });
  return { exitCode: res.signal === null ? res.status : null, stderr: res.stderr };
}

const rowsByName = (run: Run): Record<string, Row> => Object.fromEntries(run.rows.map((row) => [row.name, row]));

describe("the posture record, run by hand without --expect (issue #241)", () => {
  it("exits 0 against a default-off deployment: three hard assertions met, three posture observed, none different", () => {
    const run = runFlag([BASE], DEFAULT_OFF);
    expect(run.exitCode, run.stdout + run.stderr).toBe(0);
    expect(run.met).toBe("3/3 hard assertions met; 3 posture observations above.");
    expect(run.rows.map((row) => row.name)).toEqual(ROW_NAMES);
    expect(run.rows.map((row) => row.pass)).toEqual([true, true, null, null, null, true]);
    expect(run.labels).toEqual({ PASS: 3, DIFF: 0, POSTURE: 3 });
    expect(run.stdout).not.toContain("POSTURE DIVERGENCE");
  });

  it("names both postures in the row that tells k1 = c from a fresh k1", () => {
    const run = runFlag([BASE], DEFAULT_OFF);
    expect(rowsByName(run)["k1 shape"]).toMatchObject({
      expect: "default-off: len=16 eqC=true / K1_FRESH: len=32 eqC=false",
      observed: "len=16 eqC=true",
      pass: null,
    });
    expect(rowsByName(run)["step-1 replay"]).toMatchObject({ expect: "default-off: 200 / armed: 409", observed: 200 });
    expect(rowsByName(run)["url.host port-variant (:8443)"]).toMatchObject({
      expect: "default-off: 200 / armed: 400",
      observed: 200,
    });
  });

  it("exits 0 against an armed deployment as well, and its three observations show the posture it found", () => {
    const run = runFlag([BASE], ARMED);
    expect(run.exitCode, run.stdout + run.stderr).toBe(0);
    expect(run.met).toBe("3/3 hard assertions met; 3 posture observations above.");
    expect(rowsByName(run)["k1 shape"]?.observed).toBe("len=32 eqC=false");
    expect(rowsByName(run)["step-1 replay"]?.observed).toBe(409);
    expect(rowsByName(run)["url.host port-variant (:8443)"]?.observed).toBe(400);
  });

  it("exits 1 when a hard assertion fails, and names it", () => {
    const run = runFlag([BASE], [{ status: 500 }, ...DEFAULT_OFF.slice(1)]);
    expect(run.exitCode).toBe(1);
    expect(run.met).toBe("2/3 hard assertions met; 3 posture observations above.");
    expect(run.stderr).toContain("POSTURE DIVERGENCE — 1 assertion(s) failed (observed vs expected):");
    expect(run.stderr).toContain("  /status health: expected 200, observed 500");
  });

  it("exits 1 when the tap itself is refused", () => {
    const run = runFlag([BASE], [{ status: 200 }, { status: 403 }, ...DEFAULT_OFF.slice(2)]);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("  step-1 fresh tap: expected 200, observed 403");
  });

  it("exits 1 when no request gets through", () => {
    const run = runFlag([BASE], [{ fetchFailed: "ECONNREFUSED 127.0.0.1:1" }]);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("fetch failed");
  });

  it("exits 1 when a row it only records answers something that is no posture, and names that row", () => {
    // A 500, a request that cannot connect, a tap that brings no k1 back: none is a posture a flag produces.
    const cases: [string, unknown[]][] = [
      ["step-1 replay", [DEFAULT_OFF[0], DEFAULT_OFF[1], { status: 500 }, DEFAULT_OFF[3], DEFAULT_OFF[4]]],
      [
        "url.host port-variant (:8443)",
        [DEFAULT_OFF[0], DEFAULT_OFF[1], DEFAULT_OFF[2], { status: 500 }, DEFAULT_OFF[4]],
      ],
      [
        "url.host port-variant (:8443)",
        [DEFAULT_OFF[0], DEFAULT_OFF[1], DEFAULT_OFF[2], { fetchFailed: "ECONNREFUSED 127.0.0.1:1" }, DEFAULT_OFF[4]],
      ],
      ["k1 shape", [DEFAULT_OFF[0], { status: 200 }, DEFAULT_OFF[2], DEFAULT_OFF[3], DEFAULT_OFF[4]]],
    ];
    for (const [row, answers] of cases) {
      const run = runFlag([BASE], answers);
      expect(run.exitCode, `${row}: ${JSON.stringify(answers)}`).toBe(1);
      expect(run.met, row).toBe("3/4 hard assertions met; 2 posture observations above.");
      const table = run.stderr.split("\n").filter((line) => line.startsWith("  ") && line.includes("expected"));
      expect(table, row).toHaveLength(1);
      expect(table[0], row).toContain(`  ${row}: expected `);
    }
  });

  it("exits 1 when /status on the other port fails", () => {
    const run = runFlag([BASE], [...DEFAULT_OFF.slice(0, 4), { status: 500 }]);
    expect(run.exitCode).toBe(1);
    expect(run.met).toBe("2/3 hard assertions met; 3 posture observations above.");
    expect(run.stderr).toContain("  /status :8443 (unpinned surface): expected 200, observed 500");
  });

  it("names the deployment it records, and what it expects when it expects something", () => {
    const record = runFlag([BASE], DEFAULT_OFF);
    expect(record.stdout.split("\n")[0]).toMatch(
      /^\[[^\]]+\] flag-posture verification against https:\/\/flags\.example$/
    );
    const strict = runFlag([BASE, "--expect", "default-off"], DEFAULT_OFF);
    expect(strict.stdout.split("\n")[0]).toMatch(
      /^\[[^\]]+\] flag-posture verification against https:\/\/flags\.example \(expect: default-off\)$/
    );
  });
});

describe("the posture check with --expect default-off, which the daily watch runs", () => {
  it("exits 0 against a default-off deployment: six hard assertions met, nothing only observed", () => {
    const run = runFlag([BASE, "--expect", "default-off"], DEFAULT_OFF);
    expect(run.exitCode, run.stdout + run.stderr).toBe(0);
    expect(run.met).toBe("6/6 hard assertions met; 0 posture observations above.");
    expect(run.rows.map((row) => row.pass)).toEqual([true, true, true, true, true, true]);
    expect(run.labels).toEqual({ PASS: 6, DIFF: 0, POSTURE: 0 });
  });

  it("exits 1 when the replay is refused, and prints the one row that differs", () => {
    const run = runFlag([BASE, "--expect", "default-off"], [DEFAULT_OFF[0], DEFAULT_OFF[1], { status: 409 }, ...DEFAULT_OFF.slice(3)]);
    expect(run.exitCode).toBe(1);
    expect(run.met).toBe("5/6 hard assertions met; 0 posture observations above.");
    const table = run.stderr.split("\n").filter((line) => line.startsWith("  ") && line.includes("expected"));
    expect(table).toEqual(["  step-1 replay: expected 200, observed 409"]);
  });

  it("exits 1 against an armed deployment, and prints every row that differs", () => {
    const run = runFlag([BASE, "--expect", "default-off"], ARMED);
    expect(run.exitCode).toBe(1);
    expect(run.met).toBe("3/6 hard assertions met; 0 posture observations above.");
    expect(run.stderr).toContain("POSTURE DIVERGENCE — 3 assertion(s) failed (observed vs expected):");
    const table = run.stderr.split("\n").filter((line) => line.startsWith("  ") && line.includes("expected"));
    expect(table).toHaveLength(3);
    expect(table[0]).toMatch(/^  k1 === c \(default-off\): expected true, observed false — k1=0{32} c=[0-9a-f]{16}$/);
    expect(table.slice(1)).toEqual([
      "  step-1 replay: expected 200, observed 409",
      "  url.host port-variant (:8443): expected 200, observed 400",
    ]);
  });

  it("reads --expect=default-off as --expect default-off, and the flag before the base URL", () => {
    const off = runFlag([BASE, "--expect=default-off"], DEFAULT_OFF);
    expect(off.exitCode, off.stdout + off.stderr).toBe(0);
    expect(off.met).toBe("6/6 hard assertions met; 0 posture observations above.");
    const armed = runFlag([BASE, "--expect=default-off"], ARMED);
    expect(armed.exitCode, armed.stdout + armed.stderr).toBe(1);
    expect(armed.stderr).toContain("POSTURE DIVERGENCE — 3 assertion(s) failed (observed vs expected):");
    const first = runFlag(["--expect", "default-off", BASE], DEFAULT_OFF);
    expect(first.exitCode, first.stdout + first.stderr).toBe(0);
    expect(first.met).toBe("6/6 hard assertions met; 0 posture observations above.");
    expect(first.calls[0]?.url).toBe(`${BASE}/status`);
  });

  it("refuses an --expect that names no posture it can assert, an --expect without a value, and any other argument it does not take", () => {
    // A run that cannot assert must not be a record that looks like one, and the refusal says why.
    const refused: [string[], string][] = [
      [["--expect", "armed"], "--expect names a posture this script cannot assert: armed"],
      [["--expect=default-on"], "--expect names a posture this script cannot assert: default-on"],
      [["--expect", ""], "--expect without a value"],
      [["--expect="], "--expect without a value"],
      [["--expect"], "--expect without a value"],
      [["--expect", "default-off", "--expect=default-off"], "--expect given twice"],
      [["--verbose"], "unknown argument --verbose"],
      [["--verbose", BASE], "unknown argument --verbose"],
      [["-v"], "unknown argument -v"],
      [[BASE], `more than one base URL: ${BASE}`],
    ];
    for (const [extra, reason] of refused) {
      const run = runFlag([BASE, ...extra], DEFAULT_OFF);
      expect(run.exitCode, extra.join(" ")).toBe(2);
      expect(run.stderr, extra.join(" ")).toContain("usage: node scripts/live-flag-verify.mjs <base-url> [--expect default-off]");
      expect(run.stderr.split("\n").at(-2), extra.join(" ")).toBe(`error: ${reason}`);
      expect(run.calls, extra.join(" ")).toEqual([]);
    }
  });
});

describe("what it asks", () => {
  it("asks five requests in order, and taps afresh each time", () => {
    const run = runFlag([BASE], DEFAULT_OFF);
    expect(run.calls).toHaveLength(5);
    expect(run.calls.every((call) => call.method === "GET")).toBe(true);
    const [status, fresh, replay, otherPort, otherStatus] = run.calls.map((call) => call.url);
    expect(status).toBe(`${BASE}/status`);
    expect(replay).toBe(fresh);
    expect(otherStatus).toBe(`${BASE}:8443/status`);
    const tap = (url: string | undefined) =>
      /^(?<base>https:\/\/flags\.example(?::8443)?)\/\?p=(?<p>[0-9a-f]{32})&c=(?<c>[0-9a-f]{16})$/.exec(url ?? "");
    const first = tap(fresh);
    const third = tap(otherPort);
    expect(first?.groups?.base).toBe(BASE);
    expect(third?.groups?.base).toBe(`${BASE}:8443`);
    expect(first?.groups?.p).not.toBe(third?.groups?.p);
    expect(first?.groups?.c).not.toBe(third?.groups?.c);
  });

  it("refuses to run without a base URL, or with an empty or blank one, before asking anything", () => {
    for (const args of [[], [""], ["", "--expect", "default-off"], ["   "]]) {
      const run = runFlag(args, DEFAULT_OFF);
      expect(run.exitCode, JSON.stringify(args)).toBe(2);
      expect(run.stderr, JSON.stringify(args)).toContain(
        "usage: node scripts/live-flag-verify.mjs <base-url> [--expect default-off]"
      );
      expect(run.stderr.split("\n").at(-2), JSON.stringify(args)).toBe("error: no base URL");
      expect(run.calls, JSON.stringify(args)).toEqual([]);
    }
  });
});

describe("the harness", () => {
  it("makes a real network call impossible: the socket, child, thread and name-lookup entry points refuse", () => {
    const snippets = [
      "require('node:net').connect(1, '127.0.0.1')",
      "new (require('node:net').Socket)().connect(1, '127.0.0.1')",
      "require('node:https').get('https://127.0.0.1:1/')",
      "require('node:tls').connect(1, '127.0.0.1')",
      "require('node:child_process').spawnSync('true')",
      "new (require('node:worker_threads').Worker)('void 0', { eval: true })",
      "require('node:dgram').createSocket('udp4')",
      "require('node:dns').lookup('localhost')",
      "new (require('node:dns').Resolver)().resolveSoa('example.com')",
      "require('node:dns').promises.lookup('localhost').then(() => {}, (e) => { console.error(e.message); process.exit(1); })",
      "process.binding('tcp_wrap')",
      "require('node:child_process').fork('node:os')",
      "require('node:net').createServer().listen(0)",
      "require('node:http').createServer().listen(0)",
    ];
    for (const code of snippets) {
      const guarded = runSnippet(code);
      expect(guarded.exitCode, code).toBe(1);
      expect(guarded.stderr, code).toContain(GUARD_MESSAGE);
    }
  });

  it("refuses a named import as well: what the import resolves to is the refusal", () => {
    for (const code of [
      "import { spawnSync } from 'node:child_process'; spawnSync('true');",
      "import { lookup } from 'node:dns'; lookup('localhost');",
      "import { createSocket } from 'node:dgram'; createSocket('udp4');",
    ]) {
      const guarded = runModuleSnippet(code);
      expect(guarded.exitCode, code).toBe(1);
      expect(guarded.stderr, code).toContain(GUARD_MESSAGE);
    }
  });

  it("is the guard that refuses: with it disabled, the same call reaches the socket layer and fails another way", () => {
    const unguarded = runSnippet("require('node:net').connect(1, '127.0.0.1').on('error', (e) => { console.error(e.code); process.exit(1); })", {
      FLAG_HARNESS_NO_GUARD: "1",
    });
    expect(unguarded.exitCode).toBe(1);
    expect(unguarded.stderr).not.toContain(GUARD_MESSAGE);
    expect(unguarded.stderr).toMatch(/ECONNREFUSED|ECONNRESET|ENETUNREACH/);
  });

  it("answers only what it was given: with no answers, a request is a named harness error", () => {
    const run = runFlag([BASE], []);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("live-flag harness: no answer for GET https://flags.example/status; FLAG_HARNESS_ANSWERS holds 0");
  });

  it("answers every request from the last answer it was given, when it was given fewer than it asks", () => {
    const one = runFlag([BASE], [{ status: 500 }]);
    expect(one.calls).toHaveLength(5);
    expect(one.rows.map((row) => row.observed)).toEqual([500, 500, "len=0 eqC=false", 500, 500, 500]);
    // Two answers for five requests: the second answers the last four. A stub that went round its answers would
    // answer the third and the fifth request 200.
    const two = runFlag([BASE], [{ status: 200 }, { status: 409 }]);
    expect(two.rows.map((row) => row.observed)).toEqual([200, 409, "len=0 eqC=false", 409, 409, 409]);
  });
});
