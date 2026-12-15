// tools/vpcsc/virtual_ntag424.py: the issuer key reaches the model bridge as
// the name of a file, never as a value on a command line (issue #178: a
// command line can be read by every process on the host, and the bridge now
// refuses a key given any other way).
//
// VPCSC_VIRTUAL_NTAG424_PY names another copy of the script, which is how the
// record of these tests failing against the previous version was taken.
//
// The probe is a file beside this test; it prints one JSON document. Neither
// vpcd nor the real bridge runs: the probe replaces virtualsmartcard and hands
// the script a stub `node` that records the command line it is given, or one
// that refuses to start the way the bridge does.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { REPO_ROOT, runGuardedPython, runGuardedScript } from "./guardedShell.mjs";

const SCRIPT_PY = process.env.VPCSC_VIRTUAL_NTAG424_PY || path.join(REPO_ROOT, "tools", "vpcsc", "virtual_ntag424.py");
const STUBS = path.join(import.meta.dirname, "stubs");
const STUB_NODE = path.join(STUBS, "node-bridge.sh");
const STUB_NODE_REFUSING = path.join(STUBS, "node-refusing.sh");

/** Synthetic: a repeated pattern, the key of nothing. */
const STAND_IN = "5ec12e7a5ec12e7a5ec12e7a5ec12e7a";
/** Every test here starts a Python that starts stubs; on a loaded host that takes a while. */
const SPAWNED_PROBE_TIMEOUT = { timeout: 60_000 };

interface Run {
  exit: number;
  raised: string | null;
  error_lines: string[];
  warning_lines: string[];
  /** What the script itself wrote to standard error: a usage, a traceback. */
  stderr_lines: string[];
  echoes_the_value: boolean;
  bridge_started: boolean;
  bridge_argv: string[] | null;
  bridge_key_shaped_tokens: number;
}

interface Document {
  by_option: Run;
  by_environment: Run;
  by_default: Run & { file: { exists: boolean; mode?: string; holds_the_public_development_key?: boolean } };
  refusals: {
    old_option: Run;
    key_file_name: Run;
    upper_case_0x: Run;
    url_base: Run;
    /** The same key file name handed straight to the transport, below main(). */
    transport: { raised: string | null; exit: number; message: string | null; bridge_started: boolean; echoes_the_value: boolean };
  };
  legacy_env: Run;
  /** --issuer-key naming the file: the removed option. */
  old_option: Run;
  /** A bridge that refused to start. */
  bridge_refusal: Run;
  stand_in_echoed: boolean;
}

const tmpDirs: string[] = [];

function makeScratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "bcw-vpcsc-ntag424-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function runProbe(): Promise<{ doc: Document; scratch: string; stderr: string }> {
  const scratch = makeScratch();
  const res = await runGuardedPython(
    [path.join(import.meta.dirname, "virtualNtag424Args.probe.py"), SCRIPT_PY, STUB_NODE, STUB_NODE_REFUSING, scratch],
    { cwd: scratch, env: { STUB_VPCSC_STATE_DIR: scratch } },
  );
  expect(res.exitCode, "the probe's exit status").toBe(0);
  return { doc: JSON.parse(res.stdout) as Document, scratch, stderr: res.stderr };
}

/** What follows `name` on a command line: null when the option is absent, undefined when it has no value. */
function follows(argv: string[] | null, name: string): string | null | undefined {
  if (argv === null) return null;
  const index = argv.indexOf(name);
  return index === -1 ? null : argv[index + 1];
}

