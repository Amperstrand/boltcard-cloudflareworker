import { describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { decryptP, deriveKeysFromHex, verifyCmac } from "@ntag424/crypto";
import { bytesToHex, hexToBytes } from "../../tools/ntag424/index.js";

const REPO_ROOT = path.resolve(".");
const SCRIPT = path.join(REPO_ROOT, "tools", "ntag424", "render-taps.mjs");
const PUBLIC_KEY = "00000000000000000000000000000001";
const DOCUMENTED_UID = "04a39493cc8680";
const DOCUMENTED_K1 = "55da174c9608993dc27bb3f30a4a7314";
const ORIGIN = "https://boltcard.example";
const KEY_NAMES = ["k0", "k1", "k2", "k3", "k4"] as const;
const STAND_IN = "5ec12e7a5ec12e7a5ec12e7a5ec12e7a";
/** How long a script that would wait forever is given before the test ends it. */
const HANG_AFTER_MS = 5_000;

interface Captured {
  stdout: string;
  stderr: string;
}

interface ScriptResult extends Captured {
  code: number;
}

interface SpawnedScript {
  pid: number;
  stdin: { write(data: string): void; end(): void };
  stdout: { on(event: "data", cb: (chunk: unknown) => void): void };
  stderr: { on(event: "data", cb: (chunk: unknown) => void): void };
  kill(signal?: string): void;
  once(event: "close", cb: (code: number) => void): void;
}

interface TapReport {
  schema: string;
  uid: string;
  version: number;
  urlBase: string;
  macWindow: string;
  keys: Record<string, string>;
  taps: Array<{ counter: number; p: string; c: string; url: string }>;
}

interface RunOptions {
  input?: string;
  env?: Record<string, string | undefined>;
  umask?: string;
  fileLimitBlocks?: number;
  /** Ends the script when it is still running after this long: for one that would wait forever. */
  limitMs?: number;
}

interface Bench {
  dir: string;
  keyFile: string;
  out: string;
}

interface Attempt {
  keyFile?: string;
  out?: string;
  extra?: string[];
  env?: Record<string, string | undefined>;
  input?: string;
}

function runScript(args: string[], options: RunOptions = {}): Promise<ScriptResult> {
  return new Promise((resolve) => {
    const limits = options.umask !== undefined || options.fileLimitBlocks !== undefined;
    const command = limits ? "sh" : "node";
    const argv = limits
      ? [
          "-c",
          'umask "$1"; ulimit -f "$2"; shift 2; exec node "$@"',
          "sh",
          options.umask ?? "022",
          options.fileLimitBlocks === undefined ? "unlimited" : String(options.fileLimitBlocks),
          SCRIPT,
          ...args,
        ]
      : [SCRIPT, ...args];
    const proc = spawn(command, argv, {
      cwd: REPO_ROOT,
      env: { ...process.env, ISSUER_KEY: "", ...options.env },
    }) as unknown as SpawnedScript;
    const killer = options.limitMs === undefined ? undefined : setTimeout(() => proc.kill("SIGKILL"), options.limitMs);
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk: unknown) => {
      stdout += String(chunk);
    });
    proc.stderr.on("data", (chunk: unknown) => {
      stderr += String(chunk);
    });
    proc.once("close", (code: number) => {
      if (killer !== undefined) clearTimeout(killer);
      resolve({ code, stdout, stderr });
    });
    if (options.input !== undefined) {
      proc.stdin.write(options.input);
    }
    proc.stdin.end();
  });
}

