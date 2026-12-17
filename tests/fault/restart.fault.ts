import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TestCard } from "@ntag424/crypto/test";
import type { Env } from "../../types/core.js";
import { getDeterministicKeys } from "../../keygenerator.js";
import { assertLedgerWhole, createDeferred, readDurableState, sleep, type DurableCardSnapshot } from "./faultEnv.js";

// This repo carries no @types/node (types/node-globals.d.ts shims a minimal
// `process` only), so the few node builtins used here are fetched through
// process.getBuiltinModule and typed structurally, right below.

interface NodeProcess {
  cwd(): string;
  getBuiltinModule(id: string): unknown;
}
interface RepoRequire {
  (id: string): unknown;
  resolve(id: string, opts?: { paths?: string[] }): string;
}
interface FakeClnRequest {
  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array>;
}
interface FakeClnResponse {
  on(event: "close", listener: () => void): unknown;
}
interface FakeClnServer {
  listen(port: number, host: string, cb: () => void): unknown;
  address(): { port: number } | string | null;
  close(cb: () => void): unknown;
  closeAllConnections(): void;
}

const nodeProcess = process as unknown as NodeProcess;
const builtin = <T>(id: string): T => nodeProcess.getBuiltinModule(id) as T;
const { createRequire } = builtin<{ createRequire(filename: string): RepoRequire }>("node:module");
const nodePath = builtin<{ join: (...parts: string[]) => string; resolve: (...parts: string[]) => string }>("node:path");
const nodeFs = builtin<{
  mkdirSync(p: string, o: { recursive: boolean }): string | undefined;
  realpathSync(p: string): string;
  rmSync(p: string, o: { recursive: boolean; force: boolean }): void;
  readdirSync(p: string): string[];
  existsSync(p: string): boolean;
}>("node:fs");
const { createServer } = builtin<{ createServer(listener: (req: FakeClnRequest, res: FakeClnResponse) => void): FakeClnServer }>(
  "node:http",
);

const { join: pathJoin, resolve: pathResolve } = nodePath;
const { mkdirSync, realpathSync, rmSync, readdirSync, existsSync } = nodeFs;

// Restart / crash-recovery lane. Unlike the workerd-project scenarios this
// file runs in Node and boots the REAL bundled Worker in a separate workerd
// process through Miniflare, with DO (SQLite) and KV persisted under
// tests/fault/.tmp/. A "crash" is Miniflare#dispose(): the process that hosts
// the Worker AND its Durable Objects goes away. A new Miniflare is then booted
// on the same persist directory and DURABLE state is read back through a
// fresh Durable Object stub.
//
// No in-process fault proxy exists here (the Worker runs in another process),
// so the mid-flight window is opened by a real local HTTP server standing in
// for the CLN REST backend: it receives /v1/pay and never answers.

const OPERATOR_PIN = "1234";
const PULL_PAYMENT_ID = "fUDXsnySxvb5LYZ1bSLiWzLjVuT";
const ISSUER_KEY = "00000000000000000000000000000001";
const REPO_ROOT = nodeProcess.cwd();
const TMP_ROOT = pathResolve(REPO_ROOT, "tests/fault/.tmp");
const BUNDLE_DIR = pathJoin(TMP_ROOT, "bundle");
const BUNDLE_OUT = pathJoin(BUNDLE_DIR, "worker.js");
const PORT = 8893;

const repoRequire = createRequire(pathJoin(REPO_ROOT, "package.json"));
const { Miniflare, Log, LogLevel, convertV4MiniflareOptions } = repoRequire("miniflare") as typeof import("miniflare");
/**
 * The options this harness builds are the v4 ones wrangler's
 * `unstable_getMiniflareWorkerOptions` answers; miniflare 5 takes only its
 * native shape, so they go through `convertV4MiniflareOptions` at the door.
 */
type MiniflareOptions = Parameters<typeof convertV4MiniflareOptions>[0];
const { unstable_getMiniflareWorkerOptions } = repoRequire("wrangler") as typeof import("wrangler");
/** Miniflare returns its own Response class (not the workers-types global). */
type MiniflareResponse = Awaited<ReturnType<InstanceType<typeof Miniflare>["dispatchFetch"]>>;

