/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env as cfEnv } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, it } from "vitest";
import worker from "../../index.js";
import type { Env } from "../../types/core.js";
import { virtualTap as _virtualTap } from "../testHelpers.js";
import { getDeterministicKeys } from "../../keygenerator.js";
import {
  createFaultEnv,
  readDurableState,
  assertLedgerWhole,
  type FaultEnvHandle,
  type DurableCardSnapshot,
} from "./faultEnv.js";
import { FakeExternalPaymentService } from "./fakeExternalService.js";

const OPERATOR_PIN = "1234";
const PULL_PAYMENT_ID = "fUDXsnySxvb5LYZ1bSLiWzLjVuT";
const ISSUER_KEY = "00000000000000000000000000000001";

export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Synthetic UID, deterministic in (seed, salt). Fixed 7-byte body so the
 * NTAG424 SUN input is always 16 bytes (D-007: lane C prefix 04B3).
 */
export function seededUid(seed: number, salt = 0): string {
  const rng = createSeededRng((seed ^ (salt * 0x9e3779b1)) >>> 0);
  const bytes: string[] = ["04", "b3"];
  for (let i = 0; i < 5; i++) {
    bytes.push(Math.floor(rng() * 256).toString(16).padStart(2, "0"));
  }
  return bytes.join("");
}

export interface SessionState {
  sessionCookie: string;
  csrfToken: string;
  shiftId: string;
}

export interface ScenarioRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit | null;
  contentType?: string;
  signal?: AbortSignal;
  useRealEnv?: boolean;
  skipWaitUntil?: boolean;
}

export interface ScenarioContext {
  id: string;
  seed: number;
  rng: () => number;
  fault: FaultEnvHandle;
  external: FakeExternalPaymentService;
  session: SessionState;
  makeUid: (salt?: number) => string;
  deriveKeys: (uid: string, version?: number) => ReturnType<typeof getDeterministicKeys>;
  virtualTap: (uid: string, counter: number, k1: string, k2: string) => { pHex: string; cHex: string };
  fetch: (path: string, opts?: ScenarioRequestOptions) => Promise<Response>;
  operatorLogin: () => Promise<void>;
  provisionCard: (uid: string, query?: string) => Promise<{ k1: string; k2: string; status: number }>;
  activateCardByTap: (uid: string, k1: string, k2: string, counter: number) => Promise<Response>;
  topUp: (uid: string, amount: number, k1: string, k2: string, counter: number, opts?: Partial<ScenarioRequestOptions>, idempotencyKey?: string) => Promise<Response>;
  posCharge: (uid: string, amount: number, k1: string, k2: string, counter: number, opts?: Partial<ScenarioRequestOptions>, idempotencyKey?: string) => Promise<Response>;
  refund: (uid: string, amount: number | null, k1: string, k2: string, counter: number, fullRefund?: boolean) => Promise<Response>;
  voidTxn: (uid: string, transactionId: number, k1: string, k2: string, counter: number) => Promise<Response>;
  lnurlCallback: (pHex: string, k1OrC: string, pr: string | null, amount?: number, opts?: Partial<ScenarioRequestOptions>) => Promise<Response>;
  lnurlPayCallback: (pHex: string, cHex: string, amount: number) => Promise<Response>;
  configureCardDirectly: (uid: string, config: Record<string, unknown>) => Promise<void>;
  readCardConfig: (uid: string) => Promise<Record<string, unknown> | null>;
  readDurable: (uid: string) => Promise<DurableCardSnapshot>;
  assertLedgerWhole: (uid: string) => Promise<DurableCardSnapshot>;
  reproCommand: string;
}

export type KnownKind = "finding" | "divergence";

/**
 * A scenario whose EXPECTED outcome (def.run) is currently violated.
 *
 * Default mode runs `observedRun`: a positive pin of today's behaviour. It
 * passes only while the exact defect reproduces, and fails the moment the
 * behaviour changes in ANY other way (unlike it.fails, which would also pass
 * on an unrelated harness failure).
 *
 * FAULT_STRICT=1 runs `def.run` instead, so the documented/expected outcome
 * is asserted and the suite goes red while the issue is open.
 */
export interface KnownIssue {
  kind: KnownKind;
  id: string;
  docPath: string;
  summary: string;
  observedRun: (ctx: ScenarioContext) => Promise<void>;
}

export interface FaultScenarioDef {
  id: string;
  title: string;
  seed: number;
  expectedDurableOutcome: string;
  known?: KnownIssue;
  envOverrides?: Partial<Env>;
  run: (ctx: ScenarioContext) => Promise<void>;
}

const recordedKnown = new Map<string, { scenarioId: string; title: string; issue: KnownIssue; repro: string }>();
let reporterRegistered = false;

export function getRecordedKnownIssues() {
  return [...recordedKnown.values()];
}

declare const __FAULT_STRICT__: boolean | undefined;

