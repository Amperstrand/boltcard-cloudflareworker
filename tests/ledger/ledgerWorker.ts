/**
 * Driver for the ledger model tests: sends real HTTP requests through the
 * Worker's router (vitest-pool-workers, real SQLite Durable Object + KV)
 * and exposes the observable state.
 *
 * Session handling is explicit (unlike tests/integration/helpers.ts, which
 * keeps a module-level session): the model tests need authenticated,
 * unauthenticated and bad-CSRF requests from one client.
 *
 * Everything here is synthetic: the dev issuer key, the UIDs
 * (`04b3…`, lane C range) and the operator demo PIN of the test config.
 */

import { env } from "cloudflare:workers";
import { getDeterministicKeys } from "../../keygenerator.js";
import { virtualTap } from "../testHelpers.js";
import { handleRequest } from "../../index.js";
import { getErrorMessage, logger } from "../../utils/logger.js";
import { jsonResponse } from "../../utils/responses.js";
import { rpcCardStore } from "../../card/cardStore.js";
import type { CardBalance } from "../../card/cardStore.js";
import type { Env } from "../../types/core.js";
import type { Audit } from "./referenceLedger.js";

/**
 * One request through the Worker's own router entry point.
 *
 * `handleRequest(request, env)` (index.ts) is everything `fetch` does for a
 * request except its wrapper: the request log, the rate limiter (no
 * RATE_LIMITS binding in the test config), the security headers,
 * X-Request-Id and the catch that turns an escaped exception into a 500.
 *
 * The driver enters HERE, not through `exports.default.fetch`, because in
 * the workers pool every call through `exports` costs time proportional to
 * the number of calls already made through it. Measured with a trivial
 * endpoint (`GET /status`, 100 calls per sample): 20 ms per call at first,
 * 55 ms after 300 calls, 150 ms after ~900 calls — quadratic in total — and
 * a long run ends in `RangeError: Maximum call stack size exceeded`. A
 * direct `handleRequest` stayed at ~16 ms per call for the whole probe.
 * The wrapper's catch is reproduced below, so an exception that escapes a
 * handler is the same 500 JSON that `fetch` returns (index.ts fetch).
 */
async function fetchThroughWorker(request: Request): Promise<Response> {
  try {
    return await handleRequest(request, env);
  } catch (error: unknown) {
    logger.error("Unhandled request error", { error: getErrorMessage(error), url: request.url });
    return jsonResponse({ status: "ERROR", reason: "Internal server error" }, 500);
  }
}

/**
 * Keep the Worker's logger at "error" for a suite, and restore it afterwards.
 *
 * The suite issues thousands of requests, and every handler log line travels
 * through the pool to the reporter; "error" keeps the run's output readable.
 * The suite reports what it observed itself. (Log volume is not what made
 * this suite slow — the `exports` path did, see `fetchThroughWorker`.)
 */
export async function quietWorkerLogs(): Promise<() => void> {
  const previous = "info";
  logger.setLevel("error");
  return () => logger.setLevel(previous);
}

/** Synthetic dev issuer key — identical to the vitest.integration.config.js binding. */
const ISSUER_KEY = "00000000000000000000000000000001";
const PULL_PAYMENT_ID = "fUDXsnySxvb5LYZ1bSLiWzLjVuT";
const OPERATOR_PIN = "1234";

export type Json = Record<string, unknown>;

export interface WResponse {
  status: number;
  text: string;
  json: <T = Json>() => Promise<T>;
}

export interface ExportRow {
  [column: string]: unknown;
}

export interface ExportTransaction extends ExportRow {
  id: number;
  counter: number | null;
  amount: number;
  balance_after: number;
  created_at: number;
  note: string | null;
  voided_at: number | null;
}

export interface ExportData {
  version: number;
  exported_at?: number;
  replay_state: ExportRow | null;
  card_state: (ExportRow & { balance: number; state: string; latest_issued_version: number }) | null;
  card_config: ExportRow | null;
  taps: ExportRow[];
  transactions: ExportTransaction[];
}

export interface VirtualCard {
  uid: string;
  /** Key version the virtual card currently holds. */
  version: number;
  k1: string;
  k2: string;
}

let uidSeq = 0;
const UID_NONCE = Math.floor(Math.random() * 0xffff)
  .toString(16)
  .padStart(4, "0");

