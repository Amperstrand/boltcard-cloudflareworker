#!/usr/bin/env node
// Evidence for the property the ecosystem browser executor rests on
// (DECISIONS.md M-001, ADR-M1): a Worker run by wrangler's createTestHarness()
// sends every outbound fetch through the Node process's globalThis.fetch, and
// reads it WHEN THE CALL IS MADE. So a test that replaces that fetch answers, or
// refuses, all of the Worker's outbound calls in process, however late it is
// installed.
//
// The Worker here is a few lines and not this repository's: the property is
// wrangler's, not ours. tests/dev/ecosystemBrowser.test.ts runs this probe on
// every pull request, so a wrangler upgrade that changes the wiring fails the
// unit tier instead of the opt-in executor.
//
// The call goes to a closed port on this machine (reserved, then released), so
// the probe needs no network with the replaced fetch and cannot reach any
// without it.
//
// Exit 0 only when every assertion holds.
//
// With --self-test the probe runs WITHOUT its replaced fetch and expects to
// FAIL: the guard's own check that the probe can fail. It passes, and exits 0,
// only when the probe failed for that reason.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTestHarness } from "wrangler";

const ANSWERED = "answered by the process fetch";
const SELF_TEST = process.argv.includes("--self-test");
/** The date this repository's Worker runs under (wrangler.toml). */
const COMPATIBILITY_DATE = "2026-06-10";

/** A port of this machine that nothing listens on: reserved, then released. */
async function closedLoopbackPort() {
  const reservation = createServer();
  await new Promise((resolve, reject) => {
    reservation.once("error", reject);
    reservation.listen(0, "127.0.0.1", resolve);
  });
  const { port } = /** @type {import("node:net").AddressInfo} */ (reservation.address());
  await new Promise((resolve) => reservation.close(resolve));
  return port;
}

const urlOf = (input) => (input instanceof Request ? input.url : String(input));

/**
 * The probe. @returns {Promise<{ ok: boolean, checks: Array<{ name: string, ok: boolean, detail: string }> }>}
 */
export async function runProbe() {
  const probeUrl = `http://127.0.0.1:${await closedLoopbackPort()}/outbound`;
  // The Worker reports what its call came back with, or the error it threw.
  const WORKER = `export default {
  async fetch() {
    try {
      const response = await fetch(${JSON.stringify(probeUrl)});
      return Response.json({ status: response.status, body: await response.text() });
    } catch (error) {
      return Response.json({ error: String(error && error.message) });
    }
  },
};`;

  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok, detail });

  const dir = mkdtempSync(path.join(tmpdir(), "bcw-harness-outbound-"));
  const realFetch = globalThis.fetch;
  try {
    writeFileSync(path.join(dir, "worker.mjs"), WORKER);
    const server = createTestHarness({
      root: dir,
      workers: [{ config: { name: "outbound-probe", main: "worker.mjs", compatibility_date: COMPATIBILITY_DATE } }],
    });

    // The guard: installed before the Worker exists. It answers, and records.
    const served = [];
    if (!SELF_TEST) {
      globalThis.fetch = async (input) => {
        served.push(urlOf(input));
        return new Response(ANSWERED);
      };
    }
    try {
      await server.listen();
      const first = await server.getWorker().fetch("/").then((response) => response.json());
      check(
        "the Worker's outbound call is answered by the process fetch",
        first.status === 200 && first.body === ANSWERED,
        `the Worker saw ${JSON.stringify(first)}`
      );
      check(
        "that call reached the process fetch exactly once, by its URL",
        JSON.stringify(served) === JSON.stringify([probeUrl]),
        `seen=${JSON.stringify(served)}`
      );

      if (!SELF_TEST) {
        // Replaced again while the Worker is running: the next call must meet the
        // new fetch, which proves the harness reads it per call.
        const refused = [];
        globalThis.fetch = async (input) => {
          refused.push(urlOf(input));
          throw new TypeError("refused by the process fetch");
        };
        const second = await server.getWorker().fetch("/").then((response) => response.json());
        check(
          "a fetch replaced while the Worker runs is what the next call meets",
          JSON.stringify(refused) === JSON.stringify([probeUrl]) && served.length === 1,
          `served=${served.length} refused=${JSON.stringify(refused)}`
        );
        // Recorded, not asserted: what a throwing fetch looks like from inside the
        // Worker. The harness turns the error into a response that carries its
        // text, so the Worker does not see a network failure.
        console.log(`NOTE a refused outbound call reaches the Worker as ${JSON.stringify(second)}`);
        globalThis.fetch = realFetch;
      }
    } finally {
      await server.close().catch(() => {});
    }
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
  return { ok: checks.every((c) => c.ok), checks };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runProbe().then(
    ({ ok, checks }) => {
      for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name} (${c.detail})`);
      if (SELF_TEST) {
        // The guard's own check: without the replaced fetch the probe must fail,
        // and on the Worker's call not having been answered in process.
        const firstCheck = checks[0];
        const failedAsExpected = !ok && firstCheck !== undefined && !firstCheck.ok;
        console.log(JSON.stringify({ probe: "harness-outbound", selfTest: true, failedAsExpected }));
        process.exit(failedAsExpected ? 0 : 1);
      }
      console.log(JSON.stringify({ probe: "harness-outbound", ok }));
      process.exit(ok ? 0 : 1);
    },
    (error) => {
      console.error("harness-outbound-probe failed:", error instanceof Error ? error.message : error);
      process.exit(1);
    }
  );
}
