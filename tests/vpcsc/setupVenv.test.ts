// tools/vpcsc/setup-venv.sh says "ready" only when every import the rig makes
// succeeds inside the built environment.
//
// The rig imports two modules that requirements.txt does not name:
// virtualsmartcard (tools/vpcsc/virtual_ntag424.py) and Cryptodome (its
// CryptoUtils). Both were missing on a host where the check of the pinned three
// answered "ready" and up.sh failed afterwards (docs/research/VIRTUALIZED-RIG.md,
// 6.3). These tests run the script against stubs of a venv; VPCSC_SETUP_VENV_SH
// names another copy of the script, which is how the record of the test failing
// against the previous version was taken.

import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  HAS_UNSHARE_NET,
  REPO_ROOT,
  listenOnLoopback,
  listenOnTcpLoopback,
  runGuardedPython,
  runGuardedScript,
} from "./guardedShell.mjs";

const SETUP_VENV_SH = process.env.VPCSC_SETUP_VENV_SH || path.join(REPO_ROOT, "tools", "vpcsc", "setup-venv.sh");
const REQ_FILE = path.join(REPO_ROOT, "tools", "vpcsc", "requirements.txt");
const STUBS = path.join(import.meta.dirname, "stubs");

const PINNED = ["smartcard", "ndef", "Crypto"];
const NOT_PINNED = ["Cryptodome", "virtualsmartcard"];
const EVERY_IMPORT = [...PINNED, ...NOT_PINNED];

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface StubVenv {
  cwd: string;
  pathDirs: string[];
  env: Record<string, string>;
  venvDir: string;
  readState(name: string): string;
  stateExists(name: string): boolean;
}

function makeStubVenv(options: { modules?: string[]; afterInstall?: string[]; built?: boolean } = {}): StubVenv {
  const tmp = makeTempDir("bcw-vpcsc-setup-");
  const venvDir = path.join(tmp, "venv");
  const stateDir = path.join(tmp, "state");
  const bin = path.join(tmp, "bin");
  mkdirSync(stateDir);
  mkdirSync(bin);
  symlinkSync(path.join(STUBS, "system-python3.sh"), path.join(bin, "python3"));
  writeFileSync(path.join(stateDir, "modules.txt"), `${(options.modules ?? EVERY_IMPORT).join("\n")}\n`);
  if (options.afterInstall) {
    writeFileSync(path.join(stateDir, "after-install.txt"), `${options.afterInstall.join("\n")}\n`);
  }
  if (options.built !== false) {
    mkdirSync(path.join(venvDir, "bin"), { recursive: true });
    symlinkSync(path.join(STUBS, "venv-python3.sh"), path.join(venvDir, "bin", "python3"));
    symlinkSync(path.join(STUBS, "venv-pip.sh"), path.join(venvDir, "bin", "pip"));
  }
  return {
    cwd: tmp,
    pathDirs: [bin],
    env: { VPCSC_VENV: venvDir, STUB_VPCSC_STATE_DIR: stateDir },
    venvDir,
    readState: (name) => readFileSync(path.join(stateDir, name), "utf8"),
    stateExists: (name) => existsSync(path.join(stateDir, name)),
  };
}

function runSetup(venv: StubVenv) {
  return runGuardedScript(SETUP_VENV_SH, [], { cwd: venv.cwd, pathDirs: venv.pathDirs, env: venv.env });
}

