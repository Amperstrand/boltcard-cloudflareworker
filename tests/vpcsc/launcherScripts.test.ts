import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { REPO_ROOT, runGuardedScript } from "./guardedShell.mjs";

const UP_SH = process.env.VPCSC_UP_SH || path.join(REPO_ROOT, "tools", "vpcsc", "up.sh");
const DOWN_SH = process.env.VPCSC_DOWN_SH || path.join(REPO_ROOT, "tools", "vpcsc", "down.sh");
const TEMPLATE = path.join(REPO_ROOT, "tools", "vpcsc", "reader.conf.template");

const UNIT = "pcscd-lane-stub";
const SERVICE = `${UNIT}.service`;
const PORT = "35999";

type User = Record<string, string>;
const ROOT: User = { STUB_VPCSC_UID: "0" };
const USER_WITH_SUDO: User = { STUB_VPCSC_UID: "1001", STUB_VPCSC_SUDO_EXIT: "0" };
const USER_WITHOUT_SUDO: User = { STUB_VPCSC_UID: "1001", STUB_VPCSC_SUDO_EXIT: "1" };

const RECORD = (log: string) =>
  `python3 -c 'import json, sys; print(json.dumps(sys.argv[1:]))' "$@" >> "$state/${log}.log"`;

const STUBS: Record<string, string> = {
  id: ['[ "$#" -eq 1 ] && [ "$1" = "-u" ] || exit 97', 'echo "${STUB_VPCSC_UID:?}"'].join("\n"),
  sudo: [
    'state="${STUB_VPCSC_STATE_DIR:?}"',
    RECORD("sudo"),
    '[ "$1" = "-n" ] || exit 97',
    "shift",
    'if [ "$1" = "true" ] && [ "$#" -eq 1 ]; then exit "${STUB_VPCSC_SUDO_EXIT:?}"; fi',
    "STUB_VIA_SUDO=1",
    'export STUB_VIA_SUDO',
    'exec "$@"',
  ].join("\n"),
  "systemd-run": [
    'state="${STUB_VPCSC_STATE_DIR:?}"',
    RECORD("systemd-run"),
    'socket=""',
    'prev=""',
    'for arg in "$@"; do',
    '  [ "$prev" = "-l" ] && socket="$arg"',
    '  prev="$arg"',
    "done",
    '[ -n "$socket" ] || exit 97',
    `python3 -c 'import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$socket"`,
  ].join("\n"),
  systemctl: [
    'state="${STUB_VPCSC_STATE_DIR:?}"',
    '[ "${STUB_VIA_SUDO:-0}" = 1 ] || ' + RECORD("systemctl"),
    'case "$1" in',
    '  is-active) exit "${STUB_VPCSC_UNIT_ACTIVE_EXIT:-3}" ;;',
    '  status) echo "stub: $2 is inactive"; exit 0 ;;',
    "esac",
    "exit 0",
  ].join("\n"),
  ss: [
    'if [ "$1" = "-V" ]; then exit "${STUB_VPCSC_SS_EXIT:-0}"; fi',
    'if [ "${STUB_VPCSC_LISTENER:-1}" = "1" ]; then',
    '  echo "LISTEN 0 128 127.0.0.1:${STUB_VPCSC_PORT:?} 0.0.0.0:*"',
    "fi",
  ].join("\n"),
  chmod: [
    'state="${STUB_VPCSC_STATE_DIR:?}"',
    '[ "${STUB_VIA_SUDO:-0}" = 1 ] || ' + RECORD("chmod"),
    'echo chmod >> "$state/order.log"',
  ].join("\n"),
  sleep: "exit 0",
  pgrep: "exit 1",
  journalctl: ['state="${STUB_VPCSC_STATE_DIR:?}"', RECORD("journalctl")].join("\n"),
  "rig-python3": [
    'state="${STUB_VPCSC_STATE_DIR:?}"',
    'if [ "$#" -eq 2 ] && [ "$1" = "-c" ]; then echo trigger >> "$state/order.log"; exit 0; fi',
    RECORD("vcard"),
    "trap 'exit 0' TERM INT",
    "n=0",
    'while [ "$n" -lt 120 ]; do',
    "  /bin/sleep 1",
    '  n=$((n + 1))',
    "done",
  ].join("\n"),
};

