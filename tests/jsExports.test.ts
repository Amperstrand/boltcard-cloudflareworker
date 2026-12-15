import { describe, it, expect } from "vitest";
import { getStaticJsHash, getStaticJsHashes, serveStaticJs } from "../static/js/registry.js";
import { computeAssetHash } from "../scripts/sync-js-exports.mjs";
import {
  NFC_JS,
  NFC_GATE_JS,
  VIRTUAL_CARD_SIM_JS,
  VIRTUAL_CARD_WIDGET_JS,
  CLIENT_ERROR_JS,
  HELPERS_JS,
  CSRF_JS,
  CARD_DASHBOARD_JS,
  DEBUG_JS,
  LOGIN_JS,
  ACTIVATE_JS,
  ANALYTICS_JS,
  CARD_AUDIT_JS,
  MENU_EDITOR_JS,
  WIPE_JS,
  BULK_WIPE_JS,
  TWO_FACTOR_JS,
  BOLT11_DECODE_JS,
  POS_JS,
  TOPUP_JS,
  REFUND_JS,
  IDENTITY_JS,
} from "../static/js/exports.js";

const ALL_EXPORTS: [string, string][] = [
  ["nfc.js", NFC_JS],
  ["nfc-gate.js", NFC_GATE_JS],
  ["virtual-card-sim.js", VIRTUAL_CARD_SIM_JS],
  ["virtual-card-widget.js", VIRTUAL_CARD_WIDGET_JS],
  ["client-error.js", CLIENT_ERROR_JS],
  ["helpers.js", HELPERS_JS],
  ["csrf.js", CSRF_JS],
  ["card-dashboard.js", CARD_DASHBOARD_JS],
  ["debug.js", DEBUG_JS],
  ["login.js", LOGIN_JS],
  ["activate.js", ACTIVATE_JS],
  ["analytics.js", ANALYTICS_JS],
  ["card-audit.js", CARD_AUDIT_JS],
  ["menu-editor.js", MENU_EDITOR_JS],
  ["wipe.js", WIPE_JS],
  ["bulk-wipe.js", BULK_WIPE_JS],
  ["two-factor.js", TWO_FACTOR_JS],
  ["bolt11-decode.js", BOLT11_DECODE_JS],
  ["pos.js", POS_JS],
  ["topup.js", TOPUP_JS],
  ["refund.js", REFUND_JS],
  ["identity.js", IDENTITY_JS],
];

describe("JS exports parse validation", () => {
  it.each(ALL_EXPORTS)("%s round-trips as valid JavaScript", (_name, content) => {
    // If the template literal in exports.ts corrupts the content
    // (e.g., stripping backslashes from regex like /^http:\/\//),
    // new Function() will throw a SyntaxError.
    expect(() => new Function(content)).not.toThrow();
  });

  it("all exports are non-empty strings", () => {
    for (const [name, content] of ALL_EXPORTS) {
      expect(content.length, `${name} should be non-empty`).toBeGreaterThan(0);
    }
  });
});

describe("static JS registry content hashes", () => {
  it("every served static JS asset hash equals the SHA-256 prefix of its body and ETag", async () => {
    const hashes = getStaticJsHashes();
    const files = Object.keys(hashes);
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const hash = getStaticJsHash(file);
      expect(hash).toMatch(/^[0-9a-f]{12}$/);
      expect(hash).toBe(hashes[file]);

      const res = serveStaticJs(file, null, hash);
      expect(res.status).toBe(200);
      expect(res.headers.get("ETag")).toBe(`"${hash}"`);
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
      expect(serveStaticJs(file, null).headers.get("Cache-Control"), `${file} without a version`).toBe("public, max-age=0");

      const body = await res.text();
      expect(computeAssetHash(body)).toBe(hash);

      const notModified = serveStaticJs(file, `"${hash}"`);
      expect(notModified.status).toBe(304);
    }
  });

  it("rejects unknown files and Object.prototype property names", () => {
    expect(getStaticJsHash("nonexistent.js")).toBeUndefined();
    expect(getStaticJsHash("toString")).toBeUndefined();
    expect(getStaticJsHash("constructor")).toBeUndefined();
    expect(serveStaticJs("toString", null).status).toBe(404);
    expect(serveStaticJs("constructor", null).status).toBe(404);
  });
});
