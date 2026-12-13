import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { renderActivatePage } from "../templates/activatePage.js";
import { renderMenuEditorPage } from "../templates/menuEditorPage.js";
import { renderLoginPage } from "../templates/loginPage.js";
import { renderDebugConsolePage } from "../templates/debugConsolePage.js";
import { renderWipePage } from "../templates/wipePage.js";
import { renderBulkWipePage } from "../templates/bulkWipePage.js";
import { renderTwoFactorLandingPage } from "../templates/twoFactorPage.js";

const HTML_DECODE: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&#x27;": "'",
  "&apos;": "'",
};

function decodeHtmlEntities(raw: string): string {
  return raw.replace(/&(amp|lt|gt|quot|#39|#x27|apos);/gi, (match) => HTML_DECODE[match.toLowerCase()] ?? match);
}

function parseTagAttributesById(html: string, elementId: string): Map<string, string> {
  const marker = `id="${elementId}"`;
  const idIdx = html.indexOf(marker);
  if (idIdx === -1) {
    throw new Error(`Element with ${marker} not found`);
  }
  const tagStart = html.lastIndexOf("<", idIdx);
  if (tagStart === -1) {
    throw new Error(`Opening tag for ${marker} not found`);
  }

  let i = tagStart + 1;
  while (i < html.length && !/[\s/>]/.test(html[i]!)) i++;

  const attrs = new Map<string, string>();
  while (i < html.length) {
    while (i < html.length && /\s/.test(html[i]!)) i++;
    if (i >= html.length || html[i] === ">") break;
    if (html[i] === "/" && html[i + 1] === ">") break;

    const nameStart = i;
    while (i < html.length && !/[\s=/>]/.test(html[i]!)) i++;
    const name = html.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }

    while (i < html.length && /\s/.test(html[i]!)) i++;
    let value = "";
    if (html[i] === "=") {
      i++;
      while (i < html.length && /\s/.test(html[i]!)) i++;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        i++;
        const valStart = i;
        while (i < html.length && html[i] !== quote) i++;
        value = decodeHtmlEntities(html.slice(valStart, i));
        if (i < html.length) i++;
      } else {
        const valStart = i;
        while (i < html.length && !/[\s>]/.test(html[i]!)) i++;
        value = decodeHtmlEntities(html.slice(valStart, i));
      }
    }

    if (!attrs.has(name)) {
      attrs.set(name, value);
    }
  }
  return attrs;
}

function readHtmlAttribute(html: string, elementId: string, attrName: string): string | undefined {
  return parseTagAttributesById(html, elementId).get(attrName.toLowerCase());
}

/** An attribute value that is a quoted JavaScript string or is marked as safe HTML instead of escaped. */
const ATTRIBUTE_BYPASS = /(\S+)="\$\{\s*(?:safe\s*\(|jsString\s*\()/g;

/**
 * The attributes that still carry a quoted JavaScript string, and are left that way on purpose.
 * Once the attribute carries the address, the page script calls the Worker at the address the
 * Worker sees in `request.url`. Under the repository's dev tooling (`wrangler dev` without
 * `--host`) that address is the production route host, which points a developer's browser at
 * production and turned the six `/login` browser cases red when these two templates were fixed
 * alone. They go together with the dev tooling change that makes the local Worker name its own
 * loopback address (issue #152).
 */
const DEFERRED_ATTRIBUTE_SITES = [
  "loginPage.ts data-api-host",
  "loginPage.ts data-default-endpoint",
  "debugConsolePage.ts data-base-url",
  "debugConsolePage.ts data-host",
];

const SPECIAL_URL = 'https://example.com/api?a=1&b="quoted"&c=<tag>';
const SPECIAL_ID = 'term&"quoted"<tag>';

describe("HTML attribute parser self-check", () => {
  it("reads a double-quoted JS string inside an HTML attribute as empty, matching browsers", () => {
    const broken = '<div id="x" data-api-url=""https://example.com""></div>';
    expect(readHtmlAttribute(broken, "x", "data-api-url")).toBe("");
  });

  it("decodes HTML entities in a single pass without double-decoding", () => {
    const valid = '<div id="x" data-v="a&amp;quot;b&quot;&lt;c&gt;&amp;d&#39;e"></div>';
    expect(readHtmlAttribute(valid, "x", "data-v")).toBe('a&quot;b"<c>&d\'e');
  });
});

