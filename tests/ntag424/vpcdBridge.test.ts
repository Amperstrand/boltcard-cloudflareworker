import { describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deriveKeysFromHex } from "@ntag424/crypto";
import { handleRequest } from "../../index.js";
import { buildCardTestEnv } from "../testHelpers.js";
import {
  ACCESS_FREE,
  ACCESS_NEVER,
  DF_NAME_APP,
  FID_CC,
  FID_NDEF,
  SW_ISO_OK,
  authenticateEv2First,
  buildBoltcardUrlTemplate,
  buildChangeFileSettingsPayload,
  buildIsoReadBinary,
  buildIsoSelectByAid,
  buildIsoSelectFile,
  bytesToHex,
  changeFileSettings,
  changeKey,
  computeBoltcardSdmOffsets,
  extractNdefUriFromFile,
  hexToBytes,
  splitResponse,
  writeData,
} from "../../tools/ntag424/index.js";

const REPO_ROOT = path.resolve(".");
const BRIDGE_PATH = path.join(REPO_ROOT, "tools", "ntag424", "vpcd-bridge.mjs");

const SYNTHETIC_UID = "04b10000000001";
/** The public development key of the repository: the card test keys are public on purpose. */
const PUBLIC_KEY = "00000000000000000000000000000001";
/** Synthetic: a repeated pattern, the key of nothing. It stands for an issuer key that is not public. */
const STAND_IN = "5ec12e7a5ec12e7a5ec12e7a5ec12e7a";
const WORKER_ORIGIN = "https://boltcard.example";
const KEY_NAMES = ["k0", "k1", "k2", "k3", "k4"] as const;
const ZEROS = new Uint8Array(16);
/** Every test here starts Node processes that compile the card model; on a loaded host that takes a while. */
const SPAWNED_BRIDGE_TIMEOUT = { timeout: 60_000 };
/** How long to wait for a bridge to end on its own before concluding that it keeps running. */
const KEEPS_RUNNING_AFTER_MS = 10_000;
/** The five card keys the Worker derives from the synthetic stand-in. */
const STAND_IN_KEYS = KEY_NAMES.map((name) => deriveKeysFromHex(SYNTHETIC_UID, STAND_IN, 1)[name]);
const STAND_IN_SECRETS = [STAND_IN, ...STAND_IN_KEYS];

interface BridgeRpcResponse {
  ok: boolean;
  hex?: string;
  error?: string;
  state?: unknown;
}

interface SpawnedBridge {
  pid: number;
  stdin: { write(data: string): void; end(): void };
  stdout: {
    on(event: "data", cb: (chunk: Uint8Array | string) => void): void;
    on(event: "end", cb: () => void): void;
    destroy(): void;
  };
  stderr: { on(event: "data", cb: (chunk: Uint8Array | string) => void): void };
  exitCode: number | null;
  kill(signal?: string): void;
  once(event: "exit", cb: () => void): void;
  once(event: "close", cb: (code: number | null) => void): void;
}

interface Captured {
  stdout: string;
  stderr: string;
}

interface ScriptResult extends Captured {
  code: number;
}

interface RunOptions {
  input?: string;
  env?: Record<string, string | undefined>;
  umask?: string;
  /** Ends the bridge when it is still running after this long: for one that would wait forever. */
  limitMs?: number;
}

function spawnBridge(args: string[], env: Record<string, string | undefined>, umask?: string): SpawnedBridge {
  // Through a shell only to set the umask of the process, as on a host with another default.
  const command =
    umask === undefined ? ["node", BRIDGE_PATH, ...args] : ["sh", "-c", 'umask "$1"; shift; exec node "$@"', "sh", umask, BRIDGE_PATH, ...args];
  const [program, ...rest] = command;
  if (program === undefined) throw new Error("no program to start");
  return spawn(program, rest, {
    cwd: REPO_ROOT,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ISSUER_KEY: "", VPCSC_ISSUER_KEY: "", ...env },
  }) as unknown as SpawnedBridge;
}

function capture(proc: SpawnedBridge): Captured & { closed: Promise<number> } {
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (chunk: Uint8Array | string) => {
    stdout += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
  });
  proc.stderr.on("data", (chunk: Uint8Array | string) => {
    stderr += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
  });
  return {
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    closed: new Promise((resolve) => {
      proc.once("close", (code) => resolve(code ?? -1));
    }),
  };
}

/** Starts the bridge with the given arguments, feeds it `input`, closes its input and waits for the end. */
function runBridge(args: string[], options: RunOptions = {}): Promise<ScriptResult> {
  return new Promise((resolve) => {
    const proc = spawnBridge(args, options.env ?? {}, options.umask);
    const seen = capture(proc);
    const killer = options.limitMs === undefined ? undefined : setTimeout(() => proc.kill("SIGKILL"), options.limitMs);
    void seen.closed.then((code) => {
      if (killer !== undefined) clearTimeout(killer);
      resolve({ code, stdout: seen.stdout, stderr: seen.stderr });
    });
    if (options.input !== undefined) proc.stdin.write(options.input);
    proc.stdin.end();
  });
}

/**
 * Starts the bridge and waits for it to end. One that refused is gone, with what it wrote. One
 * that is still up after `KEEPS_RUNNING_AFTER_MS` shows what every process on the host can read
 * from its command line, and is ended then.
 */
async function whileRunning(args: string[]): Promise<{ running: boolean; commandLine: string | null; result: ScriptResult | null }> {
  return new Promise((resolve) => {
    const proc = spawnBridge(args, {});
    const seen = capture(proc);
    let settled = false;
    const done = (value: { running: boolean; commandLine: string | null; result: ScriptResult | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      let commandLine: string | null = null;
      try {
        commandLine = execFileSync("ps", ["-o", "args=", "-p", String(proc.pid)], { encoding: "utf8" }).trim();
      } catch {
        commandLine = null;
      }
      proc.stdin.end();
      done({ running: true, commandLine, result: null });
    }, KEEPS_RUNNING_AFTER_MS);
    void seen.closed.then((code) =>
      done({ running: false, commandLine: null, result: { code, stdout: seen.stdout, stderr: seen.stderr } }),
    );
  });
}