describe("tools/vpcsc/setup-venv.sh readiness check", () => {
  it("self-check: the stub interpreter answers an import check as the real interpreter does", async () => {
    const venv = makeStubVenv({ modules: ["json", "sys"] });
    const cases: Array<[string, number]> = [
      ["import json, sys", 0],
      ["import json", 0],
      ["import nosuchmodule_vpcsc", 1],
      ["import json, nosuchmodule_vpcsc", 1],
    ];
    for (const [check, expected] of cases) {
      const real = await runGuardedPython(["-c", check], { cwd: venv.cwd, guard: false });
      const stub = await runGuardedScript(path.join(STUBS, "venv-python3.sh"), ["-c", check], {
        cwd: venv.cwd,
        guard: false,
        env: venv.env,
      });
      expect(real.exitCode, `real interpreter, ${check}: ${real.stderr}`).toBe(expected);
      expect(stub.exitCode, `stub interpreter, ${check}: ${stub.stderr}`).toBe(real.exitCode);
    }
  });

  it("says ready, and installs nothing, when every import the rig makes succeeds", async () => {
    const venv = makeStubVenv();
    const res = await runSetup(venv);
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toContain("vpcsc venv ready: ");
    expect(venv.stateExists("pip.log")).toBe(false);
  });

  it("refuses when virtualsmartcard is missing, although the three pinned modules import", async () => {
    const venv = makeStubVenv({ modules: [...PINNED, "Cryptodome"] });
    const res = await runSetup(venv);
    expect(res.exitCode).not.toBe(0);
    expect(res.stdout).not.toContain("ready");
    expect(res.stderr).toContain("virtualsmartcard");
    expect(venv.stateExists("pip.log")).toBe(false);
  });

  it("refuses when Cryptodome is missing, although the three pinned modules import", async () => {
    const venv = makeStubVenv({ modules: [...PINNED, "virtualsmartcard"] });
    const res = await runSetup(venv);
    expect(res.exitCode).not.toBe(0);
    expect(res.stdout).not.toContain("ready");
    expect(res.stderr).toContain("Cryptodome");
  });

  it("names what the two missing modules are and where they come from", async () => {
    const venv = makeStubVenv({ modules: PINNED });
    const res = await runSetup(venv);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("cannot import inside " + venv.venvDir);
    expect(res.stderr).toContain("virtualsmartcard");
    expect(res.stderr).toContain("pycryptodomex");
    expect(res.stderr).toContain(REQ_FILE);
  });

  it("installs the pinned requirements when one of them is missing, then checks all five again", async () => {
    const stillShort = makeStubVenv({ modules: ["smartcard", "Crypto"] });
    const res = await runSetup(stillShort);
    expect(res.exitCode).not.toBe(0);
    expect(res.stdout).not.toContain("ready");
    expect(stillShort.readState("pip.log")).toBe(`install --quiet --requirement ${REQ_FILE}\n`);
    expect(res.stderr).toContain("virtualsmartcard");
    expect(res.stderr).toContain("Cryptodome");
  });

  it("is ready after that install when every import then succeeds", async () => {
    const venv = makeStubVenv({ modules: ["smartcard", "ndef"], afterInstall: EVERY_IMPORT });
    const res = await runSetup(venv);
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toContain("vpcsc venv ready: ");
    expect(venv.readState("pip.log")).toBe(`install --quiet --requirement ${REQ_FILE}\n`);
  });

  it("builds the venv with the system packages visible when its interpreter is absent", async () => {
    const venv = makeStubVenv({ built: false });
    const res = await runSetup(venv);
    expect(res.exitCode, res.stderr).toBe(0);
    expect(venv.readState("venv.log")).toBe(`-m venv --system-site-packages ${venv.venvDir}\n`);
    expect(existsSync(path.join(venv.venvDir, "bin", "python3"))).toBe(true);
  });
});

describe("network guard used by every spawned process in these tests", () => {
  const FETCH =
    "import sys, urllib.request\n" +
    "sys.stdout.write(urllib.request.urlopen(sys.argv[1], timeout=5).read().decode())";
  const CONNECT =
    "import socket, sys\n" +
    "s = socket.socket()\n" +
    "s.settimeout(5)\n" +
    "s.connect(('127.0.0.1', int(sys.argv[1])))\n" +
    "chunks = []\n" +
    "while True:\n" +
    "    chunk = s.recv(64)\n" +
    "    if not chunk:\n" +
    "        break\n" +
    "    chunks.append(chunk)\n" +
    "s.close()\n" +
    "sys.stdout.write(b''.join(chunks).decode())";

  it("a package download over HTTP fails with the guard, and the guard is the reason", async () => {
    const payload = "package-index-reached";
    const endpoint = await listenOnLoopback(payload);
    try {
      const open = await runGuardedPython(["-c", FETCH, `http://127.0.0.1:${endpoint.port}/simple/`], {
        cwd: makeTempDir("bcw-vpcsc-guard-"),
        guard: false,
      });
      expect(open.exitCode, open.stderr).toBe(0);
      expect(open.stdout).toBe(payload);

      const guarded = await runGuardedPython(["-c", FETCH, `http://127.0.0.1:${endpoint.port}/simple/`], {
        cwd: makeTempDir("bcw-vpcsc-guard-"),
        namespace: false,
      });
      expect(guarded.exitCode).not.toBe(0);
      expect(guarded.stdout).not.toContain(payload);
    } finally {
      await endpoint.close();
    }
  });

  it("closes the network for a raw TCP connect where the host has network namespaces, and shows the limit where it has none", async () => {
    const payload = "raw-socket-reached";
    const endpoint = await listenOnTcpLoopback(payload);
    try {
      const withoutNamespace = await runGuardedPython(["-c", CONNECT, String(endpoint.port)], {
        cwd: makeTempDir("bcw-vpcsc-guard-"),
        namespace: false,
      });
      expect(withoutNamespace.exitCode, `without a namespace, the endpoint should be reached: ${withoutNamespace.stderr}`).toBe(0);
      expect(withoutNamespace.stdout).toBe(payload);

      const guarded = await runGuardedPython(["-c", CONNECT, String(endpoint.port)], {
        cwd: makeTempDir("bcw-vpcsc-guard-"),
      });
      if (HAS_UNSHARE_NET) {
        expect(guarded.exitCode, `the endpoint was reached: ${guarded.stdout}`).not.toBe(0);
        expect(guarded.stdout).not.toContain(payload);
      } else {
        expect(guarded.exitCode, `with no namespace, the endpoint should be reached: ${guarded.stderr}`).toBe(0);
        expect(guarded.stdout).toBe(payload);
      }
    } finally {
      await endpoint.close();
    }
  });
});
