export const DEFAULT_PULL_PAYMENT_ID = "fUDXsnySxvb5LYZ1bSLiWzLjVuT";
export const DEFAULT_FALLBACK_HOST = "https://boltcardpoc.psbt.me";
export const DEFAULT_TAP_LIMIT = 50;
export const DEFAULT_TXN_LIMIT = 50;
export const RECEIPT_TXN_LOOKUP_LIMIT = 200;
export const BATCH_MAX_CARDS = 100;
export const HISTORY_LIMIT = 25;
export const VERSION_SCAN_RANGE = 10;
export const MAX_ISSUER_CANDIDATES = 50;
export const KV_LIST_LIMIT = 100;
export const CARD_INDEX_TTL = 90 * 24 * 60 * 60; // 90 days — matches audit log TTL
export const AUDIT_LOG_TTL = 90 * 24 * 60 * 60;
export const SHIFT_SUMMARY_TTL = 90 * 24 * 60 * 60; // 90 days
export const CARD_AUDIT_DEFAULT_LIMIT = 50;
export const CARD_AUDIT_MAX_LIMIT = 500;
export const AUDIT_LIST_DEFAULT_LIMIT = 50;
/** How many further pages the audit reader lists when a page reads no event and the listing goes on. */
export const AUDIT_LIST_EMPTY_PAGE_STEPS = 3;
/** The newest audit events a page shows as its recent activity, and what the search for them may spend: listings, keys per listing. */
export const AUDIT_NEWEST_LIMIT = 10;
export const AUDIT_NEWEST_MAX_LISTINGS = 40;
export const AUDIT_NEWEST_PAGE_SIZE = 1000;
export const REQUEST_ID_LENGTH = 8;
export const FETCH_TIMEOUT_MS = 10000;
export const CLN_REST_PAY_PATH = "/v1/pay";

export const WITHDRAW_MIN_MSAT = 1000;
export const WITHDRAW_MAX_MSAT_FAKWALLET = 1000000;
export const MAX_BALANCE = 2147483647; // 2^31 - 1, prevents Number precision loss

export const LOGIN_RATE_LIMIT_REQUESTS = 5;
export const LOGIN_RATE_LIMIT_WINDOW = 900;

export const TAP_RATE_LIMIT_REQUESTS = 30;
export const TAP_RATE_LIMIT_WINDOW = 60;

export const OPERATOR_SESSION_MAX_AGE = 12 * 60 * 60;
export const OPERATOR_CSRF_MAX_AGE = 12 * 60 * 60;

export const OTP_DOMAIN_TAG_HOTP = "2d003f80";
export const OTP_DOMAIN_TAG_TOTP = "2d003f81";

export const CARD_STATE = {
  NEW: "new",
  PENDING: "pending",
  DISCOVERED: "discovered",
  KEYS_DELIVERED: "keys_delivered",
  ACTIVE: "active",
  WIPE_REQUESTED: "wipe_requested",
  TERMINATED: "terminated",
  LEGACY: "legacy",
} as const;

export type CardState = (typeof CARD_STATE)[keyof typeof CARD_STATE];

export function isCardUsable(state: string): boolean { return state === CARD_STATE.ACTIVE || state === CARD_STATE.DISCOVERED; }
export function isCardTerminated(state: string): boolean { return state === CARD_STATE.TERMINATED; }
export function canAutoActivate(state: string): boolean { return state === CARD_STATE.KEYS_DELIVERED; }
export function isCardNew(state: string): boolean { return state === CARD_STATE.NEW || state === CARD_STATE.LEGACY; }
export function canTransact(state: string): boolean { return isCardUsable(state) || canAutoActivate(state); }
/** Allow-list: the states in which a card may start and settle an LNURL withdrawal. */
export function canWithdraw(state: string): boolean {
  return isCardUsable(state) || canAutoActivate(state) || state === CARD_STATE.PENDING || isCardNew(state);
}

export const UID_VALIDATION_MSG = "Invalid UID: must be exactly 14 hex characters";
export const CASHU_OPERATOR_REFUSAL = "This card uses Cashu settlement. Use the card tap withdraw flow instead of operator-initiated charges.";
export const MISSING_PARAMS_MSG = "Missing required parameters: p and c are required";

export const KEY_PROVENANCE = {
  UNKNOWN: "unknown",
  PUBLIC_ISSUER: "public_issuer",
  ENV_ISSUER: "env_issuer",
  PERCARD: "percard",
  USER_PROVISIONED: "user_provisioned",
} as const;

export type KeyProvenance = (typeof KEY_PROVENANCE)[keyof typeof KEY_PROVENANCE];

export const PAYMENT_METHOD = {
  FAKEWALLET: "fakewallet",
  CLNREST: "clnrest",
  PROXY: "proxy",
  LNURLPAY: "lnurlpay",
  TWOFACTOR: "twofactor",
  CASHU: "cashu",
} as const;

export type PaymentMethod = (typeof PAYMENT_METHOD)[keyof typeof PAYMENT_METHOD];