/** Same construction as scenarioRunner.ts seededUid (not importable here: it pulls cloudflare:test). */
function seededUid(seed: number, salt = 0): string {
  let state = (seed ^ (salt * 0x9e3779b1)) >>> 0;
  const rng = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const bytes: string[] = ["04", "b3"];
  for (let i = 0; i < 5; i++) bytes.push(Math.floor(rng() * 256).toString(16).padStart(2, "0"));
  return bytes.join("");
}

/**
 * Bundle the Worker once with the esbuild copy that ships next to the
 * Cloudflare test toolchain (esbuild is not a direct dependency of this repo;
 * it rode with @cloudflare/vitest-pool-workers and now rides with the
 * vitest-plugin's own dependency tree, both under node_modules/.pnpm).
 */
async function bundleWorker(): Promise<void> {
  rmSync(TMP_ROOT, { recursive: true, force: true });
  mkdirSync(BUNDLE_DIR, { recursive: true });
  let esbuild: { build: (opts: Record<string, unknown>) => Promise<unknown> };
  try {
    esbuild = repoRequire(repoRequire.resolve("esbuild", { paths: [realpathSync(pathJoin(REPO_ROOT, "node_modules/@cloudflare/vitest-plugin"))] })) as {
      build: (opts: Record<string, unknown>) => Promise<unknown>;
    };
  } catch {
    // The plugin hoists differently than the pool did: fall back to the
    // pnpm store copy the toolchain installed (esbuild is allow-listed in
    // pnpm-workspace.yaml and pinned by the lockfile).
    const storeDir = realpathSync(pathJoin(REPO_ROOT, "node_modules/.pnpm"));
    const candidates = readdirSync(storeDir)
      .filter((entry: string) => entry.startsWith("esbuild@"))
      .sort()
      .map((entry: string) => pathJoin(storeDir, entry, "node_modules", "esbuild"));
    const found = candidates.find((candidate: string) => existsSync(candidate));
    if (!found) throw new Error("no esbuild copy found under node_modules/.pnpm (expected beside the Cloudflare test toolchain)");
    esbuild = repoRequire(found) as { build: (opts: Record<string, unknown>) => Promise<unknown> };
  }
  await esbuild.build({
    absWorkingDir: REPO_ROOT,
    entryPoints: ["index.ts"],
    bundle: true,
    format: "esm",
    outfile: BUNDLE_OUT,
    platform: "browser",
    target: "es2022",
    conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:*"],
    logLevel: "error",
  });
}

let baseOptions: MiniflareOptions;
let mf: InstanceType<typeof Miniflare>;
let mfAlive = false;
let sessionCookie = "";
let csrfToken = "";

async function dispatch(pathname: string, opts: { method?: string; body?: string; contentType?: string } = {}): Promise<MiniflareResponse> {
  const headers: Record<string, string> = {};
  if (sessionCookie) headers["Cookie"] = csrfToken ? `${sessionCookie}; op_csrf=${csrfToken}` : sessionCookie;
  if (csrfToken && (opts.method === "POST" || opts.method === "PUT")) headers["X-CSRF-Token"] = csrfToken;
  if (opts.contentType) headers["Content-Type"] = opts.contentType;
  const resp = await mf.dispatchFetch(`http://localhost${pathname}`, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body,
    redirect: "manual",
  });
  const getSetCookie = (resp.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  for (const sc of typeof getSetCookie === "function" ? getSetCookie.call(resp.headers) : []) {
    const sm = sc.match(/op_session=([^;]+)/);
    if (sm && sm[1]) sessionCookie = `op_session=${sm[1]}`;
    const cm = sc.match(/op_csrf=([^;]+)/);
    if (cm && cm[1]) csrfToken = cm[1];
  }
  return resp;
}