async function withBench(keyText: string | Buffer, body: (bench: Bench) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "render-taps-"));
  const keyFile = path.join(dir, "issuer-key.txt");
  writeFileSync(keyFile, keyText);
  try {
    await body({ dir, keyFile, out: path.join(dir, "taps.json") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function argsFor(bench: Bench, attempt: Attempt = {}): string[] {
  return [
    "--uid",
    DOCUMENTED_UID,
    "--url-base",
    ORIGIN,
    "--issuer-key-file",
    attempt.keyFile ?? bench.keyFile,
    "--out",
    attempt.out ?? bench.out,
    ...(attempt.extra ?? []),
  ];
}

async function attemptOn(bench: Bench, attempt: Attempt = {}): Promise<ScriptResult> {
  const result = await runScript(argsFor(bench, attempt), { env: attempt.env, input: attempt.input });
  expectNothingSecret(result, [PUBLIC_KEY, STAND_IN], "refusal");
  return result;
}

async function render(bench: Bench, extra: string[] = []): Promise<{ result: ScriptResult; report: TapReport }> {
  const result = await runScript(argsFor(bench, { extra }));
  expect(result.code, "exit status").toBe(0);
  expect(result.stderr, "standard error on success").toBe("");
  return { result, report: JSON.parse(readFileSync(bench.out, "utf8")) as TapReport };
}

function spellings(hex: string): string[] {
  const lower = hex.toLowerCase().replace(/^0x/, "");
  const upper = lower.toUpperCase();
  return [lower, upper, `0x${lower}`, `0X${upper}`];
}

function expectNothingSecret(result: Captured, secrets: string[], name: string): void {
  const printed = result.stdout + result.stderr;
  for (const secret of secrets) {
    for (const spelling of spellings(secret)) {
      expect(printed.includes(spelling), `${name}: standard output or standard error holds a key`).toBe(false);
    }
  }
}

function expectRefusal(result: ScriptResult, name: string, pattern: RegExp): void {
  expect(result.code, `${name}: exit status`).toBe(2);
  expect(result.stdout, `${name}: standard output`).toBe("");
  expect(result.stderr, `${name}: exactly one line on standard error`).toMatch(/^[^\n]+\n$/);
  expect(result.stderr, `${name}: the line`).toMatch(pattern);
}

async function fingerprint(hex: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(hex.toLowerCase()));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

function workerView(report: TapReport, issuerKey = PUBLIC_KEY): Omit<TapReport, "taps"> & { taps: unknown[] } {
  const k1 = hexToBytes(deriveKeysFromHex(report.uid, issuerKey, report.version).k1);
  return {
    ...report,
    taps: report.taps.map((tap) => {
      const decryption = decryptP(tap.p, [k1]);
      if (!decryption.success) throw new Error(`tap ${tap.counter} does not open`);
      return {
        counter: tap.counter,
        uid: bytesToHex(decryption.uidBytes),
        ctr: parseInt(bytesToHex(decryption.ctr), 16),
        c: tap.c,
        url: tap.url.replace(tap.p, "<p>"),
      };
    }),
  };
}

const pythonEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
const PYTHON = process.env.PYTHON || "python3";

function permissionBitsAreEnforced(): boolean {
  const dir = mkdtempSync(path.join(tmpdir(), "render-taps-probe-"));
  try {
    chmodSync(dir, 0o500);
    try {
      writeFileSync(path.join(dir, "probe"), "");
      return false;
    } catch {
      return true;
    } finally {
      chmodSync(dir, 0o700);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function pythonHasModel(): boolean {
  try {
    execFileSync(PYTHON, ["-c", "import sys; sys.path.insert(0, 'tools/vpcsc'); import Crypto.Cipher.AES, sun"], { cwd: REPO_ROOT, env: pythonEnv });
    return true;
  } catch {
    return false;
  }
}

describe("tools/ntag424/render-taps.mjs", () => {
  it("renders consecutive counters that the Worker's own primitives open and verify", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const { report } = await render(bench, ["--from", "7", "--count", "3"]);
      const keys = deriveKeysFromHex(DOCUMENTED_UID, PUBLIC_KEY, 1);
      const uidBytes = hexToBytes(DOCUMENTED_UID);

      expect(Object.keys(report).sort()).toEqual(["keys", "macWindow", "schema", "taps", "uid", "urlBase", "version"]);
      expect(report.schema).toBe("static-taps/1");
      expect(report.uid).toBe(DOCUMENTED_UID);
      expect(report.version).toBe(1);
      expect(report.urlBase).toBe(ORIGIN);
      expect(report.macWindow).toBe("empty");
      expect(Object.keys(report.keys).sort()).toEqual([...KEY_NAMES].sort());
      expect(report.taps.map((tap) => tap.counter)).toEqual([7, 8, 9]);
      expect(readFileSync(bench.out, "utf8")).toBe(`${JSON.stringify(report, null, 2)}\n`);

      for (const tap of report.taps) {
        expect(Object.keys(tap).sort()).toEqual(["c", "counter", "p", "url"]);
        expect(tap.p).toMatch(/^[0-9A-F]{32}$/);
        expect(tap.c).toMatch(/^[0-9A-F]{16}$/);
        expect(tap.url).toBe(`${ORIGIN}/?p=${tap.p}&c=${tap.c}`);
        const decryption = decryptP(tap.p, [hexToBytes(keys.k1)]);
        expect(decryption.success).toBe(true);
        if (!decryption.success) return;
        expect(bytesToHex(decryption.uidBytes)).toBe(DOCUMENTED_UID);
        expect(parseInt(bytesToHex(decryption.ctr), 16)).toBe(tap.counter);
        expect(verifyCmac(uidBytes, decryption.ctr, tap.c, hexToBytes(keys.k2)).cmac_validated).toBe(true);
      }
    });
  });

  it("keeps every key out of what it writes and prints, and prints one summary line", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const { result, report } = await render(bench, ["--count", "2"]);
      const keys = deriveKeysFromHex(DOCUMENTED_UID, PUBLIC_KEY, 1);
      const secrets = [PUBLIC_KEY, ...KEY_NAMES.map((name) => keys[name])];

      expect(keys.k1).toBe(DOCUMENTED_K1);
      for (const name of KEY_NAMES) {
        expect(report.keys[name]).toMatch(/^[0-9a-f]{16}$/);
        expect(report.keys[name]).toBe(await fingerprint(keys[name]));
      }
      expect(result.stderr).toBe("");
      expect(result.stdout).toMatch(/^[^\n]+\n$/);
      expect(JSON.parse(result.stdout)).toEqual({ out: bench.out, uid: DOCUMENTED_UID, version: 1, taps: 2 });
      expect(statSync(bench.out).mode & 0o777).toBe(0o600);
      expectNothingSecret({ stdout: readFileSync(bench.out, "utf8"), stderr: result.stdout + result.stderr }, secrets, "output");
    });
  });

  it("takes the key from a file or from standard input: the Worker reads both renders alike", async () => {
    await withBench(`  ${PUBLIC_KEY.toUpperCase()} \n`, async (bench) => {
      const fromFile = (await render(bench)).report;
      const viaStdin = path.join(bench.dir, "from-stdin.json");
      const result = await runScript(argsFor(bench, { keyFile: "-", out: viaStdin }), { input: `\n${PUBLIC_KEY}\n` });

      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const fromStdin = JSON.parse(readFileSync(viaStdin, "utf8")) as TapReport;
      expect(workerView(fromStdin)).toEqual(workerView(fromFile));
      expect(statSync(viaStdin).mode & 0o777).toBe(0o600);
    });
  });

  it("reads the key from nowhere else: no option takes it and ISSUER_KEY in the environment is not looked at", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const withoutFile = path.join(bench.dir, "without-file.json");
      const environmentOnly = await runScript(
        ["--uid", DOCUMENTED_UID, "--url-base", ORIGIN, "--out", withoutFile],
        { env: { ISSUER_KEY: PUBLIC_KEY } },
      );
      expectRefusal(environmentOnly, "ISSUER_KEY alone", /--issuer-key-file/);
      expect(existsSync(withoutFile)).toBe(false);

      const withFile = path.join(bench.dir, "with-file.json");
      const fileWins = await runScript(argsFor(bench, { out: withFile }), { env: { ISSUER_KEY: STAND_IN } });
      const fromFile = (await render(bench)).report;
      expect(fileWins.code, "the file's key is used").toBe(0);
      expect(fileWins.stderr).toBe("");
      expect(workerView(JSON.parse(readFileSync(withFile, "utf8")) as TapReport)).toEqual(workerView(fromFile));
      expectNothingSecret(fileWins, [STAND_IN], "ISSUER_KEY as a distractor");
    });
  });

  it("refuses a key given as an argument, whatever it is given to, without echoing it", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const prefix = ["--uid", DOCUMENTED_UID, "--url-base", ORIGIN];
      const fileArgs = ["--issuer-key-file", bench.keyFile];
      const outArgs = ["--out", bench.out];
      const cases: Array<{ name: string; args: string[]; line: RegExp }> = [
        { name: "in place of the key file path", args: [...prefix, "--issuer-key-file", STAND_IN, ...outArgs], line: /issuer key/ },
        { name: "in place of the key file path, 0x and upper case", args: [...prefix, "--issuer-key-file", `0X${STAND_IN.toUpperCase()}`, ...outArgs], line: /issuer key/ },
        { name: "as the output path", args: [...prefix, ...fileArgs, "--out", STAND_IN], line: /issuer key/ },
        { name: "as the card identifier", args: ["--uid", STAND_IN, "--url-base", ORIGIN, ...fileArgs, ...outArgs], line: /issuer key/ },
        { name: "as the url base", args: ["--uid", DOCUMENTED_UID, "--url-base", STAND_IN, ...fileArgs, ...outArgs], line: /issuer key/ },
        { name: "as the counter", args: [...prefix, ...fileArgs, ...outArgs, "--from", STAND_IN], line: /issuer key/ },
        { name: "to the removed --issuer-key option", args: [...prefix, ...fileArgs, ...outArgs, "--issuer-key", STAND_IN], line: /issuer key/ },
        { name: "on its own", args: [...prefix, ...fileArgs, ...outArgs, STAND_IN], line: /issuer key/ },
        { name: "inside a longer hex run in the key file path", args: [...prefix, "--issuer-key-file", `/nowhere/${STAND_IN}f`, ...outArgs], line: /issuer key file/ },
        { name: "inside a longer hex run in the output path", args: [...prefix, ...fileArgs, "--out", `/nowhere/${STAND_IN}f/taps.json`], line: /Cannot create/ },
      ];
      const results = await Promise.all(cases.map((testCase) => runScript(testCase.args)));

      for (const [index, testCase] of cases.entries()) {
        const result = results[index];
        if (result === undefined) throw new Error("missing result");
        expectNothingSecret(result, [STAND_IN], testCase.name);
        expectRefusal(result, testCase.name, testCase.line);
      }
      expect(existsSync(bench.out)).toBe(false);
      expect(existsSync(path.join(REPO_ROOT, STAND_IN))).toBe(false);
    });
  });

  it("--help prints the usage, which offers the file as the only way to give the key", async () => {
    const result = await runScript(["--help"]);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toMatch(/^Render the taps /);
    expect(result.stdout).toMatch(/usage: node tools\/ntag424\/render-taps\.mjs --uid <14 hex> --url-base <origin> --issuer-key-file <path> --out <new file>/);
    expect(result.stdout).not.toMatch(/--issuer-key(?!-file)/);
    expect(result.stdout).toMatch(/--help\s+included/);
  });

  it("--help is no way past the refusal of a key given as an argument", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const command = argsFor(bench);
      const cases: Array<{ name: string; args: string[] }> = [
        { name: "--help before the key", args: ["--help", STAND_IN] },
        { name: "the key before --help", args: [STAND_IN, "--help"] },
        { name: "-h before the key", args: ["-h", STAND_IN] },
        { name: "--help before the key, 0x and upper case", args: ["--help", `0X${STAND_IN.toUpperCase()}`] },
        { name: "--help and the key beside a valid command", args: [...command, "--help", STAND_IN] },
        { name: "the key beside a valid command and -h", args: [...command, "-h", STAND_IN] },
      ];
      const results = await Promise.all(cases.map((testCase) => runScript(testCase.args)));

      for (const [index, testCase] of cases.entries()) {
        const result = results[index];
        if (result === undefined) throw new Error("missing result");
        expectNothingSecret(result, [STAND_IN], testCase.name);
        expectRefusal(result, testCase.name, /An argument carries something shaped like an issuer key/);
      }
      expect(existsSync(bench.out)).toBe(false);
    });
  });

  it("names the Node.js release it needs when the card model cannot be loaded", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      // With type stripping switched off, as it is by default on a release of the same line before 22.18.
      const result = await runScript(argsFor(bench), { env: { NODE_OPTIONS: "--no-experimental-strip-types" } });

      expectRefusal(result, "no type stripping", /^Cannot load the card model \(Node\.js 22\.18 or later is required\): /);
      expect(existsSync(bench.out)).toBe(false);
    });
  });

  it("ends a missing key file in one clean error line", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const missing = await attemptOn(bench, { keyFile: path.join(bench.dir, "absent.txt") });
      expectRefusal(missing, "absent file", /issuer key file does not exist/);
      expect(existsSync(bench.out)).toBe(false);

      const dangling = path.join(bench.dir, "dangling.txt");
      symlinkSync(path.join(bench.dir, "gone.txt"), dangling);
      const viaLink = await attemptOn(bench, { keyFile: dangling });
      expectRefusal(viaLink, "symbolic link to nothing", /issuer key file does not exist/);
      expect(existsSync(bench.out)).toBe(false);
    });
  });

  it("a pipe at the key file's path is refused like any other file that is not regular, and never waited on", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const pipe = path.join(bench.dir, "a-pipe");
      execFileSync("mkfifo", [pipe]);
      // Bounded, since a script that waited on a pipe for a writer would never end and never say anything.
      const result = await runScript(argsFor(bench, { keyFile: pipe }), { limitMs: HANG_AFTER_MS });

      expectRefusal(result, "a pipe as the key file", /^The issuer key file is not a regular file\.\n$/);
      expect(existsSync(bench.out)).toBe(false);
      expect(statSync(pipe).isFIFO(), "the pipe is left as it is").toBe(true);

      const device = await attemptOn(bench, { keyFile: "/dev/null" });
      expectRefusal(device, "a device as the key file", /^The issuer key file is not a regular file\.\n$/);
    });
  }, 30_000);

  it("ends a wrong key file in one clean error line, without quoting it", async () => {
    const cases: Array<{ name: string; content: string | Buffer; line: RegExp }> = [
      { name: "empty file", content: "", line: /empty.*32 hex characters/ },
      { name: "whitespace only", content: " \n\t\n", line: /empty.*32 hex characters/ },
      { name: "short key", content: `${PUBLIC_KEY.slice(0, 31)}\n`, line: /32 hex characters/ },
      { name: "long key", content: `${PUBLIC_KEY}0\n`, line: /32 hex characters/ },
      { name: "non-hex key", content: `z${PUBLIC_KEY.slice(1)}\n`, line: /32 hex characters/ },
      { name: "key with a comment", content: `${PUBLIC_KEY} # bench\n`, line: /32 hex characters/ },
      { name: "two keys", content: `${PUBLIC_KEY}\n${STAND_IN}\n`, line: /32 hex characters/ },
      { name: "an environment line", content: `ISSUER_KEY=${PUBLIC_KEY}\n`, line: /32 hex characters/ },
      { name: "a JSON document", content: `{"issuer_key": "${PUBLIC_KEY}"}\n`, line: /32 hex characters/ },
      { name: "a PEM-looking block", content: `-----BEGIN KEY-----\n${PUBLIC_KEY}\n-----END KEY-----\n`, line: /32 hex characters/ },
      { name: "a binary blob", content: Buffer.alloc(48, 0xab), line: /32 hex characters/ },
      { name: "too large to be a key file", content: "ab".repeat(3000), line: /too large/ },
    ];
    const results = await Promise.all(
      cases.map(async (testCase) => {
        const dir = mkdtempSync(path.join(tmpdir(), "render-taps-wrong-"));
        try {
          const keyFile = path.join(dir, "issuer-key.txt");
          const out = path.join(dir, "taps.json");
          writeFileSync(keyFile, testCase.content);
          return { result: await runScript(argsFor({ dir, keyFile, out })), outputCreated: existsSync(out) };
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
    );
    for (const [index, testCase] of cases.entries()) {
      const run = results[index];
      if (run === undefined) throw new Error("missing result");
      expectNothingSecret(run.result, [PUBLIC_KEY, STAND_IN], testCase.name);
      expectRefusal(run.result, testCase.name, testCase.line);
      expect(run.outputCreated, `${testCase.name}: no output file`).toBe(false);
    }

    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const directory = await attemptOn(bench, { keyFile: bench.dir });
      expectRefusal(directory, "a directory", /not a regular file/);
      expect(existsSync(bench.out)).toBe(false);
    });
  });

  it("creates the output file with mode 0600 whatever the umask is", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const written: TapReport[] = [];
      for (const umask of ["022", "077", "700"]) {
        const out = path.join(bench.dir, `taps-umask-${umask}.json`);
        const result = await runScript(argsFor(bench, { out }), { umask });

        expect(result.code, `umask ${umask}: exit status`).toBe(0);
        expect(result.stderr, `umask ${umask}`).toBe("");
        expect(statSync(out).mode & 0o777, `umask ${umask}`).toBe(0o600);
        written.push(JSON.parse(readFileSync(out, "utf8")) as TapReport);
      }
      expect(written.length).toBe(3);
      for (const report of written.slice(1)) {
        expect(workerView(report)).toEqual(workerView(written[0] as TapReport));
      }
    });
  });

  it("never overwrites: what stands at the output path is left exactly as it was", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const keep = path.join(bench.dir, "keep.json");
      writeFileSync(keep, "keep me\n");
      chmodSync(keep, 0o640);
      const before = statSync(keep);

      const existing = await attemptOn(bench, { out: keep });
      expectRefusal(existing, "existing file", /never overwritten/);
      const beforeTheKey = await attemptOn(bench, { out: keep, keyFile: path.join(bench.dir, "absent.txt") });
      expectRefusal(beforeTheKey, "existing file while the key file is absent", /never overwritten/);
      expect(readFileSync(keep, "utf8")).toBe("keep me\n");
      expect(statSync(keep).mode & 0o777).toBe(0o640);
      expect(statSync(keep).ino).toBe(before.ino);
      expect(statSync(keep).mtimeMs).toBe(before.mtimeMs);

      const link = path.join(bench.dir, "link.json");
      symlinkSync(keep, link);
      const viaLink = await attemptOn(bench, { out: link });
      expectRefusal(viaLink, "symbolic link to a file", /never overwritten/);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(keep, "utf8")).toBe("keep me\n");

      const neverMade = path.join(bench.dir, "never-made.json");
      const dangling = path.join(bench.dir, "dangling.json");
      symlinkSync(neverMade, dangling);
      const viaDangling = await attemptOn(bench, { out: dangling });
      expectRefusal(viaDangling, "symbolic link to nothing", /never overwritten/);
      expect(existsSync(neverMade)).toBe(false);

      const directory = await attemptOn(bench, { out: bench.dir });
      expectRefusal(directory, "a directory", /never overwritten/);
      expect(statSync(bench.dir).isDirectory()).toBe(true);

      const nowhere = await attemptOn(bench, { out: path.join(bench.dir, "nowhere", "taps.json") });
      expectRefusal(nowhere, "a directory that does not exist", /directory does not exist/);
      expect(existsSync(path.join(bench.dir, "nowhere"))).toBe(false);
    });
  });

  it.skipIf(!permissionBitsAreEnforced())("ends a directory it cannot write to in one clean line", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const locked = path.join(bench.dir, "locked");
      mkdirSync(locked);
      chmodSync(locked, 0o500);
      let result: ScriptResult;
      try {
        result = await attemptOn(bench, { out: path.join(locked, "taps.json") });
      } finally {
        chmodSync(locked, 0o700);
      }
      expectRefusal(result, "a directory that cannot be written", /directory cannot be written/);
      expect(readdirSync(locked)).toEqual([]);
    });
  });

  it("removes the partial file and ends in one clean line when the write fails", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const big = path.join(bench.dir, "big.json");
      const result = await runScript(argsFor(bench, { out: big, extra: ["--count", "40"] }), { fileLimitBlocks: 1 });

      expectNothingSecret(result, [PUBLIC_KEY], "failed write");
      expectRefusal(result, "a write that fails midway", /partial file was removed/);
      expect(existsSync(big)).toBe(false);
      expect(readdirSync(bench.dir).sort()).toEqual(["issuer-key.txt"]);
    });
  });

  it("refuses to write inside a git working tree", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const checkout = path.join(bench.dir, "checkout");
      const deep = path.join(checkout, "a", "b");
      mkdirSync(deep, { recursive: true });

      const plain = await runScript(argsFor(bench, { out: path.join(deep, "plain.json") }));
      expect(plain.code, "no .git anywhere above").toBe(0);
      expect(plain.stderr).toBe("");
      expect(existsSync(path.join(deep, "plain.json"))).toBe(true);

      mkdirSync(path.join(checkout, ".git"));
      const underDirectory = await attemptOn(bench, { out: path.join(deep, "under-directory.json") });
      expectRefusal(underDirectory, "a .git directory above", /git/);
      expect(existsSync(path.join(deep, "under-directory.json"))).toBe(false);

      rmSync(path.join(checkout, ".git"), { recursive: true });
      writeFileSync(path.join(checkout, ".git"), "gitdir: /elsewhere/at/all\n");
      const underFile = await attemptOn(bench, { out: path.join(deep, "under-file.json") });
      expectRefusal(underFile, "a .git file above", /git/);
      expect(existsSync(path.join(deep, "under-file.json"))).toBe(false);
    });
  });

  it("writes the taps only to the file: --out is required and standard output never carries a tap", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const withoutOut = await runScript(["--uid", DOCUMENTED_UID, "--url-base", ORIGIN, "--issuer-key-file", bench.keyFile]);
      expectRefusal(withoutOut, "no --out", /--out/);

      const dash = await attemptOn(bench, { out: "-" });
      expectRefusal(dash, "--out -", /--out/);
      expect(existsSync(path.join(REPO_ROOT, "-"))).toBe(false);

      const devNull = await attemptOn(bench, { out: "/dev/null" });
      expectRefusal(devNull, "--out /dev/null", /never overwritten/);
    });
  });

  it("refuses what it cannot render, with exit code 2 and nothing on standard output", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const prefix = ["--uid", DOCUMENTED_UID, "--url-base", ORIGIN];
      const keyArgs = ["--issuer-key-file", bench.keyFile];
      const cases: Array<{ name: string; args: string[]; line: RegExp }> = [
        { name: "unknown option", args: [...prefix, ...keyArgs, "--bogus", "1", "--out", bench.out], line: /--help/ },
        { name: "option without value", args: [...prefix, ...keyArgs, "--out", bench.out, "--count"], line: /--help/ },
        { name: "key file option without value", args: [...prefix, "--issuer-key-file"], line: /--help/ },
        { name: "output option without value", args: [...prefix, ...keyArgs, "--out"], line: /--help/ },
        { name: "no arguments", args: [], line: /--help/ },
        { name: "no uid", args: ["--url-base", ORIGIN, ...keyArgs, "--out", bench.out], line: /--uid/ },
        { name: "short uid", args: ["--uid", DOCUMENTED_UID.slice(0, 13), "--url-base", ORIGIN, ...keyArgs, "--out", bench.out], line: /--uid/ },
        { name: "uid value missing", args: ["--uid", "--url-base", ORIGIN, ...keyArgs, "--out", bench.out], line: /missing its value/ },
        { name: "url base value missing", args: ["--uid", DOCUMENTED_UID, "--url-base", ...keyArgs, "--out", bench.out], line: /missing its value/ },
        { name: "not a url", args: ["--uid", DOCUMENTED_UID, "--url-base", "boltcard.example", ...keyArgs, "--out", bench.out], line: /--url-base/ },
        { name: "non-http url base", args: ["--uid", DOCUMENTED_UID, "--url-base", "ftp://boltcard.example", ...keyArgs, "--out", bench.out], line: /--url-base/ },
        { name: "url base with a path", args: ["--uid", DOCUMENTED_UID, "--url-base", `${ORIGIN}/login`, ...keyArgs, "--out", bench.out], line: /--url-base/ },
        { name: "url base with a trailing slash", args: ["--uid", DOCUMENTED_UID, "--url-base", `${ORIGIN}/`, ...keyArgs, "--out", bench.out], line: /--url-base/ },
        { name: "counter zero", args: [...prefix, ...keyArgs, "--out", bench.out, "--from", "0"], line: /--from/ },
        { name: "negative counter", args: [...prefix, ...keyArgs, "--out", bench.out, "--from", "-1"], line: /--from/ },
        { name: "fractional counter", args: [...prefix, ...keyArgs, "--out", bench.out, "--from", "1.5"], line: /--from/ },
        { name: "counter past 24 bits", args: [...prefix, ...keyArgs, "--out", bench.out, "--from", "16777216"], line: /--from/ },
        { name: "no taps", args: [...prefix, ...keyArgs, "--out", bench.out, "--count", "0"], line: /--count/ },
        { name: "too many taps", args: [...prefix, ...keyArgs, "--out", bench.out, "--count", "1001"], line: /--count/ },
        { name: "version zero", args: [...prefix, ...keyArgs, "--out", bench.out, "--version", "0"], line: /--version/ },
        { name: "last counter beyond 24 bits", args: [...prefix, ...keyArgs, "--out", bench.out, "--from", "16777215", "--count", "2"], line: /24-bit/ },
        { name: "no key file option", args: [...prefix, "--out", bench.out], line: /--issuer-key-file/ },
      ];
      const results = await Promise.all(cases.map((testCase) => runScript(testCase.args)));

      for (const [index, testCase] of cases.entries()) {
        const result = results[index];
        if (result === undefined) throw new Error("missing result");
        expectNothingSecret(result, [PUBLIC_KEY], testCase.name);
        expectRefusal(result, testCase.name, testCase.line);
      }
      expect(existsSync(bench.out)).toBe(false);

      const last = await render(bench, ["--from", "16777214", "--count", "2"]);
      expect(last.report.taps.map((tap) => tap.counter)).toEqual([16777214, 16777215]);
    });
  });

  it("writes every tap of a full range", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const { report } = await render(bench, ["--from", "1", "--count", "1000"]);
      expect(report.taps.length).toBe(1000);
      expect(report.taps[0]?.counter).toBe(1);
      expect(report.taps[999]?.counter).toBe(1000);
      expect(statSync(bench.out).mode & 0o777).toBe(0o600);
    });
  });

  it.skipIf(!pythonHasModel())("agrees with the independent Python model in tools/vpcsc/sun.py", async () => {
    await withBench(`${PUBLIC_KEY}\n`, async (bench) => {
      const { report } = await render(bench, ["--from", "1", "--count", "4"]);
      // The four taps asked for, by counter. The comparison with the model is empty, and so proves
      // nothing, on a report that holds no tap.
      expect(report.taps.map((tap) => tap.counter)).toEqual([1, 2, 3, 4]);
      const keys = deriveKeysFromHex(DOCUMENTED_UID, PUBLIC_KEY, 1);
      const program = [
        "import json, sys",
        "sys.path.insert(0, 'tools/vpcsc')",
        "import sun",
        "d = json.load(sys.stdin)",
        "derived = sun.derive_keys(d['uid'], d['issuer'])",
        "uid = bytes.fromhex(d['uid'])",
        "k1, k2 = bytes.fromhex(derived['k1']), bytes.fromhex(derived['k2'])",
        "out = {'keys': {k: derived[k] for k in ('k0', 'k1', 'k2', 'k3', 'k4')}, 'taps': []}",
        "for t in d['taps']:",
        "    u, c = sun.decrypt_p(k1, t['p'])",
        "    out['taps'].append({'uid_ok': u == uid, 'counter': c, 'c_same': sun.make_c(k2, uid, t['counter']) == t['c']})",
        "print(json.dumps(out))",
      ].join("\n");
      const out = JSON.parse(
        execFileSync(PYTHON, ["-c", program], {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: pythonEnv,
          input: JSON.stringify({ uid: DOCUMENTED_UID, issuer: PUBLIC_KEY, taps: report.taps }),
        }),
      ) as { keys: Record<string, string>; taps: Array<{ uid_ok: boolean; counter: number; c_same: boolean }> };

      for (const name of KEY_NAMES) {
        expect(out.keys[name]).toBe(keys[name]);
      }
      expect(out.taps).toEqual(report.taps.map((tap) => ({ uid_ok: true, counter: tap.counter, c_same: true })));
    });
  });
});
