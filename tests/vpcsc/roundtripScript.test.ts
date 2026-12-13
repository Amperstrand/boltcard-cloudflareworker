// tools/vpcsc/roundtrip.py: the lane-private pcscd socket is a file of this
// checkout, and the pcscd_restart probe leaves no traceback in the log.
//
// Two defects are pinned here (docs/research/VIRTUALIZED-RIG.md, 6.3 and 6.7):
// the socket defaulted to /run/pcscd-lane-bcw.comm, a file outside the
// checkout that one removal of the checkout does not remove; and after the
// pcscd_restart phase Python printed "Exception ignored in:
// PCSCCardConnection.__del__" for a connection dropped after its daemon went
// away. VPCSC_ROUNDTRIP_PY names another copy of the script, which is how the
// record of these tests failing against the previous version was taken.
//
// The probes are files beside this test; each prints one JSON document.

import { describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { REPO_ROOT, runGuardedPython } from "./guardedShell.mjs";

const ROUNDTRIP_PY = process.env.VPCSC_ROUNDTRIP_PY || path.join(REPO_ROOT, "tools", "vpcsc", "roundtrip.py");
const STATE_DIR = path.join(REPO_ROOT, ".wrangler", "vpcsc");

async function runProbe(name: string): Promise<unknown> {
  const cwd = mkdtempSync(path.join(tmpdir(), "bcw-vpcsc-roundtrip-"));
  try {
    const res = await runGuardedPython([path.join(import.meta.dirname, name), ROUNDTRIP_PY], { cwd });
    expect(res.exitCode, `${name} exited ${res.exitCode}\n${res.stderr}`).toBe(0);
    return JSON.parse(res.stdout);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

interface SocketProbe {
  repo_root: string;
  socket: {
    parsed_csock: string;
    parsed_transcript: string;
    limit: number;
    checks: { default: string | null; relative: string | null; over_limit: string | null; at_limit: string | null };
  };
  restart_probe: {
    defines_release_quietly: boolean;
    guarded_blocks: number;
    guard_sees_connect: boolean;
    guard_sees_stop: boolean;
    guard_sees_the_read: boolean;
    guard_sees_exit: number;
  };
}

type Dropped = { dropped_as_is: string[]; dropped_after_quiet_release: string[] };

interface ReleaseProbe {
  double: Dropped;
  /** The same double, behind the decorator a reader's createConnection() hands back. */
  decorated_double: Dropped;
  real_pyscard: (Dropped & { decorated: Dropped; version: string | null }) | null;
}

describe("tools/vpcsc/roundtrip.py: the pcscd socket lives in the checkout", () => {
  it("defaults to .wrangler/vpcsc inside the checkout, for the socket and for the transcript", async () => {
    const doc = (await runProbe("roundtripDefaults.probe.py")) as SocketProbe;
    expect(doc.repo_root).toBe(realpathSync(REPO_ROOT));
    expect(doc.socket.parsed_csock).toBe(path.join(STATE_DIR, "pcscd.comm"));
    expect(doc.socket.parsed_transcript).toBe(path.join(STATE_DIR, "transcript.json"));
    expect(doc.socket.checks.default).toBeNull();
  });

  it("takes a socket path at the limit and refuses one that is relative or over it", async () => {
    const doc = (await runProbe("roundtripDefaults.probe.py")) as SocketProbe;
    expect(doc.socket.checks.at_limit).toBeNull();
    expect(doc.socket.checks.relative).toContain("absolute");
    expect(doc.socket.checks.over_limit).toContain("limit of " + doc.socket.limit);
  });
});

describe("tools/vpcsc/roundtrip.py: the pcscd_restart probe releases its connection", () => {
  it("release_quietly keeps the exception a dropped connection raises at exit out of the log", async () => {
    const doc = (await runProbe("releaseQuietly.probe.py")) as ReleaseProbe;
    expect(doc.double.dropped_as_is).toEqual([expect.stringContaining("Failed to disconnect")]);
    expect(doc.double.dropped_after_quiet_release).toEqual([]);
    // A reader hands back a decorator. The round trip showed the exception coming
    // from the connection inside it, after the decorator had been "released".
    expect(doc.decorated_double.dropped_as_is).toEqual([expect.stringContaining("Failed to disconnect")]);
    expect(doc.decorated_double.dropped_after_quiet_release).toEqual([]);
    // Where pyscard is installed, the same two checks against its real class.
    // Where it is not (the hosted runner), the double above is what runs.
    if (doc.real_pyscard) {
      expect(doc.real_pyscard.dropped_as_is).toEqual([expect.stringContaining("CardConnectionException: Failed to disconnect")]);
      expect(doc.real_pyscard.dropped_after_quiet_release).toEqual([]);
      expect(doc.real_pyscard.decorated.dropped_as_is).toEqual([expect.stringContaining("CardConnectionException")]);
      expect(doc.real_pyscard.decorated.dropped_after_quiet_release).toEqual([]);
    }
  });

  it("opens the session inside a block whose finally releases the connection", async () => {
    const doc = (await runProbe("roundtripDefaults.probe.py")) as SocketProbe;
    expect(doc.restart_probe).toEqual({
      defines_release_quietly: true,
      guarded_blocks: 1,
      guard_sees_connect: true,
      guard_sees_stop: true,
      guard_sees_the_read: true,
      guard_sees_exit: 2,
    });
  });
});
