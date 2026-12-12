import type { Env, Transaction } from "../../types/core.js";
import type { CardExportData } from "../../durableObjects/cardReplay/routes.js";
import { MAX_BALANCE } from "../../utils/constants.js";

export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

export function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type DoFaultMode =
  | { type: "unavailable"; message?: string }
  | { type: "httpError"; status: number; body?: Record<string, unknown> }
  | { type: "delay"; ms: number }
  | { type: "pause"; arrived: Deferred<void>; release: Deferred<void> }
  | { type: "dropResponse"; message?: string }
  | { type: "duplicateDelivery"; concurrent?: boolean; returnIndex?: 0 | 1 }
  | { type: "staleRead"; snapshotKey?: string }
  | { type: "failWriteOnly"; message?: string }
  | { type: "delayedWrite"; ms: number };

export interface DoFaultRule {
  id?: string;
  uid?: string;
  path?: string | RegExp;
  method?: "GET" | "POST";
  after?: number;
  times?: number;
  mode: DoFaultMode;
}

export interface DoCallRecord {
  seq: number;
  uid: string;
  method: string;
  path: string;
  bodyText: string | null;
  faultApplied: string | null;
  delivered: boolean;
  status: number | null;
  error: string | null;
  durationMs: number;
}

interface InternalDoRule extends DoFaultRule {
  matchedCount: number;
  firedCount: number;
}

export class FaultDurableObjectController {
  private rules: InternalDoRule[] = [];
  private staleSnapshots = new Map<string, { status: number; body: string; headers: [string, string][] }>();
  private callLog: DoCallRecord[] = [];
  private seq = 0;

  addRule(rule: DoFaultRule): void {
    this.rules.push({ ...rule, matchedCount: 0, firedCount: 0 });
  }

  clearRules(): void {
    this.rules = [];
  }

  clearLog(): void {
    this.callLog = [];
    this.seq = 0;
  }

  getLog(): readonly DoCallRecord[] {
    return this.callLog;
  }

  setStaleSnapshot(key: string, payload: unknown, status = 200): void {
    this.staleSnapshots.set(key, {
      status,
      body: JSON.stringify(payload),
      headers: [["Content-Type", "application/json"]],
    });
  }

  async captureSnapshot(realNs: DurableObjectNamespace, uid: string, path: string, snapshotKey?: string): Promise<unknown> {
    const id = realNs.idFromName(uid.toLowerCase());
    const stub = realNs.get(id);
    const resp = await stub.fetch(new Request(`https://card-replay.internal${path}`));
    const body = await resp.text();
    const key = snapshotKey ?? `${uid.toLowerCase()}:${path}`;
    this.staleSnapshots.set(key, {
      status: resp.status,
      body,
      headers: [...resp.headers.entries()],
    });
    try {
      return JSON.parse(body);
    } catch {
      return body;
    }
  }

  private matchRule(uid: string, method: string, path: string): InternalDoRule | null {
    for (const rule of this.rules) {
      if (rule.uid && rule.uid.toLowerCase() !== uid.toLowerCase()) continue;
      if (rule.method && rule.method !== method) continue;
      if (rule.path) {
        if (typeof rule.path === "string" && path !== rule.path && !path.startsWith(`${rule.path}?`)) continue;
        if (rule.path instanceof RegExp && !rule.path.test(path)) continue;
      }
      if (rule.mode.type === "failWriteOnly" && method === "GET") continue;
      if (rule.mode.type === "delayedWrite" && method === "GET") continue;
      if (rule.mode.type === "staleRead" && method !== "GET") continue;

      rule.matchedCount++;
      const after = rule.after ?? 0;
      if (rule.matchedCount <= after) continue;
      if (rule.times !== undefined && rule.firedCount >= rule.times) continue;

      rule.firedCount++;
      return rule;
    }
    return null;
  }