/** Synthetic lane-C UID: 04 B3 <nonce 2 bytes> <seq 3 bytes> (never a real UID). */
export function ledgerUid(): string {
  uidSeq += 1;
  const seq = (uidSeq & 0xffffff).toString(16).padStart(6, "0");
  return `04b3${UID_NONCE}${seq}`;
}

/** Deterministic keys for a card version (what a re-programmed card would hold). */
export function cardKeys(uid: string, version = 1): { k1: string; k2: string } {
  return getDeterministicKeys(uid, { ISSUER_KEY } as Env, version);
}

function cookieValue(setCookie: string, name: string): string | null {
  const m = setCookie.match(new RegExp(`${name}=([^;]+)`));
  return m?.[1] ?? null;
}

export interface ReqOpts {
  method?: string;
  /** JSON body (sent as application/json). */
  body?: unknown;
  /** urlencoded body. */
  form?: string;
  /** "operator" attaches the session + CSRF cookies (default). */
  auth?: "operator" | "none";
  csrf?: "ok" | "bad" | "missing";
}

export class LedgerWorker {
  private session = "";
  private csrf = "";

  async call(path: string, opts: ReqOpts = {}): Promise<WResponse> {
    const method = opts.method ?? "GET";
    const headers: Record<string, string> = {};
    const operator = (opts.auth ?? "operator") === "operator";
    if (operator && this.session) {
      headers.Cookie = `op_session=${this.session}; op_csrf=${this.csrf}`;
      const csrfMode = opts.csrf ?? "ok";
      if (method !== "GET" && csrfMode === "ok") headers["X-CSRF-Token"] = this.csrf;
      if (method !== "GET" && csrfMode === "bad") headers["X-CSRF-Token"] = "0".repeat(this.csrf.length);
    }
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    else if (opts.form !== undefined) headers["Content-Type"] = "application/x-www-form-urlencoded";

    const resp = await fetchThroughWorker(
      new Request(`http://localhost${path}`, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : opts.form,
        redirect: "manual",
      }),
    );
    for (const sc of resp.headers.getSetCookie?.() ?? []) {
      const s = cookieValue(sc, "op_session");
      if (s) this.session = s;
      const c = cookieValue(sc, "op_csrf");
      if (c) this.csrf = c;
    }
    const text = await resp.text();
    return {
      status: resp.status,
      text,
      json: async <T = Json>() => JSON.parse(text) as T,
    };
  }

  async post(path: string, body: unknown, opts: ReqOpts = {}): Promise<WResponse> {
    return this.call(path, { ...opts, method: "POST", body });
  }

  /** Operator PIN login (one per suite — the login rate limit is 5 per 15 min). */
  async login(): Promise<void> {
    const r = await this.call("/operator/login", {
      method: "POST",
      form: `pin=${OPERATOR_PIN}`,
      auth: "none",
    });
    if (r.status !== 302) throw new Error(`operator login failed: ${r.status} ${r.text.slice(0, 200)}`);
    const page = await this.call("/operator/pos", { auth: "operator" });
    if (page.status !== 200) throw new Error(`operator session not accepted: ${page.status}`);
  }

  /** POST /api/v1/pull-payments/:id/boltcards — provisions the card and returns its keys. */
  async provision(uid: string): Promise<VirtualCard> {
    const r = await this.post(
      `/api/v1/pull-payments/${PULL_PAYMENT_ID}/boltcards?onExisting=UpdateVersion`,
      { UID: uid },
    );
    if (r.status !== 200) throw new Error(`provision failed: ${r.status} ${r.text.slice(0, 200)}`);
    const body = await r.json<{ k1?: string; k2?: string }>();
    if (!body.k1 || !body.k2) throw new Error("provision response missing keys");
    return { uid, version: 1, k1: body.k1, k2: body.k2 };
  }

  /** Valid tap parameters (p, c) for a counter, or a tap with a corrupted CMAC. */
  tap(card: Pick<VirtualCard, "uid" | "k1" | "k2">, counter: number, badCmac = false): { p: string; c: string } {
    const { pHex, cHex } = virtualTap(card.uid, counter, card.k1, card.k2);
    if (!badCmac) return { p: pHex, c: cHex };
    const last = cHex.slice(-1);
    return { p: pHex, c: cHex.slice(0, -1) + (last === "0" ? "1" : "0") };
  }

  /** Keys for a version, as a tap of the server's view of the card would need. */
  keysFor(uid: string, version: number): Pick<VirtualCard, "uid" | "k1" | "k2"> {
    return { uid, ...cardKeys(uid, version) };
  }

  /** PUT /operator/pos/menu — the POS menu of a terminal. */
  async menuPut(terminalId: string, items: { name: string; price: number }[]): Promise<WResponse> {
    return this.call(`/operator/pos/menu?terminalId=${encodeURIComponent(terminalId)}`, {
      method: "PUT",
      body: { items },
    });
  }

  /** GET /api/pos/menu — operator-authenticated route (a bare GET is a 302 to the login page). */
  async menuGet(terminalId: string): Promise<WResponse> {
    return this.call(`/api/pos/menu?terminalId=${encodeURIComponent(terminalId)}`);
  }

  /** GET /?p=..&c=.. — LNURL-withdraw request (step 1). */
  withdrawTap(card: VirtualCard, counter: number, badCmac = false): Promise<WResponse> {
    const { p, c } = this.tap(card, counter, badCmac);
    return this.call(`/?p=${p}&c=${c}`, { auth: "none" });
  }

  /**
   * GET /boltcards/api/v1/lnurl/cb/{p}?k1={c}&amount=.. — LNURL-withdraw
   * callback (k1 = c, the default posture). `amount` is sent verbatim.
   */
  withdrawCallback(card: VirtualCard, counter: number, amount: string, pr: string | null, badCmac = false): Promise<WResponse> {
    const { p, c } = this.tap(card, counter, badCmac);
    const qs = new URLSearchParams({ k1: c, amount });
    if (pr !== null) qs.set("pr", pr);
    return this.call(`/boltcards/api/v1/lnurl/cb/${p}?${qs.toString()}`, { auth: "none" });
  }

  /** GET /api/fake-invoice — a synthetic bolt11 for the callback. */
  async fakeInvoice(amount: number): Promise<string | null> {
    const r = await this.call(`/api/fake-invoice?amount=${amount}`, { auth: "none" });
    if (r.status !== 200) return null;
    return ((await r.json()) as { pr?: string }).pr ?? null;
  }

  /** POST /operator/topup/apply */
  topup(card: VirtualCard, counter: number, amount: unknown, auth: OpAuth): Promise<WResponse> {
    return this.financial("/operator/topup/apply", card, counter, auth, { amount });
  }

  /** POST /operator/pos/charge */
  charge(card: VirtualCard, counter: number, amount: unknown, items: unknown, auth: OpAuth): Promise<WResponse> {
    return this.financial("/operator/pos/charge", card, counter, auth, { amount, items, terminalId: TERMINAL_ID });
  }

  /** POST /operator/refund/apply */
  refund(card: VirtualCard, counter: number, amount: unknown, full: boolean, auth: OpAuth): Promise<WResponse> {
    return this.financial("/operator/refund/apply", card, counter, auth, { amount, fullRefund: full });
  }

  /** POST /operator/void/apply */
  void(card: VirtualCard, counter: number, transactionId: unknown, auth: OpAuth): Promise<WResponse> {
    return this.financial("/operator/void/apply", card, counter, auth, { transactionId });
  }

  /** GET /operator/void/transactions — the unvoided charges the void page lists. */
  voidTransactions(card: VirtualCard, counter: number): Promise<WResponse> {
    const { p, c } = this.tap(card, counter);
    return this.call(`/operator/void/transactions?p=${p}&c=${c}`);
  }

  /** POST /api/card/lock — cardholder self-service termination (CMAC auth). */
  lock(card: VirtualCard, counter: number, badCmac = false): Promise<WResponse> {
    const { p, c } = this.tap(card, counter, badCmac);
    return this.post("/api/card/lock", { p, c }, { auth: "none" });
  }

  /** POST /api/card/reactivate — deliver new keys for a terminated card. */
  reactivate(card: VirtualCard, counter: number, badCmac = false): Promise<WResponse> {
    const { p, c } = this.tap(card, counter, badCmac);
    return this.post("/api/card/reactivate", { p, c }, { auth: "none" });
  }

  /** GET /operator/cards/:uid/export — raw Durable Object state (operator auth). */
  async exportState(uid: string): Promise<ExportData> {
    const r = await this.call(`/operator/cards/${uid}/export`);
    if (r.status !== 200) throw new Error(`export failed: ${r.status} ${r.text.slice(0, 200)}`);
    return r.json<ExportData>();
  }

  /** GET /card/info — cardholder view (p must decrypt; CMAC skipped by the endpoint). */
  cardInfo(uid: string, version: number, counter: number): Promise<WResponse> {
    const { p, c } = this.tap(this.keysFor(uid, version), counter);
    return this.call(`/card/info?p=${p}&c=${c}`, { auth: "none" });
  }

  /**
   * The balance through the typed RPC (`rpcCardStore`), read the way a
   * production caller reads it: no HTTP route takes part. A card without a
   * `card_state` row answers null.
   */
  rpcBalance(uid: string): Promise<CardBalance> {
    return rpcCardStore(env).getBalance(uid);
  }

  /** GET /operator/reconciliation/data → venueTotals. */
  async reconciliation(): Promise<Json> {
    const r = await this.call("/operator/reconciliation/data");
    if (r.status !== 200) throw new Error(`reconciliation failed: ${r.status}`);
    const body = await r.json<{ venueTotals?: Json }>();
    return body.venueTotals ?? {};
  }

  /** POST /operator/cards/:uid/restore */
  restore(uid: string, data: unknown): Promise<WResponse> {
    return this.post(`/operator/cards/${uid}/restore`, data);
  }

  /** POST /operator/cards/batch — one card per call. */
  batch(uid: string, action: "terminate" | "wipe" | "activate" | "reprovision"): Promise<WResponse> {
    return this.post("/operator/cards/batch", { uids: [uid], action });
  }

  /** POST /experimental/activate/form — the operator activation form (operator session + CSRF). */
  activateForm(uid: string, auth: "ok" | "noSession" | "badCsrf" = "ok"): Promise<WResponse> {
    if (auth === "noSession") return this.post("/experimental/activate/form", { uid }, { auth: "none" });
    return this.post("/experimental/activate/form", { uid }, { csrf: auth === "badCsrf" ? "bad" : "ok" });
  }

  private financial(path: string, card: VirtualCard, counter: number, auth: OpAuth, body: Json): Promise<WResponse> {
    const { p, c } = this.tap(card, counter, auth === "badCmac");
    if (auth === "noSession") return this.post(path, { p, c, ...body }, { auth: "none" });
    return this.post(path, { p, c, ...body }, { csrf: auth === "badCsrf" ? "bad" : "ok" });
  }
}