interface Rig {
  cwd: string;
  tools: string;
  stubs: string;
  logs: string;
  stateDir: string;
  csock: string;
  confDir: string;
  env: Record<string, string>;
}

type Run = Awaited<ReturnType<typeof runGuardedScript>>;

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeRig(options: { listener?: boolean } = {}): Rig {
  const cwd = mkdtempSync(path.join(tmpdir(), "bcw-vpcsc-launcher-"));
  tmpDirs.push(cwd);
  const tools = path.join(cwd, "tools", "vpcsc");
  const stubs = path.join(cwd, "stubs");
  const logs = path.join(cwd, "stub-state");
  const venv = path.join(cwd, "venv");
  const stateDir = path.join(cwd, ".wrangler", "vpcsc");
  for (const dir of [tools, stubs, logs, path.join(venv, "bin"), stateDir]) {
    mkdirSync(dir, { recursive: true });
  }
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(path.join(stubs, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  symlinkSync(path.join(stubs, "rig-python3"), path.join(venv, "bin", "python3"));
  for (const [source, name] of [
    [UP_SH, "up.sh"],
    [DOWN_SH, "down.sh"],
    [TEMPLATE, "reader.conf.template"],
  ] as const) {
    writeFileSync(path.join(tools, name), readFileSync(source));
  }
  const driver = path.join(cwd, "libifdvpcd.so");
  writeFileSync(driver, "");
  const csock = path.join(cwd, "pcscd.comm");
  return {
    cwd,
    tools,
    stubs,
    logs,
    stateDir,
    csock,
    confDir: path.join(stateDir, "reader.conf.d"),
    env: {
      STUB_VPCSC_STATE_DIR: logs,
      STUB_VPCSC_PORT: PORT,
      STUB_VPCSC_LISTENER: options.listener === false ? "0" : "1",
      VPCSC_UNIT: UNIT,
      PCSCLITE_CSOCK_NAME: csock,
      VPCSC_PORT: PORT,
      VPCSC_VENV: venv,
      VPCSC_DRIVER: driver,
      VPCSC_URL_BASE: "http://127.0.0.1:8899",
    },
  };
}

function runLauncher(script: "up.sh" | "down.sh", rig: Rig, user: User, env: User = {}): Promise<Run> {
  return runGuardedScript(path.join(rig.tools, script), [], {
    cwd: rig.cwd,
    pathDirs: [rig.stubs],
    env: { ...rig.env, ...user, ...env },
  });
}

function calls(rig: Rig, log: string): string[][] {
  const file = path.join(rig.logs, `${log}.log`);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as string[]);
}

function orderOf(rig: Rig): string[] {
  const file = path.join(rig.logs, "order.log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line !== "") : [];
}

function forgetCalls(rig: Rig): void {
  rmSync(rig.logs, { recursive: true, force: true });
  mkdirSync(rig.logs);
}

function pcscdCommand(rig: Rig): string[] {
  const run = calls(rig, "systemd-run")[0] ?? [];
  const at = run.indexOf("/usr/sbin/pcscd");
  expect(at, `systemd-run was given: ${JSON.stringify(run)}`).toBeGreaterThan(-1);
  return run.slice(at);
}

function pcscdAsRoot(rig: Rig): string[] {
  return ["/usr/sbin/pcscd", "--foreground", "-c", rig.confDir];
}

async function tearDown(rig: Rig): Promise<Run> {
  forgetCalls(rig);
  return runLauncher("down.sh", rig, ROOT, { STUB_VPCSC_UNIT_ACTIVE_EXIT: "0" });
}

function expectRigIsGone(rig: Rig): void {
  expect(existsSync(rig.csock)).toBe(false);
  expect(existsSync(path.join(rig.stateDir, "unit.name"))).toBe(false);
  expect(existsSync(path.join(rig.stateDir, "csock.path"))).toBe(false);
}

const TIMEOUT = 30_000;

function expectedSudoCalls(rig: Rig, priorInstanceActive: boolean): string[][] {
  return [
    ["-n", "true"],
    ["-n", "systemctl", "is-active", "--quiet", SERVICE],
    ...(priorInstanceActive ? [["-n", "systemctl", "stop", SERVICE]] : []),
    ["-n", "systemctl", "reset-failed", SERVICE],
    ["-n", "rm", "-f", rig.csock],
    ["-n", "systemd-run"],
    ["-n", "chmod", "a+rw", rig.csock],
  ];
}

function sudoCallsOf(rig: Rig): string[][] {
  return calls(rig, "sudo").map((call) => (call[1] === "systemd-run" ? call.slice(0, 2) : call));
}

describe("tools/vpcsc/up.sh: the lane-private pcscd, started as the user that runs the rig", () => {
  it("as root, starts it as before: no sudo, no --disable-polkit, no change to the socket", async () => {
    const rig = makeRig();
    try {
      const res = await runLauncher("up.sh", rig, ROOT);
      expect(res.exitCode, res.stderr).toBe(0);
      expect(res.stdout.trim()).toMatch(
        new RegExp(`^vpcsc up: unit=${SERVICE} csock=.* vcard_pid=\\d+ port=${PORT} error_model=none$`)
      );
      expect(pcscdCommand(rig)).toEqual(pcscdAsRoot(rig));
      expect(calls(rig, "sudo")).toEqual([]);
      expect(calls(rig, "chmod")).toEqual([]);
      expect(calls(rig, "systemctl")).toEqual([
        ["is-active", "--quiet", SERVICE],
        ["reset-failed", SERVICE],
      ]);
      await expect.poll(() => calls(rig, "vcard")).toHaveLength(1);
    } finally {
      await tearDown(rig);
    }
  }, TIMEOUT);

  it("as a user with passwordless sudo, starts it through sudo, opens the socket to that user, and needs no polkit session", async () => {
    const rig = makeRig();
    try {
      const res = await runLauncher("up.sh", rig, USER_WITH_SUDO);
      expect(res.exitCode, res.stderr).toBe(0);
      expect(pcscdCommand(rig)).toEqual([...pcscdAsRoot(rig), "--disable-polkit"]);
      expect(calls(rig, "systemctl")).toEqual([]);
      expect(calls(rig, "chmod")).toEqual([]);
      expect(sudoCallsOf(rig)).toEqual(expectedSudoCalls(rig, false));
      const order = orderOf(rig);
      expect(order[0], "the socket must be opened before the first client call").toBe("chmod");
      expect(order.indexOf("trigger"), "the first client call").toBeGreaterThan(order.indexOf("chmod"));
      await expect.poll(() => calls(rig, "vcard")).toHaveLength(1);
    } finally {
      await tearDown(rig);
    }
  }, TIMEOUT);

  it("as a user with passwordless sudo, stops a prior instance of its own unit through sudo", async () => {
    const rig = makeRig();
    try {
      const res = await runLauncher("up.sh", rig, USER_WITH_SUDO, { STUB_VPCSC_UNIT_ACTIVE_EXIT: "0" });
      expect(res.exitCode, res.stderr).toBe(0);
      expect(calls(rig, "systemctl")).toEqual([]);
      expect(sudoCallsOf(rig)).toEqual(expectedSudoCalls(rig, true));
    } finally {
      await tearDown(rig);
    }
  }, TIMEOUT);

  it("as a user without sudo, asks for nothing it cannot have", async () => {
    const rig = makeRig();
    try {
      const res = await runLauncher("up.sh", rig, USER_WITHOUT_SUDO);
      expect(res.exitCode, res.stderr).toBe(0);
      expect(pcscdCommand(rig)).toEqual(pcscdAsRoot(rig));
      expect(calls(rig, "sudo")).toEqual([["-n", "true"]]);
      expect(calls(rig, "chmod")).toEqual([]);
      expect(calls(rig, "systemctl")).toEqual([
        ["is-active", "--quiet", SERVICE],
        ["reset-failed", SERVICE],
      ]);
    } finally {
      await tearDown(rig);
    }
  }, TIMEOUT);

  it("stops, and says why, when nothing listens for the virtual card", async () => {
    const rig = makeRig({ listener: false });
    try {
      const res = await runLauncher("up.sh", rig, ROOT);
      expect(res.exitCode, `up.sh must fail; it printed: ${res.stdout}`).toBe(1);
      expect(res.stdout).not.toContain("vpcsc up:");
      expect(res.stderr).toContain(`127.0.0.1:${PORT}`);
      expect(res.stderr).toContain("ERROR");
      expect(calls(rig, "vcard")).toEqual([]);
      expect(calls(rig, "systemctl")).toContainEqual(["status", SERVICE, "--no-pager"]);
      expect(calls(rig, "journalctl")).toEqual([["--no-pager", "-n", "20", "-u", SERVICE]]);
    } finally {
      await tearDown(rig);
    }
  }, TIMEOUT);

  it("stops, and says so, when ss is missing", async () => {
    const rig = makeRig();
    try {
      const res = await runLauncher("up.sh", rig, ROOT, { STUB_VPCSC_SS_EXIT: "127" });
      expect(res.exitCode, `up.sh must fail; it printed: ${res.stdout}`).toBe(1);
      expect(res.stdout).not.toContain("vpcsc up:");
      expect(res.stderr).toContain("ss (iproute2)");
      expect(res.stderr).toContain(`port ${PORT}`);
      expect(calls(rig, "systemctl")).toEqual([]);
      expect(calls(rig, "systemd-run")).toEqual([]);
      expect(calls(rig, "vcard")).toEqual([]);
    } finally {
      await tearDown(rig);
    }
  }, TIMEOUT);

  it("as a user with passwordless sudo, reads the unit's state through sudo when it stops", async () => {
    const rig = makeRig({ listener: false });
    try {
      const res = await runLauncher("up.sh", rig, USER_WITH_SUDO);
      expect(res.exitCode, `up.sh must fail; it printed: ${res.stdout}`).toBe(1);
      expect(calls(rig, "sudo")).toContainEqual(["-n", "systemctl", "status", SERVICE, "--no-pager"]);
      expect(calls(rig, "sudo")).toContainEqual(["-n", "journalctl", "--no-pager", "-n", "20", "-u", SERVICE]);
      expect(calls(rig, "systemctl")).toEqual([]);
    } finally {
      await tearDown(rig);
    }
  }, TIMEOUT);
});

describe("tools/vpcsc/down.sh: the lane-private pcscd, stopped as the user that runs the rig", () => {
  it("as root, stops what up.sh started without sudo", async () => {
    const rig = makeRig();
    try {
      expect((await runLauncher("up.sh", rig, ROOT)).exitCode).toBe(0);
      forgetCalls(rig);
      const res = await runLauncher("down.sh", rig, ROOT, { STUB_VPCSC_UNIT_ACTIVE_EXIT: "0" });
      expect(res.exitCode, res.stderr).toBe(0);
      expect(calls(rig, "sudo")).toEqual([]);
      expect(calls(rig, "systemctl")).toEqual([
        ["is-active", "--quiet", SERVICE],
        ["stop", SERVICE],
        ["reset-failed", SERVICE],
      ]);
      expectRigIsGone(rig);
    } finally {
      await tearDown(rig);
    }
  }, TIMEOUT);

  it("as a user with passwordless sudo, stops it and removes the socket through sudo", async () => {
    const rig = makeRig();
    try {
      expect((await runLauncher("up.sh", rig, USER_WITH_SUDO)).exitCode).toBe(0);
      forgetCalls(rig);
      const res = await runLauncher("down.sh", rig, USER_WITH_SUDO, { STUB_VPCSC_UNIT_ACTIVE_EXIT: "0" });
      expect(res.exitCode, res.stderr).toBe(0);
      expect(calls(rig, "sudo")).toEqual([
        ["-n", "true"],
        ["-n", "systemctl", "is-active", "--quiet", SERVICE],
        ["-n", "systemctl", "stop", SERVICE],
        ["-n", "systemctl", "reset-failed", SERVICE],
        ["-n", "rm", "-f", rig.csock],
      ]);
      expect(calls(rig, "systemctl")).toEqual([]);
      expectRigIsGone(rig);
    } finally {
      await tearDown(rig);
    }
  }, TIMEOUT);
});
