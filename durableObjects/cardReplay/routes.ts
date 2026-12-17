/**
 * Typed route contract map for CardReplayDO communication.
 *
 * Every route the DO dispatcher handles is listed here with its HTTP method,
 * request body type, and response body type. The facade helpers in
 * replayProtection.ts are generic over this map so that:
 *   - `path` must be a valid route key (compile-time checked)
 *   - request payload type is inferred from the route
 *   - response type is inferred from the route
 */

import type {
  CardConfig,
  CardStateRow,
  CounterCheckResult,
  TapRecordResult,
  ListTapsResult,
  ClaimTapResult,
  AnalyticsResult,
  BalanceResult,
  ListTransactionsResult,
  DiscoverResult,
  MarkPendingResult,
  OpResult,
  VoidResult,
  K1ChallengeIssueResult,
  K1ChallengeVerifyResult,
} from "../../types/core.js";
import type { K1IssuePayload, K1VerifyPayload } from "./types.js";

export type { K1IssuePayload, K1VerifyPayload };

// ---------------------------------------------------------------------------
// Typed RPC surface — read-only; the writes stay on the HTTP routes
// ---------------------------------------------------------------------------

/** A balance read as the typed RPC method answers it: null when the Durable Object holds no `card_state` row. */
export type CardBalanceRow = { balance: number } | null;

/**
 * The Durable Object's typed RPC methods (DECISIONS.md M-007). `CardReplayStore`
 * implements it; `card/cardStore.ts` types its stub from the class, so a method
 * renamed on one side fails the typecheck on the other.
 */
export interface CardReplayRpc {
  /** The card's balance, or null when the card has no row. Never a zero for a failure: a failure rejects. */
  getBalanceRpc(): Promise<CardBalanceRow>;
}

// ---------------------------------------------------------------------------
// Request payload types — one per route where the DO expects a body
// ---------------------------------------------------------------------------

/**
 * `keyVersion` on the counter and claim routes (C3e): the key version that
 * authenticated the tap. The mark and the claim are those of that version
 * alone. Omitted, a request is answered against the global mark and is
 * refused by a claim under any version.
 */

/** POST /check, POST /check-readonly */
export interface CheckReq {
  counterValue: number;
  keyVersion?: number;
}

/** POST /record-tap */
export interface RecordTapReq {
  counterValue: number;
  keyVersion?: number;
  bolt11?: string | null;
  amountMsat?: number | null;
  userAgent?: string | null;
  requestUrl?: string;
}

/** POST /record-read */
export interface RecordReadReq {
  counterValue: number | null;
  keyVersion?: number;
  userAgent?: string | null;
  requestUrl?: string;
}

/** POST /update-tap-status */
export interface UpdateTapStatusReq {
  counter: number;
  status: string;
  bolt11?: string | null;
  amountMsat?: number | null;
}

/** POST /find-settled-invoice — is there an earlier `completed` tap for this exact invoice? */
export interface FindSettledInvoiceReq {
  bolt11: string;
}

export interface FindSettledInvoiceRes {
  settled: boolean;
  /** the earliest completed tap carrying the invoice; null when not settled */
  counter: number | null;
}

/** POST /mark-transmitted — written before the payment request is sent (FAULT-FINDING-3) */
export interface MarkTransmittedReq {
  counter: number;
}

export interface MarkTransmittedRes {
  updated: boolean;
}

/** POST /claim-tap */
export interface ClaimTapReq {
  counter: number;
  keyVersion?: number;
  bolt11: string | null;
  amountMsat: number | null;
}

/**
 * POST /activate. `proves_new_keys` is sent by the activation paths that
 * saw the card authenticate with the newest issued keys (a step-1 tap or an
 * operator tap); the batch activate action, which has no such proof, omits it.
 */
export interface ActivateReq {
  active_version: number;
  proves_new_keys?: boolean;
}

/** POST /mark-pending */
export interface SetProvenanceReq {
  key_provenance: string | null;
  key_fingerprint: string | null;
  key_label: string | null;
}

/** POST /discover */
export interface DiscoverReq {
  key_provenance: string | null;
  key_fingerprint: string | null;
  key_label: string | null;
  active_version: number | null;
}

/** POST /set-k2 */
export interface SetK2Req {
  K2: string;
}

/** POST /debit */
export interface DebitReq {
  counter: number;
  amount: number;
  note: string;
  /** Operator page's per-submission idempotency key (FAULT-FINDING-2). */
  idempotencyKey?: string | null;
}

/** POST /credit */
export interface CreditReq {
  amount: number;
  note: string;
  /** Operator page's per-submission idempotency key (FAULT-FINDING-2). */
  idempotencyKey?: string | null;
}

/**
 * Answer of /credit and /debit. `idempotentReplay: true` marks a repeated
 * idempotency key that was absorbed: status and every result field are the
 * ORIGINAL operation's and nothing was applied a second time.
 */
export interface CardOpResult extends OpResult {
  idempotentReplay?: boolean;
}

/** POST /void */
export interface VoidReq {
  transactionId: number;
}

