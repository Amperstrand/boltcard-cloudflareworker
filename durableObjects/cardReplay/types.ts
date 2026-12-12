/**
 * `keyVersion` (C3e): the key version that authenticated the tap. With it,
 * the counter mark and the claim are those of that version alone. Without
 * it, a request is answered against the global mark and is refused by a
 * claim under any version; its claim is filed under the card's current one.
 */
export interface CheckCounterPayload {
  counterValue: number;
  keyVersion?: number;
}

export interface RecordTapPayload {
  counterValue: number;
  keyVersion?: number;
  bolt11: string;
  amountMsat: number;
  userAgent: string;
  requestUrl: string;
}

export interface RecordReadPayload {
  counterValue: number;
  keyVersion?: number;
  userAgent: string;
  requestUrl: string;
}

/** POST /k1-issue (K1_FRESH, audit #13) */
export interface K1IssuePayload {
  counterValue: number;
  /** opportunistic cleanup age in seconds; 0/undefined skips cleanup */
  maxAgeSec?: number;
}

/** POST /k1-verify (K1_FRESH, audit #13) */
export interface K1VerifyPayload {
  k1: string;
  counterValue: number;
  /** Go default 60 (lnurlw_request_timeout_sec); challenge older than this is expired */
  ttlSeconds?: number;
}

export interface ClaimTapPayload {
  counter: number;
  status: string;
  bolt11: string;
  amountMsat: number;
}

/** POST /find-settled-invoice (B3 duplicate debit): the invoice to look up. */
export interface FindSettledInvoicePayload {
  bolt11?: unknown;
}

export interface ClaimTapNoBolt11Payload {
  counter: number;
  keyVersion?: number;
  bolt11: string;
  amountMsat: number;
}

export interface SetK2Payload {
  K2: string;
}

export interface CreditPayload {
  amount: number;
  note: string;
  /** Operator page's per-submission idempotency key (FAULT-FINDING-2). */
  idempotencyKey?: string | null;
}

export interface DebitPayload {
  counter: number;
  amount: number;
  note: string;
  /** Operator page's per-submission idempotency key (FAULT-FINDING-2). */
  idempotencyKey?: string | null;
}

export interface SetProvenancePayload {
  key_provenance: string;
  key_fingerprint: string;
  key_label: string;
}

export interface DiscoverPayload {
  key_provenance: string;
  key_fingerprint: string;
  key_label: string;
  active_version: number;
}

export interface DoCardStateRow {
  state?: string;
  latest_issued_version?: number;
  active_version?: number | null;
  activated_at?: number | null;
  terminated_at?: number | null;
  keys_delivered_at?: number | null;
  wipe_keys_fetched_at?: number | null;
  key_provenance?: string | null;
  key_fingerprint?: string | null;
  key_label?: string | null;
  first_seen_at?: number | null;
  balance?: number;
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}
