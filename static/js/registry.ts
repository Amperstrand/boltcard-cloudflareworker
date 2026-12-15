import {
  VENDOR_AES_JS_JS, VENDOR_AES_JS_JS_HASH,
  VENDOR_QRCODEJS_JS, VENDOR_QRCODEJS_JS_HASH,
  NFC_JS, NFC_JS_HASH,
  NFC_GATE_JS, NFC_GATE_JS_HASH,
  TAP_INPUT_JS, TAP_INPUT_JS_HASH,
  VIRTUAL_CARD_SIM_JS, VIRTUAL_CARD_SIM_JS_HASH,
  VIRTUAL_CARD_WIDGET_JS, VIRTUAL_CARD_WIDGET_JS_HASH,
  CLIENT_ERROR_JS, CLIENT_ERROR_JS_HASH,
  HELPERS_JS, HELPERS_JS_HASH,
  CARD_INFO_JS, CARD_INFO_JS_HASH,
  CARD_ACTIONS_JS, CARD_ACTIONS_JS_HASH,
  PROGRAMMING_JS, PROGRAMMING_JS_HASH,
  CSRF_JS, CSRF_JS_HASH,
  CARD_DASHBOARD_JS, CARD_DASHBOARD_JS_HASH,
  DEBUG_JS, DEBUG_JS_HASH,
  LOGIN_JS, LOGIN_JS_HASH,
  ACTIVATE_JS, ACTIVATE_JS_HASH,
  ANALYTICS_JS, ANALYTICS_JS_HASH,
  CARD_AUDIT_JS, CARD_AUDIT_JS_HASH,
  MENU_EDITOR_JS, MENU_EDITOR_JS_HASH,
  WIPE_JS, WIPE_JS_HASH,
  BULK_WIPE_JS, BULK_WIPE_JS_HASH,
  TWO_FACTOR_JS, TWO_FACTOR_JS_HASH,
  BOLT11_DECODE_JS, BOLT11_DECODE_JS_HASH,
  POS_JS, POS_JS_HASH,
  TOPUP_JS, TOPUP_JS_HASH,
  REFUND_JS, REFUND_JS_HASH,
  RECONCILIATION_JS, RECONCILIATION_JS_HASH,
  VOID_JS, VOID_JS_HASH,
  IDENTITY_JS, IDENTITY_JS_HASH,
  SW_REGISTER_JS, SW_REGISTER_JS_HASH,
  HEALTH_JS, HEALTH_JS_HASH,
  CREDENTIAL_JS, CREDENTIAL_JS_HASH,
  NOSTR_PAIRING_JS, NOSTR_PAIRING_JS_HASH,
  VERIFY_JS, VERIFY_JS_HASH,
  SHIFT_REPORT_JS, SHIFT_REPORT_JS_HASH,
  NFC_UID_JS, NFC_UID_JS_HASH,
  TEST_ERROR_JS, TEST_ERROR_JS_HASH,
} from "./exports.js";
import { errorResponse } from "../../utils/responses.js";

interface StaticFileEntry {
  content: string;
  hash: string;
}