  wrapNamespace(realNs: DurableObjectNamespace): DurableObjectNamespace {
    const controller = this;
    const idToName = new WeakMap<DurableObjectId, string>();
    const idStrToName = new Map<string, string>();

    const wrapStub = (realStub: DurableObjectStub, uid: string): DurableObjectStub => {
      return new Proxy(realStub, {
        get(target, prop, receiver) {
          if (prop === "fetch") {
            return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
              const req = input instanceof Request ? input : new Request(input, init);
              const url = new URL(req.url);
              const path = `${url.pathname}${url.search}`;
              const method = req.method.toUpperCase();
              const seq = ++controller.seq;
              const started = Date.now();

              let bodyText: string | null = null;
              if (method !== "GET" && method !== "HEAD") {
                bodyText = await req.clone().text();
              }

              const rebuildReq = (): Request =>
                new Request(req.url, {
                  method,
                  headers: req.headers,
                  body: bodyText !== null ? bodyText : undefined,
                });

              const rule = controller.matchRule(uid, method, path);
              const record: DoCallRecord = {
                seq,
                uid,
                method,
                path,
                bodyText,
                faultApplied: rule ? rule.mode.type : null,
                delivered: false,
                status: null,
                error: null,
                durationMs: 0,
              };
              controller.callLog.push(record);

              try {
                if (!rule) {
                  record.delivered = true;
                  const resp = await target.fetch(rebuildReq());
                  record.status = resp.status;
                  record.durationMs = Date.now() - started;
                  return resp;
                }

                switch (rule.mode.type) {
                  case "unavailable": {
                    const err = new Error(rule.mode.message ?? `Injected DO unavailable on ${method} ${path}`);
                    record.error = err.message;
                    record.durationMs = Date.now() - started;
                    throw err;
                  }
                  case "failWriteOnly": {
                    const err = new Error(rule.mode.message ?? `Injected DO write failure on ${method} ${path}`);
                    record.error = err.message;
                    record.durationMs = Date.now() - started;
                    throw err;
                  }
                  case "httpError": {
                    const resp = Response.json(
                      rule.mode.body ?? { error: "Injected DO HTTP error" },
                      { status: rule.mode.status },
                    );
                    record.status = resp.status;
                    record.durationMs = Date.now() - started;
                    return resp;
                  }
                  case "delay":
                  case "delayedWrite": {
                    await sleep(rule.mode.ms);
                    record.delivered = true;
                    const resp = await target.fetch(rebuildReq());
                    record.status = resp.status;
                    record.durationMs = Date.now() - started;
                    return resp;
                  }
                  case "pause": {
                    rule.mode.arrived.resolve();
                    await rule.mode.release.promise;
                    record.delivered = true;
                    const resp = await target.fetch(rebuildReq());
                    record.status = resp.status;
                    record.durationMs = Date.now() - started;
                    return resp;
                  }
                  case "dropResponse": {
                    record.delivered = true;
                    const realResp = await target.fetch(rebuildReq());
                    record.status = realResp.status;
                    await realResp.arrayBuffer();
                    const err = new Error(rule.mode.message ?? `Injected DO response dropped after delivery on ${method} ${path}`);
                    record.error = err.message;
                    record.durationMs = Date.now() - started;
                    throw err;
                  }
                  case "duplicateDelivery": {
                    record.delivered = true;
                    let r1: Response;
                    let r2: Response;
                    if (rule.mode.concurrent) {
                      [r1, r2] = await Promise.all([
                        target.fetch(rebuildReq()),
                        target.fetch(rebuildReq()),
                      ]);
                    } else {
                      r1 = await target.fetch(rebuildReq());
                      r2 = await target.fetch(rebuildReq());
                    }
                    const chosen = (rule.mode.returnIndex ?? 1) === 0 ? r1 : r2;
                    const discarded = chosen === r1 ? r2 : r1;
                    await discarded.arrayBuffer();
                    record.status = chosen.status;
                    record.durationMs = Date.now() - started;
                    return chosen;
                  }
                  case "staleRead": {
                    const snapKey = rule.mode.snapshotKey ?? `${uid.toLowerCase()}:${path}`;
                    const snap = controller.staleSnapshots.get(snapKey);
                    if (snap) {
                      const resp = new Response(snap.body, { status: snap.status, headers: snap.headers });
                      record.status = resp.status;
                      record.durationMs = Date.now() - started;
                      return resp;
                    }
                    record.delivered = true;
                    const resp = await target.fetch(rebuildReq());
                    record.status = resp.status;
                    record.durationMs = Date.now() - started;
                    return resp;
                  }
                }
              } catch (err: unknown) {
                if (!record.error) {
                  record.error = err instanceof Error ? err.message : String(err);
                  record.durationMs = Date.now() - started;
                }
                throw err;
              }
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };

    return new Proxy(realNs, {
      get(target, prop, receiver) {
        if (prop === "idFromName") {
          return (name: string): DurableObjectId => {
            const id = target.idFromName(name);
            idToName.set(id, name);
            idStrToName.set(id.toString(), name);
            return id;
          };
        }
        if (prop === "get") {
          return (id: DurableObjectId, options?: DurableObjectNamespaceGetDurableObjectOptions): DurableObjectStub => {
            const uid = idToName.get(id) ?? idStrToName.get(id.toString()) ?? id.toString();
            const realStub = target.get(id, options);
            return wrapStub(realStub, uid);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
}

export type KvOp = "get" | "put" | "delete" | "list" | "getWithMetadata";

export type KvFaultMode =
  | { type: "unavailable"; message?: string }
  | { type: "failWriteOnly"; message?: string }
  | { type: "delay"; ms: number }
  | { type: "delayedWrite"; ms: number }
  | { type: "dropResponse"; message?: string }
  | { type: "duplicateDelivery" }
  | { type: "staleRead" };

export interface KvFaultRule {
  id?: string;
  op?: KvOp;
  key?: string | RegExp;
  after?: number;
  times?: number;
  mode: KvFaultMode;
}

export interface KvCallRecord {
  seq: number;
  op: KvOp;
  key: string;
  faultApplied: string | null;
  delivered: boolean;
  error: string | null;
}

interface InternalKvRule extends KvFaultRule {
  matchedCount: number;
  firedCount: number;
}

export class FaultKvController {
  private rules: InternalKvRule[] = [];
  private staleValues = new Map<string, string | null>();
  private callLog: KvCallRecord[] = [];
  private seq = 0;

  addRule(rule: KvFaultRule): void {
    this.rules.push({ ...rule, matchedCount: 0, firedCount: 0 });
  }

  clearRules(): void {
    this.rules = [];
  }

  clearLog(): void {
    this.callLog = [];
    this.seq = 0;
  }

  getLog(): readonly KvCallRecord[] {
    return this.callLog;
  }

  async captureKeys(realKv: KVNamespace, keys: string[]): Promise<void> {
    for (const k of keys) {
      const val = await realKv.get(k);
      this.staleValues.set(k, val);
    }
  }

  setStaleKey(key: string, value: string | null): void {
    this.staleValues.set(key, value);
  }

  private matchRule(op: KvOp, key: string): InternalKvRule | null {
    const isWrite = op === "put" || op === "delete";
    const isRead = op === "get" || op === "list" || op === "getWithMetadata";
    for (const rule of this.rules) {
      if (rule.op && rule.op !== op) continue;
      if (rule.key) {
        if (typeof rule.key === "string" && key !== rule.key) continue;
        if (rule.key instanceof RegExp && !rule.key.test(key)) continue;
      }
      if (rule.mode.type === "failWriteOnly" && !isWrite) continue;
      if (rule.mode.type === "delayedWrite" && !isWrite) continue;
      if (rule.mode.type === "staleRead" && !isRead) continue;

      rule.matchedCount++;
      const after = rule.after ?? 0;
      if (rule.matchedCount <= after) continue;
      if (rule.times !== undefined && rule.firedCount >= rule.times) continue;

      rule.firedCount++;
      return rule;
    }
    return null;
  }

  wrapKv(realKv: KVNamespace): KVNamespace {
    const controller = this;

    const runWithFault = async <T>(
      op: KvOp,
      key: string,
      execReal: () => Promise<T>,
      staleFallback?: () => T | undefined,
    ): Promise<T> => {
      const seq = ++controller.seq;
      const rule = controller.matchRule(op, key);
      const record: KvCallRecord = {
        seq,
        op,
        key,
        faultApplied: rule ? rule.mode.type : null,
        delivered: false,
        error: null,
      };
      controller.callLog.push(record);

      try {
        if (!rule) {
          record.delivered = true;
          return await execReal();
        }
        switch (rule.mode.type) {
          case "unavailable":
          case "failWriteOnly": {
            const err = new Error(rule.mode.message ?? `Injected KV ${rule.mode.type} on ${op}(${key})`);
            record.error = err.message;
            throw err;
          }
          case "delay":
          case "delayedWrite": {
            await sleep(rule.mode.ms);
            record.delivered = true;
            return await execReal();
          }
          case "dropResponse": {
            record.delivered = true;
            await execReal();
            const err = new Error(rule.mode.message ?? `Injected KV response dropped after ${op}(${key})`);
            record.error = err.message;
            throw err;
          }
          case "duplicateDelivery": {
            record.delivered = true;
            await execReal();
            return await execReal();
          }
          case "staleRead": {
            if (staleFallback) {
              const val = staleFallback();
              if (val !== undefined) return val;
            }
            record.delivered = true;
            return await execReal();
          }
        }
      } catch (err: unknown) {
        if (!record.error) {
          record.error = err instanceof Error ? err.message : String(err);
        }
        throw err;
      }
    };

    return new Proxy(realKv, {
      get(target, prop, receiver) {
        if (prop === "get") {
          return (key: string, options?: unknown): Promise<unknown> =>
            runWithFault(
              "get",
              key,
              () =>
                options !== undefined
                  ? (target.get as (k: string, o: unknown) => Promise<unknown>)(key, options)
                  : target.get(key),
              () => {
                if (!controller.staleValues.has(key)) return undefined;
                const raw = controller.staleValues.get(key) ?? null;
                if (raw === null) return null;
                if (options === "json" || (typeof options === "object" && options !== null && (options as { type?: string }).type === "json")) {
                  return JSON.parse(raw);
                }
                return raw;
              },
            );
        }
        if (prop === "put") {
          return (key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream, options?: KVNamespacePutOptions): Promise<void> =>
            runWithFault("put", key, () => target.put(key, value, options));
        }
        if (prop === "delete") {
          return (key: string): Promise<void> =>
            runWithFault("delete", key, () => target.delete(key));
        }
        if (prop === "list") {
          return (options?: KVNamespaceListOptions): Promise<KVNamespaceListResult<unknown, string>> =>
            runWithFault("list", options?.prefix ?? "*", () => target.list(options));
        }
        if (prop === "getWithMetadata") {
          return (key: string, options?: unknown): Promise<unknown> =>
            runWithFault(
              "getWithMetadata",
              key,
              () =>
                options !== undefined
                  ? (target.getWithMetadata as (k: string, o: unknown) => Promise<unknown>)(key, options)
                  : target.getWithMetadata(key),
              () => {
                if (!controller.staleValues.has(key)) return undefined;
                return { value: controller.staleValues.get(key) ?? null, metadata: null, cacheStatus: null };
              },
            );
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
}

export interface FaultEnvHandle {
  env: Env;
  realEnv: Env;
  doCtrl: FaultDurableObjectController;
  kvCtrl: FaultKvController;
  rateLimitKvCtrl?: FaultKvController;
  resetFaults(): void;
}

export function createFaultEnv(realEnv: Env, overrides: Partial<Env> = {}): FaultEnvHandle {
  const doCtrl = new FaultDurableObjectController();
  const kvCtrl = new FaultKvController();

  const mergedReal: Env = { ...realEnv, ...overrides };
  const wrappedEnv: Env = {
    ...mergedReal,
    CARD_REPLAY: doCtrl.wrapNamespace(mergedReal.CARD_REPLAY),
    UID_CONFIG: kvCtrl.wrapKv(mergedReal.UID_CONFIG),
  };

  let rateLimitKvCtrl: FaultKvController | undefined;
  if (mergedReal.RATE_LIMITS) {
    rateLimitKvCtrl = new FaultKvController();
    wrappedEnv.RATE_LIMITS = rateLimitKvCtrl.wrapKv(mergedReal.RATE_LIMITS);
  }

  return {
    env: wrappedEnv,
    realEnv: mergedReal,
    doCtrl,
    kvCtrl,
    rateLimitKvCtrl,
    resetFaults() {
      doCtrl.clearRules();
      doCtrl.clearLog();
      kvCtrl.clearRules();
      kvCtrl.clearLog();
      rateLimitKvCtrl?.clearRules();
      rateLimitKvCtrl?.clearLog();
    },
  };
}

export interface DurableCardSnapshot {
  uid: string;
  exportData: CardExportData;
  balance: number;
  state: string;
  lastCounter: number | null;
  transactions: Transaction[];
  taps: Array<Record<string, unknown>>;
  indexedCard: Record<string, unknown> | null;
}

export async function readDurableState(realEnv: Env, uid: string): Promise<DurableCardSnapshot> {
  const normalizedUid = uid.toLowerCase();
  const id = realEnv.CARD_REPLAY.idFromName(normalizedUid);
  const stub = realEnv.CARD_REPLAY.get(id);
  // URL string rather than a Request object: this helper is also driven from
  // Node through Miniflare's DO proxy (restart.fault.ts), whose stub rejects
  // a foreign Request instance.
  const resp = await stub.fetch("https://card-replay.internal/export-state");
  if (!resp.ok) {
    throw new Error(`Failed to read durable /export-state for ${normalizedUid}: HTTP ${resp.status}`);
  }
  const exportData = (await resp.json()) as CardExportData;

  const balance = typeof exportData.card_state?.balance === "number" ? exportData.card_state.balance : 0;
  const state = typeof exportData.card_state?.state === "string" ? exportData.card_state.state : "new";
  const lastCounter = typeof exportData.replay_state?.last_counter === "number" ? exportData.replay_state.last_counter : null;
  const transactions = (exportData.transactions as unknown as Transaction[]).slice().sort((a, b) => a.id - b.id);
  const taps = exportData.taps;

  let indexedCard: Record<string, unknown> | null = null;
  if (realEnv.UID_CONFIG) {
    const raw = await realEnv.UID_CONFIG.get(`card_idx:${normalizedUid}`);
    if (raw) {
      try {
        indexedCard = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        indexedCard = null;
      }
    }
  }

  return {
    uid: normalizedUid,
    exportData,
    balance,
    state,
    lastCounter,
    transactions,
    taps,
    indexedCard,
  };
}

export interface LedgerIntegrityResult {
  ok: boolean;
  violations: string[];
}

export function checkLedgerWhole(snapshot: DurableCardSnapshot): LedgerIntegrityResult {
  const violations: string[] = [];

  if (!Number.isInteger(snapshot.balance)) {
    violations.push(`Non-integer balance: ${snapshot.balance}`);
  }
  if (snapshot.balance < 0) {
    violations.push(`Negative balance: ${snapshot.balance}`);
  }
  if (snapshot.balance > MAX_BALANCE) {
    violations.push(`Balance exceeds MAX_BALANCE: ${snapshot.balance} > ${MAX_BALANCE}`);
  }

  let running = 0;
  const txnsById = new Map<number, Transaction>();
  const voidCreditsByTarget = new Map<number, Transaction[]>();

  for (const txn of snapshot.transactions) {
    txnsById.set(txn.id, txn);
    if (!Number.isInteger(txn.amount)) {
      violations.push(`Transaction ${txn.id} has non-integer amount: ${txn.amount}`);
    }
    running += txn.amount;
    if (txn.balance_after !== running) {
      violations.push(`Transaction ${txn.id} balance_after=${txn.balance_after} !== running sum ${running}`);
    }
    if (typeof txn.note === "string" && txn.note.startsWith("void:")) {
      const targetId = Number(txn.note.slice("void:".length));
      if (Number.isInteger(targetId)) {
        const list = voidCreditsByTarget.get(targetId) ?? [];
        list.push(txn);
        voidCreditsByTarget.set(targetId, list);
      }
    }
  }

  if (running !== snapshot.balance) {
    violations.push(`Ledger sum ${running} !== card_state.balance ${snapshot.balance}`);
  }

  for (const txn of snapshot.transactions) {
    if (txn.voided_at != null) {
      const voidCredits = voidCreditsByTarget.get(txn.id) ?? [];
      if (voidCredits.length !== 1) {
        violations.push(`Voided transaction ${txn.id} has ${voidCredits.length} void credit rows (expected 1)`);
      } else if (voidCredits[0]!.amount !== Math.abs(txn.amount)) {
        violations.push(`Void credit for txn ${txn.id} has amount ${voidCredits[0]!.amount} !== ${Math.abs(txn.amount)}`);
      }
    }
  }

  for (const [targetId, credits] of voidCreditsByTarget.entries()) {
    if (credits.length > 1) {
      violations.push(`Transaction ${targetId} has ${credits.length} void credit rows (double-void)`);
    }
    const target = txnsById.get(targetId);
    if (!target || target.voided_at == null) {
      violations.push(`Void credit references transaction ${targetId} which is not marked voided_at`);
    }
  }

  return { ok: violations.length === 0, violations };
}

export function assertLedgerWhole(snapshot: DurableCardSnapshot): void {
  const result = checkLedgerWhole(snapshot);
  if (!result.ok) {
    throw new Error(`Durable ledger integrity violation for ${snapshot.uid}:\n  - ${result.violations.join("\n  - ")}`);
  }
}