async function operatorLogin(): Promise<void> {
  sessionCookie = "";
  csrfToken = "";
  const resp = await dispatch("/operator/login", {
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: `pin=${OPERATOR_PIN}`,
  });
  if (resp.status !== 302) throw new Error(`Operator login failed: HTTP ${resp.status}`);
  await dispatch("/operator/pos");
}

async function provision(uid: string): Promise<void> {
  const resp = await dispatch(`/api/v1/pull-payments/${PULL_PAYMENT_ID}/boltcards?onExisting=UpdateVersion`, {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({ UID: uid }),
  });
  expect(resp.status).toBe(200);
}

const tapOf = (uid: string, counter: number): { pHex: string; cHex: string } => {
  const t = new TestCard(uid, ISSUER_KEY).tap(counter);
  return { pHex: t.p, cHex: t.c };
};

async function step1(uid: string, counter: number): Promise<MiniflareResponse> {
  const { pHex, cHex } = tapOf(uid, counter);
  return dispatch(`/?p=${pHex}&c=${cHex}`);
}

async function postCardOp(pathname: string, uid: string, counter: number, payload: Record<string, unknown>): Promise<MiniflareResponse> {
  const { pHex, cHex } = tapOf(uid, counter);
  return dispatch(pathname, {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({ p: pHex, c: cHex, ...payload }),
  });
}

async function lnurlCallback(uid: string, counter: number, pr: string, amount: number): Promise<MiniflareResponse> {
  const { pHex, cHex } = tapOf(uid, counter);
  const params = new URLSearchParams({ k1: cHex, pr, amount: String(amount) });
  return dispatch(`/boltcards/api/v1/lnurl/cb/${pHex}?${params.toString()}`);
}

async function readDurable(uid: string): Promise<DurableCardSnapshot> {
  const ns = (await mf.getDurableObjectNamespace("CARD_REPLAY")) as unknown as Env["CARD_REPLAY"];
  const kv = await mf.getKVNamespace("UID_CONFIG");
  return readDurableState({ CARD_REPLAY: ns, UID_CONFIG: kv } as unknown as Env, uid);
}

async function setCardConfig(uid: string, config: Record<string, unknown>): Promise<void> {
  const ns = (await mf.getDurableObjectNamespace("CARD_REPLAY")) as unknown as Env["CARD_REPLAY"];
  const resp = await ns.get(ns.idFromName(uid.toLowerCase())).fetch(
    "https://card-replay.internal/set-config",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(config) },
  );
  expect(resp.status).toBe(200);
}

async function boot(persistRoot: string): Promise<void> {
  mkdirSync(persistRoot, { recursive: true });
  let lastErr: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      mf = new Miniflare(
        convertV4MiniflareOptions({
          ...baseOptions,
          resourcePersistencePath: persistRoot,
        }),
      );
      await mf.ready;
      mfAlive = true;
      return;
    } catch (err: unknown) {
      lastErr = err;
      await sleep(400);
    }
  }
  throw lastErr;
}

/** The Worker and its Durable Objects die with their process. Idempotent. */
async function crash(): Promise<void> {
  if (!mfAlive) return;
  mfAlive = false;
  await Promise.race([mf.dispose().catch(() => undefined), sleep(8000)]);
}

async function crashAndRestart(persistRoot: string): Promise<void> {
  await crash();
  await boot(persistRoot);
  await operatorLogin();
}

interface FakeClnRest {
  url: string;
  calls: { bolt11: string | null; settled: boolean }[];
  arrived: ReturnType<typeof createDeferred<void>>;
  close: () => Promise<void>;
}

/**
 * Local stand-in for the CLN REST backend. `settleOnReceipt` selects WHEN the
 * external money moves: at request receipt (before the Worker can observe
 * anything) or only when a 201 response would be written (never, here).
 */