/** How a request authenticates: all three failures must change nothing. */
export type OpAuth = "ok" | "noSession" | "badCsrf" | "badCmac";

export const TERMINAL_ID = "lane-c-terminal";

/** The financial slice of an export — what a rejected request must leave byte-identical. */
export interface FinancialSnapshot {
  balance: number;
  state: string;
  version: number;
  transactions: Pick<ExportTransaction, "id" | "amount" | "balance_after" | "voided_at">[];
}

export function financialSnapshot(data: ExportData): FinancialSnapshot {
  const cs = data.card_state;
  return {
    balance: cs?.balance ?? 0,
    state: cs?.state ?? "new",
    version: cs?.latest_issued_version ?? 0,
    transactions: data.transactions.map((t) => ({
      id: t.id,
      amount: t.amount,
      balance_after: t.balance_after,
      voided_at: t.voided_at,
    })),
  };
}

/** Model-audit-shaped projection of reconciliation venueTotals (deltas are compared). */
export function reconTotals(totals: Json): Audit {
  const n = (k: string): number => (typeof totals[k] === "number" ? (totals[k] as number) : 0);
  return {
    topup: { count: n("topupCount"), total: n("topupTotal") },
    pos_charge: { count: n("chargeCount"), total: n("chargeTotal") },
    refund: { count: n("refundCount"), total: n("refundTotal") },
    void: { count: n("voidCount"), total: n("voidTotal") },
  };
}

export function auditDelta(after: Audit, before: Audit): Audit {
  const out = { ...after };
  (Object.keys(out) as (keyof Audit)[]).forEach((k) => {
    out[k] = { count: after[k].count - before[k].count, total: after[k].total - before[k].total };
  });
  return out;
}

export function auditToString(a: Audit): string {
  return (Object.keys(a) as (keyof Audit)[])
    .map((k) => `${k}=${a[k].count}/${a[k].total}`)
    .join(" ");
}