function isStrictMode(): boolean {
  if (typeof __FAULT_STRICT__ !== "undefined") return __FAULT_STRICT__;
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.FAULT_STRICT === "1";
}

export function buildReproCommand(id: string): string {
  return `npx vitest run --config tests/fault/vitest.fault.config.js -t "${id}"`;
}

function registerReporter(): void {
  if (reporterRegistered) return;
  reporterRegistered = true;
  afterAll(() => {
    const open = getRecordedKnownIssues();
    if (open.length === 0) return;
    console.log(`\n[tests/fault] ${open.length} known issue(s) pinned by observed behaviour in this run (FAULT_STRICT=1 asserts the expected outcome instead):`);
    for (const k of open.values()) {
      const r = recordedKnown.get(k.scenarioId)!;
      console.log(`  ${r.issue.id} (${r.issue.kind})  ${r.scenarioId}  ${r.issue.docPath}\n      ${r.issue.summary}\n      strict: FAULT_STRICT=1 ${r.repro}`);
    }
  });
}

export function runFaultScenario(def: FaultScenarioDef): void {
  const repro = buildReproCommand(def.id);
  const label = def.known
    ? `${def.id} [seed=${def.seed}] [${def.known.id}]: ${def.title}`
    : `${def.id} [seed=${def.seed}]: ${def.title}`;

  registerReporter();
  if (def.known && !recordedKnown.has(def.id)) {
    recordedKnown.set(def.id, { scenarioId: def.id, title: def.title, issue: def.known, repro });
  }

  const execute = (run: (ctx: ScenarioContext) => Promise<void>) => async () => {
    const baseEnv = cfEnv as unknown as Env;
    const fault = createFaultEnv(baseEnv, def.envOverrides);
    const external = new FakeExternalPaymentService();
    external.install();

    const rng = createSeededRng(def.seed);
    let uidSalt = 1;
    const session: SessionState = { sessionCookie: "", csrfToken: "", shiftId: "" };

    const dispatch = async (path: string, opts: ScenarioRequestOptions = {}): Promise<Response> => {
      const { method = "GET", headers = {}, body = null, contentType, signal, useRealEnv = false, skipWaitUntil = false } = opts;
      const reqHeaders: Record<string, string> = { ...headers };
      if (session.sessionCookie) {
        reqHeaders["Cookie"] = session.csrfToken
          ? `${session.sessionCookie}; op_csrf=${session.csrfToken}`
          : session.sessionCookie;
      }
      if (session.csrfToken && (method === "POST" || method === "PUT")) {
        reqHeaders["X-CSRF-Token"] = session.csrfToken;
      }
      if (contentType) {
        reqHeaders["Content-Type"] = contentType;
      }

      const req = new Request(`http://localhost${path}`, {
        method,
        headers: reqHeaders,
        body: body ?? undefined,
        signal,
        redirect: "manual",
      });

      const execCtx = createExecutionContext();
      const targetEnv = useRealEnv ? fault.realEnv : fault.env;
      const resp = await worker.fetch(req, targetEnv, execCtx);
      if (!skipWaitUntil) {
        await waitOnExecutionContext(execCtx);
      }

      const getSetCookie = (resp.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
      const cookies = typeof getSetCookie === "function" ? getSetCookie.call(resp.headers) : [];
      for (const sc of cookies) {
        const sm = sc.match(/op_session=([^;]+)/);
        if (sm && sm[1]) session.sessionCookie = `op_session=${sm[1]}`;
        const cm = sc.match(/op_csrf=([^;]+)/);
        if (cm && cm[1]) session.csrfToken = cm[1];
      }
      return resp;
    };

    const ctx: ScenarioContext = {
      id: def.id,
      seed: def.seed,
      rng,
      fault,
      external,
      session,
      reproCommand: repro,
      makeUid(salt?: number) {
        return seededUid(def.seed, salt ?? uidSalt++);
      },
      deriveKeys(uid: string, version = 1) {
        return getDeterministicKeys(uid, { ISSUER_KEY } as Env, version);
      },
      virtualTap(uid: string, counter: number, k1: string, k2: string) {
        return _virtualTap(uid, counter, k1, k2);
      },
      fetch: dispatch,
      async operatorLogin() {
        session.sessionCookie = "";
        session.csrfToken = "";
        const loginResp = await dispatch("/operator/login", {
          method: "POST",
          contentType: "application/x-www-form-urlencoded",
          body: `pin=${OPERATOR_PIN}`,
          useRealEnv: true,
        });
        if (loginResp.status !== 302) {
          throw new Error(`Operator login failed: HTTP ${loginResp.status}`);
        }
        await dispatch("/operator/pos", { useRealEnv: true });
      },
      async provisionCard(uid: string, query = "onExisting=UpdateVersion") {
        const resp = await dispatch(`/api/v1/pull-payments/${PULL_PAYMENT_ID}/boltcards?${query}`, {
          method: "POST",
          contentType: "application/json",
          body: JSON.stringify({ UID: uid }),
          useRealEnv: true,
        });
        if (resp.status === 200) {
          const json = (await resp.json()) as { k1: string; k2: string };
          return { k1: json.k1, k2: json.k2, status: resp.status };
        }
        return { k1: "", k2: "", status: resp.status };
      },
      async activateCardByTap(uid: string, k1: string, k2: string, counter: number) {
        const { pHex, cHex } = _virtualTap(uid, counter, k1, k2);
        return dispatch(`/?p=${pHex}&c=${cHex}`, { useRealEnv: true });
      },
      // `idempotencyKey` (optional, 7th argument) is the operator page's
      // per-submission key (FAULT-FINDING-2); omitted → today's request body.
      async topUp(uid: string, amount: number, k1: string, k2: string, counter: number, opts = {}, idempotencyKey?: string) {
        const { pHex, cHex } = _virtualTap(uid, counter, k1, k2);
        return dispatch("/operator/topup/apply", {
          method: "POST",
          contentType: "application/json",
          body: JSON.stringify({ p: pHex, c: cHex, amount, ...(idempotencyKey !== undefined ? { idempotencyKey } : {}) }),
          ...opts,
        });
      },
      async posCharge(uid: string, amount: number, k1: string, k2: string, counter: number, opts = {}, idempotencyKey?: string) {
        const { pHex, cHex } = _virtualTap(uid, counter, k1, k2);
        return dispatch("/operator/pos/charge", {
          method: "POST",
          contentType: "application/json",
          body: JSON.stringify({ p: pHex, c: cHex, amount, ...(idempotencyKey !== undefined ? { idempotencyKey } : {}) }),
          ...opts,
        });
      },
      async refund(uid: string, amount: number | null, k1: string, k2: string, counter: number, fullRefund = false) {
        const { pHex, cHex } = _virtualTap(uid, counter, k1, k2);
        const payload: Record<string, unknown> = { p: pHex, c: cHex };
        if (fullRefund) payload.fullRefund = true;
        if (amount !== null) payload.amount = amount;
        return dispatch("/operator/refund/apply", {
          method: "POST",
          contentType: "application/json",
          body: JSON.stringify(payload),
        });
      },
      async voidTxn(uid: string, transactionId: number, k1: string, k2: string, counter: number) {
        const { pHex, cHex } = _virtualTap(uid, counter, k1, k2);
        return dispatch("/operator/void/apply", {
          method: "POST",
          contentType: "application/json",
          body: JSON.stringify({ p: pHex, c: cHex, transactionId }),
        });
      },
      async lnurlCallback(pHex: string, k1OrC: string, pr: string | null, amount?: number, opts = {}) {
        const params = new URLSearchParams({ k1: k1OrC });
        if (pr !== null) params.set("pr", pr);
        if (amount !== undefined) params.set("amount", String(amount));
        return dispatch(`/boltcards/api/v1/lnurl/cb/${pHex}?${params.toString()}`, opts);
      },
      async lnurlPayCallback(pHex: string, cHex: string, amount: number) {
        return dispatch(`/lnurlp/cb?p=${pHex}&c=${cHex}&amount=${amount}`);
      },
      async configureCardDirectly(uid: string, config: Record<string, unknown>) {
        const id = fault.realEnv.CARD_REPLAY.idFromName(uid.toLowerCase());
        const stub = fault.realEnv.CARD_REPLAY.get(id);
        const resp = await stub.fetch(
          new Request("https://card-replay.internal/set-config", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(config),
          }),
        );
        if (!resp.ok) {
          throw new Error(`Failed to set DO card_config for ${uid}: HTTP ${resp.status}`);
        }
      },
      async readCardConfig(uid: string) {
        const id = fault.realEnv.CARD_REPLAY.idFromName(uid.toLowerCase());
        const resp = await fault.realEnv.CARD_REPLAY.get(id).fetch(new Request("https://card-replay.internal/get-config"));
        return (await resp.json()) as Record<string, unknown> | null;
      },
      readDurable(uid: string) {
        return readDurableState(fault.realEnv, uid);
      },
      async assertLedgerWhole(uid: string) {
        const snap = await readDurableState(fault.realEnv, uid);
        assertLedgerWhole(snap);
        return snap;
      },
    };

    try {
      await run(ctx);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const wrapped = new Error(
        `[SCENARIO ${def.id} | seed=${def.seed}] ${msg}\n  Expected durable outcome: ${def.expectedDurableOutcome}\n  Reproduce: ${repro}`,
      );
      if (err instanceof Error && err.stack) {
        wrapped.stack = `${wrapped.message}\n${err.stack}`;
      }
      throw wrapped;
    } finally {
      external.uninstall();
      fault.resetFaults();
    }
  };

  if (def.known && !isStrictMode()) {
    it(`${label} — pins observed behaviour while ${def.known.id} is open`, execute(def.known.observedRun));
  } else {
    it(label, execute(def.run));
  }
}