describe("tests/vpcsc/stubs/node-bridge.sh", SPAWNED_PROBE_TIMEOUT, () => {
  it("self-check: the stub records the command line it is given, argument by argument, and answers nothing unasked", async () => {
    const scratch = makeScratch();
    // Standard input is closed here (the guard gives none), so the stub answers no request.
    const res = await runGuardedScript(STUB_NODE, ["a script", "--an-option", "a value with spaces"], {
      cwd: scratch,
      env: { STUB_VPCSC_STATE_DIR: scratch },
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("");
    expect(JSON.parse(readFileSync(path.join(scratch, "bridge-argv.log"), "utf8"))).toEqual([
      "a script",
      "--an-option",
      "a value with spaces",
    ]);
  });
});

describe("tools/vpcsc/virtual_ntag424.py: the issuer key reaches the bridge as a file, never as a value", SPAWNED_PROBE_TIMEOUT, () => {
  it("names the key file on the bridge's command line, by option or by environment, and no key is on that line", async () => {
    const { doc, scratch } = await runProbe();
    for (const [name, run] of [["--issuer-key-file", doc.by_option], ["VPCSC_ISSUER_KEY_FILE", doc.by_environment]] as const) {
      expect(run.raised, `${name}: main() raised`).toBeNull();
      expect(run.exit, `${name}: exit status`).toBe(0);
      expect(run.bridge_started, `${name}: the bridge was started`).toBe(true);
      expect(run.bridge_key_shaped_tokens, `${name}: a key-shaped token on the bridge's command line`).toBe(0);
      expect(follows(run.bridge_argv, "--issuer-key-file"), `${name}: the file the bridge is given`).toBe(
        path.join(scratch, "a-key-file.txt"),
      );
      expect(follows(run.bridge_argv, "--issuer-key"), `${name}: the removed option`).toBeNull();
    }
  });

  it("gives a bench that names no key file the public development key, from a file it writes once with mode 0600", async () => {
    const { doc, scratch } = await runProbe();
    expect(doc.by_default.raised, "main() raised").toBeNull();
    expect(doc.by_default.exit).toBe(0);
    expect(doc.by_default.bridge_started).toBe(true);
    expect(doc.by_default.bridge_key_shaped_tokens, "a key-shaped token on the bridge's command line").toBe(0);
    expect(follows(doc.by_default.bridge_argv, "--issuer-key-file")).toBe(path.join(scratch, "default", "issuer-key.txt"));
    expect(doc.by_default.file).toEqual({ exists: true, mode: "0o600", holds_the_public_development_key: true });
  });

  it("refuses a key on its own command line in one logged line, starts no bridge and repeats nothing", async () => {
    const { doc, stderr } = await runProbe();
    const offered = [
      ["the removed option's value", doc.refusals.old_option],
      ["the key file's name", doc.refusals.key_file_name],
      ["in upper case with a 0X prefix", doc.refusals.upper_case_0x],
      ["as the url base", doc.refusals.url_base],
    ] as const;
    for (const [name, run] of offered) {
      expect(run.raised, `${name}: main() raised`).toBeNull();
      expect(run.exit, `${name}: exit status`).toBe(2);
      expect(run.bridge_started, `${name}: the bridge was started, with the key on its command line`).toBe(false);
      expect(run.error_lines.length, `${name}: lines logged at error`).toBe(1);
      expect(run.error_lines[0], `${name}: the line`).toMatch(/shaped like an issuer key/);
      expect(run.echoes_the_value, `${name}: the log repeats the value`).toBe(false);
    }
    expect(stderr.includes(STAND_IN), "standard error repeats the value").toBe(false);
    expect(stderr.includes("Traceback"), "standard error carries a stack trace").toBe(false);
    for (const [name, run] of offered) {
      // Refused before argparse: no usage, and so no line that repeats the argument.
      expect(run.stderr_lines, `${name}: lines on standard error`).toEqual([]);
    }

    // Below main(): the transport checks the command line it is about to give the bridge.
    const direct = doc.refusals.transport;
    expect(direct.raised, "a key-shaped key file name handed straight to the transport").toBe("ValueError");
    expect(direct.bridge_started, "the bridge was started, with the key on its command line").toBe(false);
    expect(direct.message, "the error").toMatch(/shaped like an issuer key/);
    expect(direct.echoes_the_value, "the error repeats the value").toBe(false);
  });

  it("says once that VPCSC_ISSUER_KEY is no longer read, without repeating its value", async () => {
    const { doc, scratch } = await runProbe();
    expect(doc.legacy_env.exit).toBe(0);
    expect(doc.legacy_env.warning_lines).toEqual([expect.stringContaining("VPCSC_ISSUER_KEY is no longer read")]);
    expect(doc.legacy_env.echoes_the_value, "the log repeats the value").toBe(false);
    expect(doc.legacy_env.bridge_key_shaped_tokens, "the value reached the bridge's command line").toBe(0);
    expect(follows(doc.legacy_env.bridge_argv, "--issuer-key-file")).toBe(path.join(scratch, "default", "issuer-key.txt"));
  });

  it("does not take the removed --issuer-key option for an abbreviation of --issuer-key-file", async () => {
    const { doc } = await runProbe();
    expect(doc.old_option.raised, "main() raised").toBeNull();
    expect(doc.old_option.exit).toBe(2);
    expect(doc.old_option.bridge_started, "the bridge was started").toBe(false);
    expect(doc.old_option.stderr_lines.join("\n")).toContain("unrecognized arguments: --issuer-key");
  });

  it("ends in one logged line, never a traceback, when the bridge refuses to start", async () => {
    const { doc, stderr } = await runProbe();
    const run = doc.bridge_refusal;
    expect(run.raised, "main() raised instead of ending").toBeNull();
    expect(run.exit).toBe(2);
    expect(run.error_lines.length, "lines logged at error").toBe(1);
    expect(run.error_lines[0]).toMatch(/could not be started/);
    expect(run.stderr_lines, "the script's own standard error").toEqual([]);
    // The bridge's line is the stub's, once; the script adds nothing on standard error.
    expect(stderr.split("\n").filter((line) => line.includes("refusing to start")).length).toBe(1);
    expect(stderr.includes("Traceback")).toBe(false);
  });

  it("carries no key value in its own report", async () => {
    const { doc } = await runProbe();
    expect(doc.stand_in_echoed).toBe(false);
  });
});