/** No body expected (e.g. /deliver-keys, /terminate, /request-wipe) */
export type EmptyReq = Record<string, never>;

// ---------------------------------------------------------------------------
// Response types for routes that don't reuse a core type
// ---------------------------------------------------------------------------

export interface RecordReadRes {
  recorded: boolean;
}

export interface UpdateTapStatusRes {
  updated: boolean;
}

export interface SimpleOkRes {
  ok: boolean;
}

export interface CardExportDataRow {
  [key: string]: unknown;
}

export interface CardExportData {
  version: number;
  exported_at: number;
  replay_state: CardExportDataRow | null;
  card_state: CardExportDataRow | null;
  card_config: CardExportDataRow | null;
  taps: CardExportDataRow[];
  transactions: CardExportDataRow[];
}

export interface ImportResult {
  restored: boolean;
  tables: {
    replay_state: number;
    card_state: number;
    card_config: number;
    taps: number;
    transactions: number;
  };
}

/** POST /deliver-keys returns CardStateRow plus the version */
export type DeliverKeysRes = CardStateRow & { version: number };

/** POST /k1-issue, POST /k1-verify (K1_FRESH, audit #13) — payloads live in ./types.js */

// ---------------------------------------------------------------------------
// Route map — the single source of truth for DO route contracts
// ---------------------------------------------------------------------------

export interface DoRouteMap {
  "/check":             { method: "POST"; req: CheckReq;         res: CounterCheckResult };
  "/check-readonly":    { method: "POST"; req: CheckReq;         res: CounterCheckResult };
  "/k1-issue":          { method: "POST"; req: K1IssuePayload;  res: K1ChallengeIssueResult };
  "/k1-verify":         { method: "POST"; req: K1VerifyPayload; res: K1ChallengeVerifyResult };
  "/record-tap":        { method: "POST"; req: RecordTapReq;     res: TapRecordResult };
  "/record-read":       { method: "POST"; req: RecordReadReq;    res: RecordReadRes };
  "/update-tap-status":    { method: "POST"; req: UpdateTapStatusReq;    res: UpdateTapStatusRes };
  "/mark-transmitted":     { method: "POST"; req: MarkTransmittedReq;    res: MarkTransmittedRes };
  "/find-settled-invoice": { method: "POST"; req: FindSettledInvoiceReq; res: FindSettledInvoiceRes };
  "/claim-tap":         { method: "POST"; req: ClaimTapReq;      res: ClaimTapResult };
  "/list-taps":         { method: "GET";  req: void;             res: ListTapsResult };
  "/analytics":         { method: "GET";  req: void;             res: AnalyticsResult };
  "/card-state":        { method: "GET";  req: void;             res: CardStateRow };
  "/deliver-keys":      { method: "POST"; req: EmptyReq;         res: DeliverKeysRes };
  "/activate":          { method: "POST"; req: ActivateReq;      res: CardStateRow };
  "/terminate":         { method: "POST"; req: EmptyReq;         res: CardStateRow };
  "/request-wipe":      { method: "POST"; req: EmptyReq;         res: CardStateRow };
  "/get-config":        { method: "GET";  req: void;             res: CardConfig | null };
  "/set-config":        { method: "POST"; req: Record<string, unknown>; res: SimpleOkRes };
  "/set-k2":            { method: "POST"; req: SetK2Req;         res: SimpleOkRes };
  "/debit":             { method: "POST"; req: DebitReq;         res: CardOpResult };
  "/credit":            { method: "POST"; req: CreditReq;        res: CardOpResult };
  "/void":              { method: "POST"; req: VoidReq;          res: VoidResult };
  "/balance":           { method: "GET";  req: void;             res: BalanceResult };
  "/transactions":      { method: "GET";  req: void;             res: ListTransactionsResult };
  "/mark-pending":      { method: "POST"; req: SetProvenanceReq; res: MarkPendingResult };
  "/discover":          { method: "POST"; req: DiscoverReq;      res: DiscoverResult };
  "/export-state":      { method: "GET";  req: void;              res: CardExportData };
  "/import-state":      { method: "POST"; req: CardExportData;     res: ImportResult };
}

// ---------------------------------------------------------------------------
// Derived helper types
// ---------------------------------------------------------------------------

/** Union of all DO route path literals */
export type DoRoutePath = keyof DoRouteMap;

/** Extract the request body type for a given route */
export type DoRequestBody<K extends DoRoutePath> = DoRouteMap[K]["req"];

/** Extract the response body type for a given route */
export type DoResponseBody<K extends DoRoutePath> = DoRouteMap[K]["res"];

/** POST routes only */
export type DoPostRoutes = {
  [K in DoRoutePath]: DoRouteMap[K]["method"] extends "POST" ? K : never;
}[DoRoutePath];

/** GET routes only */
export type DoGetRoutes = {
  [K in DoRoutePath]: DoRouteMap[K]["method"] extends "GET" ? K : never;
}[DoRoutePath];

/** Accepts base path or base path + query string (for GET routes) */
export type PathWithOptionalQuery<P extends string> = P | `${P}?${string}`;