async function startFakeClnRest(settleOnReceipt: boolean): Promise<FakeClnRest> {
  const calls: FakeClnRest["calls"] = [];
  const arrived = createDeferred<void>();
  const server: FakeClnServer = createServer((req: FakeClnRequest, res: FakeClnResponse) => {
    void (async () => {
      const chunks: Uint8Array[] = [];
      for await (const c of req) chunks.push(c);
      const body = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let offset = 0;
      for (const c of chunks) {
        body.set(c, offset);
        offset += c.length;
      }
      let bolt11: string | null = null;
      try {
        bolt11 = ((JSON.parse(new TextDecoder().decode(body)) as { bolt11?: string }).bolt11) ?? null;
      } catch {
        bolt11 = null;
      }
      calls.push({ bolt11, settled: settleOnReceipt });
      arrived.resolve();
      // Hold the response: it is never answered on purpose.
      await new Promise<void>((resolve) => res.on("close", () => resolve()));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("Fake CLN REST did not bind");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    calls,
    arrived,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

beforeAll(async () => {
  await bundleWorker();
  const wranglerOptions = unstable_getMiniflareWorkerOptions(pathResolve(REPO_ROOT, "wrangler.toml"));
  const workerOptions = { ...wranglerOptions.workerOptions } as unknown as MiniflareOptions & { modulesRules?: unknown };
  // The module rules wrangler answers by default have nothing to apply to
  // here: this harness loads one bundled file and the Worker imports no asset
  // module. miniflare 5's converter refuses to carry them, so they are
  // dropped here, on purpose.
  delete workerOptions.modulesRules;
  baseOptions = {
    ...workerOptions,
    rootPath: BUNDLE_DIR,
    scriptPath: BUNDLE_OUT,
    modules: true,
    host: "127.0.0.1",
    port: PORT,
    bindings: {
      ...(wranglerOptions.workerOptions.bindings as Record<string, unknown>),
      OPERATOR_PIN: "1234",
      OPERATOR_SESSION_SECRET: "test-restart-session-secret",
      ISSUER_KEY: ISSUER_KEY,
    },
    log: new Log(LogLevel.ERROR),
  } as unknown as MiniflareOptions;
}, 120000);

afterAll(async () => {
  await crash();
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("Restart and crash-recovery faults (real workerd process, persisted DO + KV)", () => {
  it(
    "F-RST-01 [seed=7001]: committed financial ops and LNURL claims survive a full Worker + DO restart exactly once",
    async () => {
      const persistRoot = pathJoin(TMP_ROOT, "restart-7001");
      await boot(persistRoot);
      try {
        await operatorLogin();
        const uid = seededUid(7001, 1);
        await provision(uid);
        expect((await step1(uid, 1)).status).toBe(200);
        expect((await postCardOp("/operator/topup/apply", uid, 2, { amount: 1000 })).status).toBe(200);
        expect((await postCardOp("/operator/pos/charge", uid, 3, { amount: 300 })).status).toBe(200);
        expect((await lnurlCallback(uid, 4, "lnbc1n1rst01", 100)).status).toBe(200);
        expect((await readDurable(uid)).balance).toBe(600);

        await crashAndRestart(persistRoot);

        // Expected durable outcome: every committed op is present exactly once
        // after the process that hosted the Worker and the DO is gone.
        const snap = await readDurable(uid);
        assertLedgerWhole(snap);
        expect(snap.state).toBe("active");
        expect(snap.balance).toBe(600);
        expect(snap.transactions.map((t) => t.amount)).toEqual([1000, -300, -100]);
        expect(snap.taps.find((t) => t.counter === 4)?.status).toBe("completed");
        expect(snap.lastCounter).toBe(4);

        // The claim made before the restart is still enforced.
        expect((await lnurlCallback(uid, 4, "lnbc1n1rst01", 100)).status).toBe(409);
        // And the card keeps working with the next counter.
        expect((await postCardOp("/operator/pos/charge", uid, 5, { amount: 200 })).status).toBe(200);
        const after = await readDurable(uid);
        assertLedgerWhole(after);
        expect(after.balance).toBe(400);
      } finally {
        await crash();
      }
    },
    120000,
  );

  it(
    "F-RST-02 [seed=7002]: Worker dies while CLN REST /v1/pay is in flight and CLN had NOT settled: tap stays paying (request was sent), retry refused, CLN called once",
    async () => {
      const persistRoot = pathJoin(TMP_ROOT, "restart-7002");
      await boot(persistRoot);
      const cln = await startFakeClnRest(false);
      try {
        await operatorLogin();
        const uid = seededUid(7002, 1);
        await provision(uid);
        expect((await step1(uid, 1)).status).toBe(200);
        await setCardConfig(uid, {
          K2: getDeterministicKeys(uid, { ISSUER_KEY } as Env, 1).k2,
          payment_method: "clnrest",
          clnrest: { host: cln.url, rune: "fault-rune" },
        });

        const inflight = lnurlCallback(uid, 2, "lnbc10n1rst02", 1000).catch((e: unknown) => e);
        await cln.arrived.promise;

        // Durable state at the moment of the crash: tap recorded, counter
        // advanced, the request already marked as sent (FAULT-FINDING-3), no
        // external answer yet.
        const atCrash = await readDurable(uid);
        const atCrashTap = atCrash.taps.find((t) => t.counter === 2) as { status: string; transmitted?: number | null };
        expect(atCrashTap.status).toBe("paying");
        expect(atCrashTap.transmitted).toBe(1);
        expect(atCrash.lastCounter).toBe(2);

        await crashAndRestart(persistRoot);
        await inflight;
        expect(cln.calls).toHaveLength(1);
        expect(cln.calls[0]!.settled).toBe(false);

        // Expected durable outcome: nothing is torn, the tap is neither
        // failed nor completed, the retry is blocked (first-callback-wins) and
        // CLN REST is never contacted a second time. The row survives the
        // restart as "request sent, no outcome" — distinguishable from a tap
        // that was never sent (pending, transmitted NULL).
        const snap = await readDurable(uid);
        assertLedgerWhole(snap);
        expect(snap.lastCounter).toBe(2);
        const survived = snap.taps.find((t) => t.counter === 2) as { status: string; transmitted?: number | null };
        expect(survived.status).toBe("paying");
        expect(survived.transmitted).toBe(1);
        expect((await lnurlCallback(uid, 2, "lnbc10n1rst02", 1000)).status).toBe(409);
        expect(cln.calls).toHaveLength(1);
      } finally {
        await cln.close();
        await crash();
      }
    },
    120000,
  );

  it(
    "F-RST-03 [seed=7003]: same crash but CLN HAD already settled: Worker-visible state is identical (tap paying, transmitted, retry refused, no double pay)",
    async () => {
      const persistRoot = pathJoin(TMP_ROOT, "restart-7003");
      await boot(persistRoot);
      const cln = await startFakeClnRest(true);
      try {
        await operatorLogin();
        const uid = seededUid(7003, 1);
        await provision(uid);
        expect((await step1(uid, 1)).status).toBe(200);
        await setCardConfig(uid, {
          K2: getDeterministicKeys(uid, { ISSUER_KEY } as Env, 1).k2,
          payment_method: "clnrest",
          clnrest: { host: cln.url, rune: "fault-rune" },
        });

        const inflight = lnurlCallback(uid, 2, "lnbc10n1rst03", 1000).catch((e: unknown) => e);
        await cln.arrived.promise;
        await crashAndRestart(persistRoot);
        await inflight;

        // Money DID leave the node this time, yet the Worker's durable state is
        // indistinguishable from F-RST-02 (both: request sent, no outcome
        // recorded): at-most-once holds (no second call), and the tap can only
        // be resolved by hand — but it says "sent", not "nothing happened".
        expect(cln.calls).toHaveLength(1);
        expect(cln.calls[0]!.settled).toBe(true);
        const snap = await readDurable(uid);
        assertLedgerWhole(snap);
        const survived = snap.taps.find((t) => t.counter === 2) as { status: string; transmitted?: number | null };
        expect(survived.status).toBe("paying");
        expect(survived.transmitted).toBe(1);
        expect((await lnurlCallback(uid, 2, "lnbc10n1rst03", 1000)).status).toBe(409);
        expect(cln.calls).toHaveLength(1);
      } finally {
        await cln.close();
        await crash();
      }
    },
    120000,
  );
});
