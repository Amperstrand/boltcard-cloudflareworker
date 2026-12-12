export type FakeBehaviourKind =
  | "success"
  | "auth_failure"
  | "insufficient_funds"
  | "invalid_invoice"
  | "expired_invoice"
  | "payment_failure"
  | "delayed_settlement"
  | "network_error"
  | "duplicate_request"
  | "malformed_body"
  | "unknown_outcome"
  | "timeout";

export interface FakeBehaviourConfig {
  kind: FakeBehaviourKind;
  status?: number;
  code?: number;
  message?: string;
  reason?: string;
  delayMs?: number;
  maxWaitMs?: number;
  rawBody?: string;
  contentType?: string;
  headers?: Record<string, string>;
  balanceMsat?: number;
  minWithdrawable?: number;
  maxWithdrawable?: number;
  k1?: string;
  pr?: string;
  preimage?: string;
  paymentHash?: string;
  payStatus?: string;
  duplicateMode?: "idempotent_success" | "conflict_error";
  step?: "metadata" | "callback";
  redirectLocation?: string;
}

export type FakeBehaviour = FakeBehaviourKind | FakeBehaviourConfig;

export interface RecordedRequest {
  seq: number;
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  redirect?: string;
  hasSignal: boolean;
  aborted: boolean;
  behaviour: FakeBehaviourKind;
  responseStatus: number | null;
  error: string | null;
}

export interface FakeFetchService {
  fetch: typeof globalThis.fetch;
  readonly requests: readonly RecordedRequest[];
  setBehaviour(behaviour: FakeBehaviour): void;
  enqueueBehaviour(behaviour: FakeBehaviour): void;
  reset(): void;
}