describe("template HTML data-* attribute round-tripping (issue #152)", () => {
  it("activatePage round-trips data-api-url, data-program-url, and data-reset-url containing &, \", and <", () => {
    const apiUrl = `${SPECIAL_URL}&kind=api`;
    const programUrl = `${SPECIAL_URL}&kind=program`;
    const resetUrl = `${SPECIAL_URL}&kind=reset`;
    const html = renderActivatePage({
      apiUrl,
      programDeepLink: `boltcard://program?url=${encodeURIComponent(programUrl)}`,
      resetDeepLink: `boltcard://reset?url=${encodeURIComponent(resetUrl)}`,
      programUrl,
      resetUrl,
    });

    expect(readHtmlAttribute(html, "activate-config", "data-api-url")).toBe(apiUrl);
    expect(readHtmlAttribute(html, "activate-config", "data-program-url")).toBe(programUrl);
    expect(readHtmlAttribute(html, "activate-config", "data-reset-url")).toBe(resetUrl);
  });

  it("menuEditorPage round-trips data-terminal-id containing &, \", and < when items is empty", () => {
    const html = renderMenuEditorPage({
      host: "https://example.com",
      terminalId: SPECIAL_ID,
      menu: { items: [] },
    });

    expect(readHtmlAttribute(html, "menu-editor-config", "data-terminal-id")).toBe(SPECIAL_ID);
    expect(JSON.parse(readHtmlAttribute(html, "menu-editor-config", "data-items")!)).toEqual([]);
  });

  it("menuEditorPage round-trips data-terminal-id and data-items containing &, \", and <", () => {
    const items = [
      { name: 'Coffee "Special" & <Tea>', price: 50 },
      { name: "Plain & Simple", price: 25 },
    ];
    const html = renderMenuEditorPage({
      host: "https://example.com",
      terminalId: SPECIAL_ID,
      menu: { items },
    });

    expect(readHtmlAttribute(html, "menu-editor-config", "data-terminal-id")).toBe(SPECIAL_ID);
    const decodedItems = readHtmlAttribute(html, "menu-editor-config", "data-items");
    expect(decodedItems).toBeDefined();
    expect(JSON.parse(decodedItems!)).toEqual(items);
  });

  // Known defect, left in place on purpose (see DEFERRED_ATTRIBUTE_SITES). The test passes while the
  // attribute still reads back empty and fails on the day the template is fixed, which is when the
  // marker must go.
  it.fails("loginPage round-trips data-api-host and data-default-endpoint containing &, \", and <", () => {
    const host = SPECIAL_URL;
    const defaultProgrammingEndpoint = `${SPECIAL_URL}&onExisting=UpdateVersion`;
    const html = renderLoginPage({ host, defaultProgrammingEndpoint });

    expect(readHtmlAttribute(html, "login-view", "data-api-host")).toBe(host);
    expect(readHtmlAttribute(html, "login-view", "data-default-endpoint")).toBe(defaultProgrammingEndpoint);
  });

  it.fails("debugConsolePage round-trips data-base-url and data-host containing &, \", and <", () => {
    const baseUrl = `${SPECIAL_URL}&role=base`;
    const host = `${SPECIAL_URL}&role=host`;
    const html = renderDebugConsolePage({ host, baseUrl });

    expect(readHtmlAttribute(html, "debug-root", "data-base-url")).toBe(baseUrl);
    expect(readHtmlAttribute(html, "debug-root", "data-host")).toBe(host);
  });

  it("wipePage round-trips data-base-url and data-reset-api-url containing &, \", and <", () => {
    const baseUrl = `${SPECIAL_URL}&role=base`;
    const resetApiUrl = `${SPECIAL_URL}&onExisting=KeepVersion`;
    const html = renderWipePage({ baseUrl, resetApiUrl });

    expect(readHtmlAttribute(html, "wipe-root", "data-base-url")).toBe(baseUrl);
    expect(readHtmlAttribute(html, "wipe-root", "data-reset-api-url")).toBe(resetApiUrl);
  });

  it("bulkWipePage round-trips data-base-url containing &, \", and <", () => {
    const html = renderBulkWipePage({
      baseUrl: SPECIAL_URL,
      keyOptionsHtml: '<option value="deadbeef">deadbeef</option>',
    });

    expect(readHtmlAttribute(html, "bulk-wipe-root", "data-base-url")).toBe(SPECIAL_URL);
  });

  it("twoFactorPage round-trips data-base-url containing &, \", and <", () => {
    const html = renderTwoFactorLandingPage(SPECIAL_URL);

    expect(readHtmlAttribute(html, "twofa-landing-root", "data-base-url")).toBe(SPECIAL_URL);
  });

  it("no template puts jsString() or safe() directly inside a double-quoted HTML attribute, beyond the deferred sites", () => {
    const templatesDir = path.resolve(import.meta.dirname, "..", "templates");
    const files = readdirSync(templatesDir).filter((f) => f.endsWith(".ts")).sort();
    const offenders: string[] = [];

    for (const file of files) {
      const content = readFileSync(path.join(templatesDir, file), "utf8");
      for (const line of content.split("\n")) {
        for (const match of line.matchAll(ATTRIBUTE_BYPASS)) offenders.push(`${file} ${match[1]}`);
      }
    }

    // The deferred sites have to be exactly the known ones: a new one fails, and a fixed one
    // fails until it is taken off the list.
    expect(offenders.sort()).toEqual([...DEFERRED_ATTRIBUTE_SITES].sort());
  });
});
