import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { renderBulkWipePage } from "../../templates/bulkWipePage.js";
import { renderDebugConsolePage } from "../../templates/debugConsolePage.js";
import { renderVirtualCardPage } from "../../templates/virtualCardPage.js";
import { TAILWIND_CSS_HASH } from "../../static/tailwind-css.js";

const TEMPLATES_DIR = new URL("../../templates/", import.meta.url);
const STATIC_JS_DIR = new URL("../../static/js/", import.meta.url);
// Tracked mirror of static/js (an unserved copy; see AGENTS.md, "Static assets"):
// scanned so a stale copy cannot ship a CDN loader unnoticed (E2 review F3).
const PUBLIC_STATIC_JS_DIR = new URL("../../public/static/js/", import.meta.url);

const EXTERNAL_SCRIPT_TAG_RE = /<script\b[^>]*\bsrc\s*=\s*["']\s*(?:https?:)?\/\//gi;
const CDN_HOST_RE = /\b(?:cdn\.jsdelivr\.net|cdn\.tailwindcss\.com|unpkg\.com|cdnjs\.cloudflare\.com)\b/gi;
const DYNAMIC_SCRIPT_RE = /createElement\s*\(\s*["']script["']\s*\)/gi;

describe("CSP script-src 'self' compliance: zero non-self script origins (OBS-5)", () => {
  it("no template file emits a <script> tag from a non-self origin", () => {
    const violations: string[] = [];
    for (const file of readdirSync(TEMPLATES_DIR).filter((f) => f.endsWith(".ts"))) {
      const content = readFileSync(new URL(file, TEMPLATES_DIR), "utf8");
      const matches = content.match(EXTERNAL_SCRIPT_TAG_RE);
      if (matches) {
        violations.push(`${file}: ${matches.join(", ")}`);
      }
      const cdnMatches = content.match(CDN_HOST_RE);
      if (cdnMatches) {
        violations.push(`${file} CDN host: ${cdnMatches.join(", ")}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it.each([
    ["static/js", STATIC_JS_DIR],
    ["public/static/js", PUBLIC_STATIC_JS_DIR],
  ])("no script in %s loads scripts from a third-party CDN or injects dynamic <script> tags", (_dir, jsDir) => {
    const violations: string[] = [];
    for (const file of readdirSync(jsDir).filter((f) => f.endsWith(".js"))) {
      const content = readFileSync(new URL(file, jsDir), "utf8");
      const cdnMatches = content.match(CDN_HOST_RE);
      if (cdnMatches) {
        violations.push(`${file} CDN host: ${cdnMatches.join(", ")}`);
      }
      const dynMatches = content.match(DYNAMIC_SCRIPT_RE);
      if (dynMatches) {
        violations.push(`${file} dynamic script tag: ${dynMatches.join(", ")}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("rendered bulk-wipe, debug, and virtual-card pages emit only same-origin scripts and local vendored libs", () => {
    const bulkHtml = renderBulkWipePage({
      baseUrl: "https://example.com",
      keyOptionsHtml: '<option value="00000000000000000000000000000001">Dev</option>',
    });
    expect(bulkHtml).not.toMatch(EXTERNAL_SCRIPT_TAG_RE);
    expect(bulkHtml).not.toMatch(CDN_HOST_RE);
    expect(bulkHtml).toContain("/static/js/vendor-qrcodejs.js");

    const debugHtml = renderDebugConsolePage({ host: "example.com", baseUrl: "https://example.com" });
    expect(debugHtml).not.toMatch(EXTERNAL_SCRIPT_TAG_RE);
    expect(debugHtml).not.toMatch(CDN_HOST_RE);
    expect(debugHtml).toContain("/static/js/vendor-aes-js.js");
    expect(debugHtml).toContain("/static/js/vendor-qrcodejs.js");

    const vcHtml = renderVirtualCardPage();
    expect(vcHtml).not.toMatch(EXTERNAL_SCRIPT_TAG_RE);
    expect(vcHtml).not.toMatch(CDN_HOST_RE);
    expect(vcHtml).toContain("/static/js/vendor-aes-js.js");

    const vcEmbedHtml = renderVirtualCardPage({ embed: true });
    expect(vcEmbedHtml).not.toMatch(EXTERNAL_SCRIPT_TAG_RE);
    expect(vcEmbedHtml).not.toMatch(CDN_HOST_RE);
    expect(vcEmbedHtml).toContain("/static/js/vendor-aes-js.js");
    expect(vcEmbedHtml).toContain("/static/css/tailwind.css");
    // routes/static.ts serves the stylesheet immutable for a year, so the URL
    // has to change with the content (E2 review F4).
    expect(vcEmbedHtml).toContain(`/static/css/tailwind.css?v=${TAILWIND_CSS_HASH}`);
  });
});