class BridgeClient {
  private proc: SpawnedBridge;
  private seen: Captured & { closed: Promise<number> };
  private buffer = "";
  private lineQueue: string[] = [];
  private waiters: Array<{ resolve: (line: string) => void; reject: (err: Error) => void }> = [];
  private closed = false;

  constructor(args: string[]) {
    this.proc = spawnBridge(args, {});
    this.seen = capture(this.proc);
    this.proc.stdout.on("data", (chunk: Uint8Array | string) => {
      this.buffer += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
      let idx = this.buffer.indexOf("\n");
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, "");
        this.buffer = this.buffer.slice(idx + 1);
        const waiter = this.waiters.shift();
        if (waiter) {
          waiter.resolve(line);
        } else {
          this.lineQueue.push(line);
        }
        idx = this.buffer.indexOf("\n");
      }
    });
    this.proc.stdout.on("end", () => {
      this.closed = true;
      while (this.waiters.length > 0) {
        this.waiters.shift()!.reject(new Error("Bridge stdout closed"));
      }
    });
  }

  private nextLine(): Promise<string> {
    const queued = this.lineQueue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.reject(new Error("Bridge already closed"));
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  send(line: string): void {
    this.proc.stdin.write(`${line}\n`);
  }

  async rpc(req: Record<string, unknown>): Promise<BridgeRpcResponse> {
    this.send(JSON.stringify(req));
    return this.readAnswer();
  }

  /** The next answer on standard output, whichever request it answers. */
  async readAnswer(): Promise<BridgeRpcResponse> {
    const line = await this.nextLine();
    return JSON.parse(line) as BridgeRpcResponse;
  }

  async apdu(cmd: Uint8Array): Promise<Uint8Array> {
    const res = await this.rpc({ op: "apdu", hex: bytesToHex(cmd).toUpperCase() });
    if (!res.ok || !res.hex) {
      throw new Error(`Bridge APDU failed: ${res.error ?? "missing hex"}`);
    }
    return hexToBytes(res.hex);
  }

  /** Everything the bridge wrote so far, on both of its outputs. */
  written(): string {
    return this.seen.stdout + this.seen.stderr;
  }

  errors(): string {
    return this.seen.stderr;
  }

  async close(): Promise<number> {
    this.proc.stdin.end();
    await new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        this.proc.kill("SIGKILL");
        resolve();
      }, KEEPS_RUNNING_AFTER_MS);
      this.proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return this.proc.exitCode ?? -1;
  }
}

async function readNdefUrlOverBridge(bridge: BridgeClient): Promise<string> {
  expect(splitResponse(await bridge.apdu(buildIsoSelectByAid(DF_NAME_APP, 0x0c))).sw).toBe(SW_ISO_OK);
  expect(splitResponse(await bridge.apdu(buildIsoSelectFile(FID_CC))).sw).toBe(SW_ISO_OK);
  const ccLenResp = splitResponse(await bridge.apdu(buildIsoReadBinary(0, 2)));
  expect(ccLenResp.sw).toBe(SW_ISO_OK);
  const ccLen = ((ccLenResp.data[0] ?? 0) << 8) | (ccLenResp.data[1] ?? 0);
  const ccBodyResp = splitResponse(await bridge.apdu(buildIsoReadBinary(2, ccLen - 2)));
  expect(ccBodyResp.sw).toBe(SW_ISO_OK);
  const cc = new Uint8Array(ccLen);
  cc.set(ccLenResp.data, 0);
  cc.set(ccBodyResp.data, 2);
  expect(cc[7]).toBe(0x04);
  expect(((cc[9] ?? 0) << 8) | (cc[10] ?? 0)).toBe(FID_NDEF);

  expect(splitResponse(await bridge.apdu(buildIsoSelectFile(FID_NDEF))).sw).toBe(SW_ISO_OK);
  const nlenResp = splitResponse(await bridge.apdu(buildIsoReadBinary(0, 2)));
  expect(nlenResp.sw).toBe(SW_ISO_OK);
  const nlen = ((nlenResp.data[0] ?? 0) << 8) | (nlenResp.data[1] ?? 0);
  const msgResp = splitResponse(await bridge.apdu(buildIsoReadBinary(2, nlen)));
  expect(msgResp.sw).toBe(SW_ISO_OK);

  const ndefFile = new Uint8Array(2 + nlen);
  ndefFile.set(nlenResp.data, 0);
  ndefFile.set(msgResp.data, 2);
  const url = extractNdefUriFromFile(ndefFile);
  if (!url) throw new Error("Failed to decode NDEF URI");
  return url;
}

interface Bench {
  dir: string;
  keyFile: string;
  stateFile: string;
}