const STATIC_JS_FILES: Record<string, StaticFileEntry> = {
  "vendor-aes-js.js": { content: VENDOR_AES_JS_JS, hash: VENDOR_AES_JS_JS_HASH },
  "vendor-qrcodejs.js": { content: VENDOR_QRCODEJS_JS, hash: VENDOR_QRCODEJS_JS_HASH },
  "nfc.js": { content: NFC_JS, hash: NFC_JS_HASH },
  "nfc-gate.js": { content: NFC_GATE_JS, hash: NFC_GATE_JS_HASH },
  "tap-input.js": { content: TAP_INPUT_JS, hash: TAP_INPUT_JS_HASH },
  "virtual-card-sim.js": { content: VIRTUAL_CARD_SIM_JS, hash: VIRTUAL_CARD_SIM_JS_HASH },
  "virtual-card-widget.js": { content: VIRTUAL_CARD_WIDGET_JS, hash: VIRTUAL_CARD_WIDGET_JS_HASH },
  "client-error.js": { content: CLIENT_ERROR_JS, hash: CLIENT_ERROR_JS_HASH },
  "helpers.js": { content: HELPERS_JS, hash: HELPERS_JS_HASH },
  "card-info.js": { content: CARD_INFO_JS, hash: CARD_INFO_JS_HASH },
  "card-actions.js": { content: CARD_ACTIONS_JS, hash: CARD_ACTIONS_JS_HASH },
  "programming.js": { content: PROGRAMMING_JS, hash: PROGRAMMING_JS_HASH },
  "csrf.js": { content: CSRF_JS, hash: CSRF_JS_HASH },
  "debug.js": { content: DEBUG_JS, hash: DEBUG_JS_HASH },
  "card-dashboard.js": { content: CARD_DASHBOARD_JS, hash: CARD_DASHBOARD_JS_HASH },
  "login.js": { content: LOGIN_JS, hash: LOGIN_JS_HASH },
  "activate.js": { content: ACTIVATE_JS, hash: ACTIVATE_JS_HASH },
  "analytics.js": { content: ANALYTICS_JS, hash: ANALYTICS_JS_HASH },
  "card-audit.js": { content: CARD_AUDIT_JS, hash: CARD_AUDIT_JS_HASH },
  "menu-editor.js": { content: MENU_EDITOR_JS, hash: MENU_EDITOR_JS_HASH },
  "wipe.js": { content: WIPE_JS, hash: WIPE_JS_HASH },
  "bulk-wipe.js": { content: BULK_WIPE_JS, hash: BULK_WIPE_JS_HASH },
  "two-factor.js": { content: TWO_FACTOR_JS, hash: TWO_FACTOR_JS_HASH },
  "bolt11-decode.js": { content: BOLT11_DECODE_JS, hash: BOLT11_DECODE_JS_HASH },
  "pos.js": { content: POS_JS, hash: POS_JS_HASH },
  "topup.js": { content: TOPUP_JS, hash: TOPUP_JS_HASH },
  "refund.js": { content: REFUND_JS, hash: REFUND_JS_HASH },
  "reconciliation.js": { content: RECONCILIATION_JS, hash: RECONCILIATION_JS_HASH },
  "void.js": { content: VOID_JS, hash: VOID_JS_HASH },
  "identity.js": { content: IDENTITY_JS, hash: IDENTITY_JS_HASH },
  "sw-register.js": { content: SW_REGISTER_JS, hash: SW_REGISTER_JS_HASH },
  "health.js": { content: HEALTH_JS, hash: HEALTH_JS_HASH },
  "credential.js": { content: CREDENTIAL_JS, hash: CREDENTIAL_JS_HASH },
  "nostr-pairing.js": { content: NOSTR_PAIRING_JS, hash: NOSTR_PAIRING_JS_HASH },
  "verify.js": { content: VERIFY_JS, hash: VERIFY_JS_HASH },
  "shift-report.js": { content: SHIFT_REPORT_JS, hash: SHIFT_REPORT_JS_HASH },
  "nfc-uid.js": { content: NFC_UID_JS, hash: NFC_UID_JS_HASH },
  "test-error.js": { content: TEST_ERROR_JS, hash: TEST_ERROR_JS_HASH },
};

export function getStaticJsHash(file: string): string | undefined {
  if (!Object.hasOwn(STATIC_JS_FILES, file)) return undefined;
  return STATIC_JS_FILES[file]!.hash;
}

export function getStaticJsHashes(): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const [file, entry] of Object.entries(STATIC_JS_FILES)) {
    hashes[file] = entry.hash;
  }
  return hashes;
}

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const REVALIDATE_CACHE_CONTROL = "public, max-age=0";

export function serveStaticJs(
  file: string | undefined,
  ifNoneMatch: string | null,
  version: string | null = null,
): Response {
  if (!file || !Object.hasOwn(STATIC_JS_FILES, file)) return errorResponse("Not found", 404);

  const entry = STATIC_JS_FILES[file]!;
  const etag = `"${entry.hash}"`;
  const cacheControl = version === entry.hash ? IMMUTABLE_CACHE_CONTROL : REVALIDATE_CACHE_CONTROL;

  if (ifNoneMatch === etag) {
    return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": cacheControl } });
  }

  return new Response(entry.content, {
    headers: {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": cacheControl,
      ETag: etag,
    },
  });
}