/** A private directory with a key file of mode 0600, holding `keyText` (the synthetic stand-in by default). */
async function withBench(body: (bench: Bench) => Promise<void>, keyText = `${STAND_IN}\n`): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "vpcd-bridge-"));
  const keyFile = path.join(dir, "issuer-key.txt");
  writeFileSync(keyFile, keyText, { mode: 0o600 });
  try {
    await body({ dir, keyFile, stateFile: path.join(dir, "card.json") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A card that is personalised from the key file `keyFile`: what the bench passes, and no state file. */
function argsFor(keyFile: string, extra: string[] = []): string[] {
  return ["--uid", SYNTHETIC_UID, "--url-base", WORKER_ORIGIN, "--issuer-key-file", keyFile, ...extra];
}

function spellings(hex: string): string[] {
  const lower = hex.toLowerCase().replace(/^0x/, "");
  const upper = lower.toUpperCase();
  return [lower, upper, `0x${lower}`, `0X${upper}`];
}

/** How many of `secrets` a text holds, in any of the spellings the tools accept. */
function countSecrets(text: string, secrets: string[]): number {
  let count = 0;
  for (const secret of secrets) {
    for (const spelling of spellings(secret)) {
      if (text.includes(spelling)) count += 1;
    }
  }
  return count;
}

function expectNothingSecret(result: Captured, secrets: string[], name: string): void {
  expect(countSecrets(result.stdout + result.stderr, secrets), `${name}: standard output or standard error holds a key`).toBe(0);
}

/** Whether `text` holds a run of `length` consecutive characters of `value`, in either case. */
function holdsARun(text: string, value: string, length = 6): boolean {
  const folded = text.toLowerCase();
  for (let start = 0; start + length <= value.length; start++) {
    if (folded.includes(value.slice(start, start + length).toLowerCase())) return true;
  }
  return false;
}

function expectRefusal(result: ScriptResult, name: string, pattern: RegExp): void {
  expect(result.code, `${name}: exit status`).toBe(2);
  expect(result.stdout, `${name}: standard output`).toBe("");
  expect(result.stderr, `${name}: exactly one line on standard error, and so no stack trace`).toMatch(/^[^\n]+\n$/);
  expect(result.stderr, `${name}: the line`).toMatch(pattern);
}

function fingerprint(hex: string): string {
  return createHash("sha256").update(hex.toLowerCase()).digest("hex").slice(0, 16);
}

function modeOf(file: string): number {
  return statSync(file).mode & 0o777;
}

describe("vpcd-bridge.mjs JSON-lines transport", SPAWNED_BRIDGE_TIMEOUT, () => {
  it("serves pre-personalised boltcard taps accepted by the Worker and rotates counters", async () => {
    // The key file holds the synthetic stand-in, padded and in upper case: the file's key is the card's.
    await withBench(async (bench) => {
      const bridge = new BridgeClient(argsFor(bench.keyFile));
      try {
        const uidRes = await bridge.rpc({ op: "uid" });
        expect(uidRes.ok).toBe(true);
        expect(uidRes.hex).toBe(SYNTHETIC_UID.toUpperCase());

        const initState = await bridge.rpc({ op: "state" });
        expect(initState.ok).toBe(true);
        const initSdm = (initState.state as { files: Array<{ sdm: { macInputOffset: number; macOffset: number } }> })
          .files[1]?.sdm;
        expect(initSdm?.macInputOffset).toBe(initSdm?.macOffset);

        const badOp = await bridge.rpc({ op: "does_not_exist" });
        expect(badOp.ok).toBe(false);

        const env = buildCardTestEnv({
          uid: SYNTHETIC_UID,
          issuerKey: STAND_IN,
          balance: 25000,
        });

        const url1 = await readNdefUrlOverBridge(bridge);
        const res1 = await handleRequest(new Request(url1), env);
        expect(res1.status).toBe(200);
        const body1 = (await res1.json()) as { tag?: string; k1?: string };
        expect(body1.tag).toBe("withdrawRequest");
        expect(body1.k1).toBe(new URL(url1).searchParams.get("c"));

        expect((await bridge.rpc({ op: "reset" })).ok).toBe(true);

        const url2 = await readNdefUrlOverBridge(bridge);
        expect(url2).not.toBe(url1);
        const res2 = await handleRequest(new Request(url2), env);
        expect(res2.status).toBe(200);
        const body2 = (await res2.json()) as { tag?: string; k1?: string };
        expect(body2.tag).toBe("withdrawRequest");
        expect(body2.k1).toBe(new URL(url2).searchParams.get("c"));

        expectNothingSecret({ stdout: bridge.written(), stderr: "" }, STAND_IN_SECRETS, "a session");
      } finally {
        expect(await bridge.close()).toBe(0);
      }
    }, `  ${STAND_IN.toUpperCase()} \n`);
  });

  it("persists state-file across restarts: personalise fresh card, restart, tap, and verify key enforcement", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ntag424-bridge-"));
    const stateFile = path.join(dir, "card.json");
    const derived = deriveKeysFromHex(SYNTHETIC_UID, PUBLIC_KEY, 1);

    try {
      const bridge1 = new BridgeClient(["--uid", SYNTHETIC_UID.toUpperCase(), "--fresh", "--state-file", stateFile]);
      try {
        const state1 = await bridge1.rpc({ op: "state" });
        expect(state1.ok).toBe(true);
      } finally {
        expect(await bridge1.close()).toBe(0);
      }
      expect(modeOf(stateFile)).toBe(0o600);

      const { Ntag424Card } = await import("../../tools/ntag424/index.js");
      const card = Ntag424Card.fromJSON(readFileSync(stateFile, "utf8"));
      expect(splitResponse(card.transceive(buildIsoSelectByAid(DF_NAME_APP, 0x0c))).sw).toBe(SW_ISO_OK);
      const { session } = authenticateEv2First(card, 0, ZEROS);
      const urlTemplate = buildBoltcardUrlTemplate(WORKER_ORIGIN);
      const offsets = computeBoltcardSdmOffsets(urlTemplate);
      writeData(card, 2, 0, offsets.ndefBytes, "plain", session);
      changeFileSettings(
        card,
        session,
        2,
        buildChangeFileSettingsPayload({
          commMode: "plain",
          accessRights: { read: ACCESS_FREE, write: 0, readWrite: 0, change: 0 },
          sdm: {
            enabled: true,
            uidMirror: true,
            ctrMirror: true,
            ctrLimitEnabled: false,
            encFileData: false,
            asciiMode: true,
            accessRights: { metaRead: 1, fileRead: 2, ctrRet: ACCESS_NEVER },
            uidOffset: null,
            ctrOffset: null,
            piccDataOffset: offsets.piccDataOffset,
            macInputOffset: offsets.macOffset,
            encOffset: null,
            encLength: null,
            macOffset: offsets.macOffset,
            ctrLimit: null,
          },
        }),
      );
      const newKeys = [
        hexToBytes(derived.k0),
        hexToBytes(derived.k1),
        hexToBytes(derived.k2),
        hexToBytes(derived.k3),
        hexToBytes(derived.k4),
      ] as const;
      for (let i = 4; i >= 1; i -= 1) {
        changeKey(card, session, i, newKeys[i]!, 1, ZEROS);
      }
      changeKey(card, session, 0, newKeys[0], 1);
      writeFileSync(stateFile, JSON.stringify(card.toJSON(), null, 2) + "\n");

      const bridge2 = new BridgeClient(["--state-file", stateFile]);
      let tap1Url: string;
      try {
        const env = buildCardTestEnv({
          uid: SYNTHETIC_UID,
          issuerKey: PUBLIC_KEY,
          balance: 10000,
        });
        tap1Url = await readNdefUrlOverBridge(bridge2);
        const r1 = await handleRequest(new Request(tap1Url), env);
        expect(r1.status).toBe(200);
      } finally {
        await bridge2.close();
      }

      const bridge3 = new BridgeClient(["--state-file", stateFile]);
      try {
        const env = buildCardTestEnv({
          uid: SYNTHETIC_UID,
          issuerKey: PUBLIC_KEY,
          balance: 10000,
        });
        const tap2Url = await readNdefUrlOverBridge(bridge3);
        expect(tap2Url).not.toBe(tap1Url);
        const r2 = await handleRequest(new Request(tap2Url), env);
        expect(r2.status).toBe(200);
        const stateAfter = await bridge3.rpc({ op: "state" });
        const parsed = stateAfter.state as { files: Array<{ sdmReadCtr: number }> };
        expect(parsed.files[1]?.sdmReadCtr).toBe(2);
      } finally {
        await bridge3.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("tools/ntag424/vpcd-bridge.mjs: the issuer key comes only from a file", SPAWNED_BRIDGE_TIMEOUT, () => {
  it("--help prints the usage, which offers the file as the only way to give the key", async () => {
    const result = await runBridge(["--help"]);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toMatch(/^Serve the NTAG 424 DNA card model over JSON lines/);
    expect(result.stdout).toMatch(/usage: node tools\/ntag424\/vpcd-bridge\.mjs/);
    expect(result.stdout).toMatch(/--issuer-key-file <path>/);
    expect(result.stdout).not.toMatch(/--issuer-key(?!-file)/);
    expect(result.stdout).toMatch(/read only from the file named by --issuer-key-file/);
    expect(result.stdout).toMatch(/--help\s+included/);
  });

  it("--help is no way past the refusal of a key given as an argument", async () => {
    await withBench(async (bench) => {
      const command = argsFor(bench.keyFile);
      const cases: Array<{ name: string; args: string[] }> = [
        { name: "--help before the key", args: ["--help", STAND_IN] },
        { name: "the key before --help", args: [STAND_IN, "--help"] },
        { name: "-h before the key", args: ["-h", STAND_IN] },
        { name: "--help before the key, 0x and upper case", args: ["--help", `0X${STAND_IN.toUpperCase()}`] },
        { name: "--help and the key beside a valid command", args: [...command, "--help", STAND_IN] },
        { name: "the key beside a valid command and -h", args: [...command, "-h", STAND_IN] },
      ];
      const results = await Promise.all(cases.map((testCase) => runBridge(testCase.args)));

      for (const [index, testCase] of cases.entries()) {
        const result = results[index];
        if (result === undefined) throw new Error("missing result");
        expectNothingSecret(result, [STAND_IN], testCase.name);
        expectRefusal(result, testCase.name, /An argument carries something shaped like an issuer key/);
      }
      expect(existsSync(bench.stateFile)).toBe(false);
    });
  });

  it("names the Node.js release it needs when the card model cannot be loaded", async () => {
    await withBench(async (bench) => {
      // With type stripping switched off, as it is by default on a release of the same line before 22.18.
      const result = await runBridge(argsFor(bench.keyFile, ["--state-file", bench.stateFile]), {
        env: { NODE_OPTIONS: "--no-experimental-strip-types" },
        input: '{"op":"uid"}\n',
      });

      expectRefusal(result, "no type stripping", /^Cannot load the card model \(Node\.js 22\.18 or later is required\): /);
      expect(existsSync(bench.stateFile)).toBe(false);
    });
  });

  it("a key given as an argument is never on the command line of a bridge that keeps running", async () => {
    const alive = await whileRunning(["--uid", SYNTHETIC_UID, "--issuer-key", STAND_IN]);
    expect(
      countSecrets(alive.commandLine ?? "", [STAND_IN]),
      "the argument is on the command line of the running bridge, where every process on the host can read it",
    ).toBe(0);
    expect(alive.running, "the bridge that was given a key as an argument stays up").toBe(false);
    expectNothingSecret(alive.result ?? { stdout: "", stderr: "" }, [STAND_IN], "a key as an argument");
    expectRefusal(alive.result ?? { code: -1, stdout: "", stderr: "" }, "a key as an argument", /issuer key/);
  });

  it("refuses a key given as an argument, whatever it is given to, without echoing it", async () => {
    await withBench(async (bench) => {
      const prefix = ["--uid", SYNTHETIC_UID, "--url-base", WORKER_ORIGIN];
      const fileArgs = ["--issuer-key-file", bench.keyFile];
      const outArgs = ["--state-file", bench.stateFile];
      // Whatever spelling and whatever it is given to, the refusal is the one that names the argument.
      const carries = /An argument carries something shaped like an issuer key/;
      const cases: Array<{ name: string; args: string[]; line: RegExp }> = [
        { name: "to the removed --issuer-key option", args: [...prefix, ...outArgs, "--issuer-key", STAND_IN], line: carries },
        {
          name: "to the removed --issuer-key option beside a valid key file",
          args: [...prefix, ...fileArgs, ...outArgs, "--issuer-key", STAND_IN],
          line: carries,
        },
        { name: "in place of the key file path", args: [...prefix, "--issuer-key-file", STAND_IN, ...outArgs], line: carries },
        {
          name: "in place of the key file path, 0x and upper case",
          args: [...prefix, "--issuer-key-file", `0X${STAND_IN.toUpperCase()}`, ...outArgs],
          line: carries,
        },
        {
          name: "as the card identifier",
          args: ["--uid", STAND_IN, "--url-base", WORKER_ORIGIN, ...fileArgs, ...outArgs],
          line: carries,
        },
        { name: "as the url base", args: ["--uid", SYNTHETIC_UID, "--url-base", STAND_IN, ...fileArgs, ...outArgs], line: carries },
        { name: "as the state file path", args: [...prefix, ...fileArgs, "--state-file", path.join(bench.dir, STAND_IN)], line: carries },
        { name: "as the key version", args: [...prefix, ...fileArgs, ...outArgs, "--version", STAND_IN], line: carries },
        { name: "on its own", args: [...prefix, ...fileArgs, ...outArgs, STAND_IN], line: carries },
        {
          name: "inside a longer hex run in the key file path",
          args: [...prefix, "--issuer-key-file", `/nowhere/${STAND_IN}f`, ...outArgs],
          line: /issuer key file/,
        },
      ];
      const results = await Promise.all(cases.map((testCase) => runBridge(testCase.args)));

      for (const [index, testCase] of cases.entries()) {
        const result = results[index];
        if (result === undefined) throw new Error("missing result");
        expectNothingSecret(result, [STAND_IN], testCase.name);
        expectRefusal(result, testCase.name, testCase.line);
      }
      expect(existsSync(bench.stateFile)).toBe(false);
      expect(existsSync(path.join(bench.dir, STAND_IN))).toBe(false);

      // A longer hex run is not a key shape: a path that holds one is served like any other.
      const deeper = path.join(bench.dir, `${STAND_IN}f`, "card.json");
      const accepted = await runBridge([...prefix, ...fileArgs, "--state-file", deeper], { input: '{"op":"uid"}\n' });
      expect(accepted.code).toBe(0);
      expect(existsSync(deeper)).toBe(true);
    });
  });

  it("takes the key from nowhere else: no option takes it, there is no built-in key, and no environment variable is looked at", async () => {
    await withBench(async (bench) => {
      const prefix = ["--uid", SYNTHETIC_UID, "--url-base", WORKER_ORIGIN];
      const cases: Array<{ name: string; env: Record<string, string> }> = [
        { name: "no key file option", env: {} },
        { name: "ISSUER_KEY in the environment", env: { ISSUER_KEY: STAND_IN } },
        { name: "VPCSC_ISSUER_KEY in the environment", env: { VPCSC_ISSUER_KEY: STAND_IN } },
        { name: "both environment variables holding the public key", env: { ISSUER_KEY: PUBLIC_KEY, VPCSC_ISSUER_KEY: PUBLIC_KEY } },
      ];
      const results = await Promise.all(
        cases.map((testCase, index) =>
          runBridge([...prefix, "--state-file", path.join(bench.dir, `without-file-${index}.json`)], { env: testCase.env }),
        ),
      );

      for (const [index, testCase] of cases.entries()) {
        const result = results[index];
        if (result === undefined) throw new Error("missing result");
        expectNothingSecret(result, STAND_IN_SECRETS, testCase.name);
        expectRefusal(result, testCase.name, /--issuer-key-file/);
        expect(existsSync(path.join(bench.dir, `without-file-${index}.json`)), `${testCase.name}: no state file`).toBe(false);
      }
    });
  });

  it("the key file path works: the card is personalised with the file's key and with no other", async () => {
    await withBench(async (bench) => {
      const bridge = new BridgeClient(argsFor(bench.keyFile));
      try {
        const url = await readNdefUrlOverBridge(bridge);
        const underStandIn = await handleRequest(new Request(url), buildCardTestEnv({ uid: SYNTHETIC_UID, issuerKey: STAND_IN, balance: 100 }));
        const underPublic = await handleRequest(new Request(url), buildCardTestEnv({ uid: SYNTHETIC_UID, issuerKey: PUBLIC_KEY, balance: 100 }));
        expect(underStandIn.status, "the Worker that holds the file's key").toBe(200);
        expect(underPublic.status, "the Worker that holds another key").toBe(400);
      } finally {
        await bridge.close();
      }
    });
  });

  it("ends a missing key file in one clean error line, and writes nothing", async () => {
    await withBench(async (bench) => {
      const absent = await runBridge(argsFor(path.join(bench.dir, "absent.txt"), ["--state-file", bench.stateFile]));
      expectRefusal(absent, "absent file", /issuer key file does not exist/);

      symlinkSync(path.join(bench.dir, "gone.txt"), path.join(bench.dir, "dangling.txt"));
      const viaDangling = await runBridge(argsFor(path.join(bench.dir, "dangling.txt"), ["--state-file", bench.stateFile]));
      expectRefusal(viaDangling, "symbolic link to nothing", /issuer key file does not exist|symbolic link/);
      expect(existsSync(bench.stateFile)).toBe(false);
    });
  });

  it("refuses a key file that is a symbolic link, a directory, or open to others", async () => {
    await withBench(async (bench) => {
      symlinkSync(bench.keyFile, path.join(bench.dir, "link.txt"));
      const viaLink = await runBridge(argsFor(path.join(bench.dir, "link.txt"), ["--state-file", bench.stateFile]));
      expectRefusal(viaLink, "symbolic link to a key file", /symbolic link/);
      expect(existsSync(bench.stateFile)).toBe(false);

      const viaDirectory = await runBridge(argsFor(bench.dir, ["--state-file", bench.stateFile]));
      expectRefusal(viaDirectory, "a directory", /not a regular file/);
      expect(existsSync(bench.stateFile)).toBe(false);

      const open = [0o644, 0o664, 0o640, 0o604, 0o620, 0o602];
      for (const mode of open) {
        chmodSync(bench.keyFile, mode);
        const result = await runBridge(argsFor(bench.keyFile, ["--state-file", bench.stateFile]));
        expectRefusal(result, `mode ${mode.toString(8)}`, /open to others.*0600/);
      }
      expect(existsSync(bench.stateFile)).toBe(false);

      const closed = [0o600, 0o400, 0o700];
      for (const mode of closed) {
        chmodSync(bench.keyFile, mode);
        const result = await runBridge(argsFor(bench.keyFile), { input: '{"op":"uid"}\n' });
        expect(result.code, `mode ${mode.toString(8)}: exit status`).toBe(0);
        expect(result.stderr, `mode ${mode.toString(8)}`).toBe("");
        expect(JSON.parse(result.stdout)).toEqual({ ok: true, hex: SYNTHETIC_UID.toUpperCase() });
      }
    });
  });

  it("a pipe at the path of the key file or of the state file is refused like any other file that is not regular, and never waited on", async () => {
    await withBench(async (bench) => {
      const pipe = path.join(bench.dir, "a-pipe");
      execFileSync("mkfifo", [pipe]);
      // Bounded, since a bridge that waited on a pipe for a writer would never end and never say anything.
      const bounded = { limitMs: KEEPS_RUNNING_AFTER_MS };

      const asKeyFile = await runBridge(argsFor(pipe, ["--state-file", bench.stateFile]), bounded);
      expectRefusal(asKeyFile, "a pipe as the key file", /^The issuer key file is not a regular file\.\n$/);
      expect(existsSync(bench.stateFile)).toBe(false);

      const asStateFile = await runBridge(["--state-file", pipe], { ...bounded, input: '{"op":"uid"}\n' });
      expectRefusal(asStateFile, "a pipe as the state file", /^The state file is not a regular file\.\n$/);

      const device = await runBridge(argsFor("/dev/null", ["--state-file", bench.stateFile]), bounded);
      expectRefusal(device, "a device as the key file", /^The issuer key file is not a regular file\.\n$/);
      expect(existsSync(bench.stateFile)).toBe(false);

      expect(statSync(pipe).isFIFO(), "the pipe is left as it is").toBe(true);
    });
  });

  it("ends a wrong key file in one clean error line, without quoting it", async () => {
    const cases: Array<{ name: string; content: string | Buffer; line: RegExp }> = [
      { name: "empty file", content: "", line: /empty.*32 hex characters/ },
      { name: "whitespace only", content: " \n\t\n", line: /empty.*32 hex characters/ },
      { name: "short key", content: `${STAND_IN.slice(0, 31)}\n`, line: /32 hex characters/ },
      { name: "long key", content: `${STAND_IN}0\n`, line: /32 hex characters/ },
      { name: "non-hex key", content: `z${STAND_IN.slice(1)}\n`, line: /32 hex characters/ },
      { name: "key with a comment", content: `${STAND_IN} # bench\n`, line: /32 hex characters/ },
      { name: "two keys", content: `${STAND_IN}\n${PUBLIC_KEY}\n`, line: /32 hex characters/ },
      { name: "an environment line", content: `ISSUER_KEY=${STAND_IN}\n`, line: /32 hex characters/ },
      { name: "a JSON document", content: `{"issuer_key": "${STAND_IN}"}\n`, line: /32 hex characters/ },
      { name: "a PEM-looking block", content: `-----BEGIN KEY-----\n${STAND_IN}\n-----END KEY-----\n`, line: /32 hex characters/ },
      { name: "a binary blob", content: Buffer.alloc(48, 0xab), line: /32 hex characters/ },
      { name: "too large to be a key file", content: "ab".repeat(3000), line: /too large/ },
    ];
    const results = await Promise.all(
      cases.map(async (testCase) => {
        const dir = mkdtempSync(path.join(tmpdir(), "vpcd-bridge-wrong-"));
        try {
          const keyFile = path.join(dir, "issuer-key.txt");
          const stateFile = path.join(dir, "card.json");
          writeFileSync(keyFile, testCase.content, { mode: 0o600 });
          return { result: await runBridge(argsFor(keyFile, ["--state-file", stateFile])), stateWritten: existsSync(stateFile) };
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
    );
    for (const [index, testCase] of cases.entries()) {
      const run = results[index];
      if (run === undefined) throw new Error("missing result");
      expectNothingSecret(run.result, [STAND_IN, PUBLIC_KEY], testCase.name);
      expectRefusal(run.result, testCase.name, testCase.line);
      expect(run.stateWritten, `${testCase.name}: no state file`).toBe(false);
    }
  });

  it("needs no key file for a factory-fresh card or for a card restored from its state file", async () => {
    await withBench(async (bench) => {
      const fresh = await runBridge(["--uid", SYNTHETIC_UID, "--fresh", "--state-file", bench.stateFile], { input: '{"op":"uid"}\n' });
      expect(fresh.code).toBe(0);
      expect(fresh.stderr).toBe("");
      expect(existsSync(bench.stateFile)).toBe(true);

      const restored = await runBridge(["--state-file", bench.stateFile], { input: '{"op":"uid"}\n' });
      expect(restored.code).toBe(0);
      expect(restored.stderr).toBe("");
      expect(JSON.parse(restored.stdout)).toEqual({ ok: true, hex: SYNTHETIC_UID.toUpperCase() });
    });
  });

  it("keeps the issuer key and the card keys out of everything it writes to standard output and standard error", async () => {
    await withBench(async (bench) => {
      const saved = path.join(bench.dir, "saved.json");
      const bridge = new BridgeClient(argsFor(bench.keyFile, ["--state-file", bench.stateFile]));
      try {
        expect((await bridge.rpc({ op: "uid" })).hex).toBe(SYNTHETIC_UID.toUpperCase());
        expect((await bridge.rpc({ op: "reset" })).ok).toBe(true);

        // The state answer names each card key by fingerprint and carries none of them.
        const state = await bridge.rpc({ op: "state" });
        const shown = state.state as Record<string, unknown>;
        expect("keysHex" in shown, "the state answer carries the card keys").toBe(false);
        expect(shown.keyFingerprints).toEqual(STAND_IN_KEYS.map(fingerprint));

        const url = await readNdefUrlOverBridge(bridge);
        expect(
          (await handleRequest(new Request(url), buildCardTestEnv({ uid: SYNTHETIC_UID, issuerKey: STAND_IN, balance: 100 }))).status,
        ).toBe(200);
        expect((await bridge.rpc({ op: "save", path: saved })).ok).toBe(true);
        expect((await bridge.rpc({ op: "no_such_op" })).ok).toBe(false);
        bridge.send("not json");
        expect((await bridge.readAnswer()).ok).toBe(false);
        expect((await bridge.rpc({ op: "uid" })).ok).toBe(true);
      } finally {
        expect(await bridge.close()).toBe(0);
      }

      const written = bridge.written();
      expect(countSecrets(written, STAND_IN_SECRETS), "standard output or standard error holds the issuer key or a card key").toBe(0);
      expect(written).not.toMatch(/\n\s+at /);

      // What persists the card does hold the keys, for its owner alone.
      for (const file of [bench.stateFile, saved]) {
        expect(modeOf(file), `${path.basename(file)}: mode`).toBe(0o600);
        expect(countSecrets(readFileSync(file, "utf8"), [STAND_IN_KEYS[1] ?? ""]), `${path.basename(file)}: holds the card`).toBe(1);
      }
    });
  });

  it("creates a state file with mode 0600 whatever the umask is, and closes one it is given to its owner", async () => {
    await withBench(async (bench) => {
      for (const umask of ["022", "077", "700"]) {
        const stateFile = path.join(bench.dir, `card-umask-${umask}.json`);
        const result = await runBridge(argsFor(bench.keyFile, ["--state-file", stateFile]), { input: '{"op":"uid"}\n', umask });
        expect(result.code, `umask ${umask}: exit status`).toBe(0);
        expect(result.stderr, `umask ${umask}`).toBe("");
        expect(modeOf(stateFile), `umask ${umask}: mode`).toBe(0o600);
      }

      const loose = path.join(bench.dir, "loose.json");
      writeFileSync(loose, readFileSync(path.join(bench.dir, "card-umask-022.json")));
      chmodSync(loose, 0o644);
      const tightened = await runBridge(["--state-file", loose], { input: '{"op":"uid"}\n' });
      expect(tightened.code).toBe(0);
      expect(modeOf(loose)).toBe(0o600);
    });
  });

  it("ends a state file it cannot use in one clean line, never a stack trace", async () => {
    await withBench(async (bench) => {
      const directory = path.join(bench.dir, "a-directory");
      mkdirSync(directory);
      const viaDirectory = await runBridge(["--state-file", directory], { input: '{"op":"uid"}\n' });
      expectRefusal(viaDirectory, "a directory as the state file", /state file/);

      writeFileSync(path.join(bench.dir, "a-file"), "not a directory");
      const underAFile = await runBridge(argsFor(bench.keyFile, ["--state-file", path.join(bench.dir, "a-file", "card.json")]), {
        input: '{"op":"uid"}\n',
      });
      expectRefusal(underAFile, "a state file under a path that is a file", /state file/);

      // Started well, then the state file is replaced by a directory before the bridge ends.
      const valid = path.join(bench.dir, "valid.json");
      expect((await runBridge(["--uid", SYNTHETIC_UID, "--fresh", "--state-file", valid], { input: '{"op":"uid"}\n' })).code).toBe(0);
      const bridge = new BridgeClient(["--state-file", valid]);
      try {
        expect((await bridge.rpc({ op: "uid" })).ok).toBe(true);
        rmSync(valid);
        mkdirSync(valid);
      } finally {
        expect(await bridge.close()).toBe(2);
      }
      expect(bridge.errors()).toMatch(/^[^\n]+\n$/);
      expect(bridge.errors()).toMatch(/Cannot write the state file/);
    });
  });

  it("a stack trace never carries the value: a corrupt state file is answered in one line that repeats nothing from it", async () => {
    await withBench(async (bench) => {
      // A card key (derived here from the synthetic stand-in) placed where the bridge must refuse the file.
      const placed = STAND_IN_KEYS[1] ?? "";
      const corrupt = `{"schema":"${placed}"}\n`;
      writeFileSync(bench.stateFile, corrupt);
      const result = await runBridge(["--state-file", bench.stateFile], { input: '{"op":"uid"}\n' });
      expect(countSecrets(result.stdout + result.stderr, [placed]), "the answer repeats the value the state file carried").toBe(0);
      expectRefusal(result, "a corrupt state file", /state file/);
      expect(readFileSync(bench.stateFile, "utf8")).toBe(corrupt);
    });
  });

  it("a state file that is not JSON, a key file named as the state file for one, ends in one fixed line that quotes nothing", async () => {
    // Synthetic, the key of nothing. It begins with a letter because a JSON parser that quotes what it could not
    // read quotes the first characters of the file, and of a file that begins with a digit it names the digit alone.
    const letterFirst = "ab12cd34ab12cd34ab12cd34ab12cd34";
    const cases: Array<{ name: string; content: string; value: string }> = [
      { name: "a key file holding a key that begins with a letter", content: `${letterFirst}\n`, value: letterFirst },
      { name: "the same key in upper case", content: `${letterFirst.toUpperCase()}\n`, value: letterFirst },
      { name: "a key file with a comment after the key", content: `${letterFirst} # bench\n`, value: letterFirst },
      { name: "a key file holding a key that begins with a digit", content: `${STAND_IN}\n`, value: STAND_IN },
      { name: "a key file holding the public development key", content: `${PUBLIC_KEY}\n`, value: PUBLIC_KEY },
      { name: "a card state cut short", content: `{"schema":"ntag424-model/1","uidHex":"${SYNTHETIC_UID}","keysHex":["${letterFirst}`, value: letterFirst },
      { name: "text", content: "not a card state\n", value: letterFirst },
      { name: "an empty file", content: "", value: letterFirst },
    ];
    const results = await Promise.all(
      cases.map(async (testCase) => {
        const dir = mkdtempSync(path.join(tmpdir(), "vpcd-bridge-not-json-"));
        try {
          const stateFile = path.join(dir, "card.json");
          writeFileSync(stateFile, testCase.content, { mode: 0o600 });
          const result = await runBridge(["--state-file", stateFile], { input: '{"op":"uid"}\n' });
          return { result, leftAsItWas: readFileSync(stateFile, "utf8") === testCase.content };
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
    );

    for (const [index, testCase] of cases.entries()) {
      const run = results[index];
      if (run === undefined) throw new Error("missing result");
      const printed = run.result.stdout + run.result.stderr;
      expectNothingSecret(run.result, [testCase.value], testCase.name);
      expect(holdsARun(printed, testCase.value), `${testCase.name}: a run of what the file holds is repeated`).toBe(false);
      expectRefusal(
        run.result,
        testCase.name,
        /^The state file is not JSON: it is not a card state this bridge wrote, and nothing of it is repeated here\.\n$/,
      );
      expect(run.leftAsItWas, `${testCase.name}: the file is left as it was`).toBe(true);
    }
  });

  it("a state file that is JSON but not a card state this model can load ends in one fixed line that quotes nothing", async () => {
    // Synthetic: the first half of a key-shaped run. It is too short for the redaction of a refusal, which masks
    // runs of thirty-two hex characters and longer, and it is what the model's own message names in each case here.
    const fragment = "ab12cd34ab12cd34";
    await withBench(async (bench) => {
      // A card state this bridge wrote, damaged afterwards in a field the model's message names by name.
      expect((await runBridge(["--uid", SYNTHETIC_UID, "--fresh", "--state-file", bench.stateFile], { input: '{"op":"uid"}\n' })).code).toBe(0);
      const written = JSON.parse(readFileSync(bench.stateFile, "utf8")) as { files: Array<{ fileNo: string; size: number }> };
      const damaged = written.files.map((file, index) => (index === 0 ? { ...file, fileNo: fragment, size: file.size + 1 } : file));
      const digitsOnly = "12345678123456781234567812345678";
      const cases: Array<{ name: string; content: string; value: string }> = [
        { name: "an unknown schema", content: `{"schema":"${fragment}"}\n`, value: fragment },
        { name: "a damaged file table", content: `${JSON.stringify({ ...written, files: damaged })}\n`, value: fragment },
        { name: "a key of digits alone, which is JSON: a number", content: `${digitsOnly}\n`, value: digitsOnly },
      ];
      for (const testCase of cases) {
        writeFileSync(bench.stateFile, testCase.content, { mode: 0o600 });
        const result = await runBridge(["--state-file", bench.stateFile], { input: '{"op":"uid"}\n' });
        const printed = result.stdout + result.stderr;
        expectNothingSecret(result, [testCase.value], testCase.name);
        expect(holdsARun(printed, testCase.value), `${testCase.name}: a run of what the file holds is repeated`).toBe(false);
        expectRefusal(
          result,
          testCase.name,
          /^The state file is not a card state this model can load: it was not written by this bridge, or it is damaged, or it comes from another version of the model\. Nothing of it is repeated here\.\n$/,
        );
        expect(readFileSync(bench.stateFile, "utf8"), `${testCase.name}: the file is left as it was`).toBe(testCase.content);
      }
    });
  });

  it("a broken standard output ends in one clean line, never a stack trace", async () => {
    await withBench(async (bench) => {
      const proc = spawnBridge(argsFor(bench.keyFile), {});
      const seen = capture(proc);
      // Whoever reads the bridge's output is gone before it answers its first request.
      proc.stdout.destroy();
      proc.stdin.write('{"op":"uid"}\n');
      const code = await seen.closed;
      expect(code).toBe(2);
      expectNothingSecret({ stdout: seen.stdout, stderr: seen.stderr }, STAND_IN_SECRETS, "a broken standard output");
      expect(seen.stderr).toMatch(/^[^\n]+\n$/);
      expect(seen.stderr).toMatch(/standard output/);
    });
  });

  it("refuses what it cannot start with in one clean line", async () => {
    await withBench(async (bench) => {
      const prefix = ["--uid", SYNTHETIC_UID, "--url-base", WORKER_ORIGIN];
      const fileArgs = ["--issuer-key-file", bench.keyFile];
      const outArgs = ["--state-file", bench.stateFile];
      const cases: Array<{ name: string; args: string[]; line: RegExp }> = [
        { name: "unknown option", args: [...prefix, ...fileArgs, ...outArgs, "--bogus", "1"], line: /--help/ },
        { name: "option without value", args: [...prefix, ...fileArgs, ...outArgs, "--version"], line: /--help/ },
        { name: "key file option without value", args: [...prefix, "--issuer-key-file", ...outArgs], line: /--help/ },
        { name: "key file option followed by --fresh", args: [...prefix, "--issuer-key-file", "--fresh", ...outArgs], line: /--help/ },
        { name: "state file option without value", args: [...prefix, ...fileArgs, "--state-file"], line: /--help/ },
        { name: "stray argument", args: [...prefix, ...fileArgs, ...outArgs, "1"], line: /--help/ },
        { name: "version zero", args: [...prefix, ...fileArgs, ...outArgs, "--version", "0"], line: /--version/ },
        { name: "version not a number", args: [...prefix, ...fileArgs, ...outArgs, "--version", "abc"], line: /--version/ },
        { name: "version fractional", args: [...prefix, ...fileArgs, ...outArgs, "--version", "1.5"], line: /--version/ },
        { name: "version past 16 bits", args: [...prefix, ...fileArgs, ...outArgs, "--version", "65536"], line: /--version/ },
        { name: "counter zero", args: [...prefix, ...fileArgs, ...outArgs, "--start-counter", "0"], line: /--start-counter/ },
        { name: "counter past 24 bits", args: [...prefix, ...fileArgs, ...outArgs, "--start-counter", "16777216"], line: /--start-counter/ },
        { name: "counter not a number", args: [...prefix, ...fileArgs, ...outArgs, "--start-counter", "x"], line: /--start-counter/ },
        { name: "mac input offset not a number", args: [...prefix, ...fileArgs, ...outArgs, "--mac-input-offset", "x"], line: /--mac-input-offset/ },
        { name: "mac input offset fractional", args: [...prefix, ...fileArgs, ...outArgs, "--mac-input-offset", "7.5"], line: /--mac-input-offset/ },
      ];
      const results = await Promise.all(cases.map((testCase) => runBridge(testCase.args)));

      for (const [index, testCase] of cases.entries()) {
        const result = results[index];
        if (result === undefined) throw new Error("missing result");
        expectNothingSecret(result, [STAND_IN], testCase.name);
        expectRefusal(result, testCase.name, testCase.line);
      }
      expect(existsSync(bench.stateFile)).toBe(false);

      const last = await runBridge(
        [...prefix, ...fileArgs, ...outArgs, "--version", "65535", "--start-counter", "16777215", "--mac-input-offset", "7"],
        { input: '{"op":"uid"}\n' },
      );
      expect(last.code).toBe(0);
      expect(last.stderr).toBe("");
    });
  });
});
