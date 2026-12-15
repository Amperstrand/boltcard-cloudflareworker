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

/**
 * `${jsString(` or `${safe(` written between the quotes of an HTML attribute value, whatever
 * comes before it in that value: the value is then a quoted JavaScript string, or raw HTML.
 * A browser reads the first back as empty; the second is not escaped.
 */
const BYPASS_INTERPOLATION = /\$\{\s*(?:safe\s*\(|jsString\s*\()/g;

/**
 * The attributes of a template source that carry such a value, as `<file> <attribute>`.
 * Read line by line: an interpolation is inside an attribute value when an `=` before it opens a
 * quoted value that is still open at the interpolation. An `=` inside a value (`/api?uid=`) is
 * passed over until the one that opens it is reached.
 */
function attributeBypassSites(file: string, source: string): string[] {
  const sites: string[] = [];
  for (const line of source.split("\n")) {
    for (const match of line.matchAll(BYPASS_INTERPOLATION)) {
      const before = line.slice(0, match.index);
      for (let equals = before.lastIndexOf("="); equals !== -1; equals = before.lastIndexOf("=", equals - 1)) {
        const quote = before[equals + 1];
        if (quote !== '"' && quote !== "'") continue;
        if (before.slice(equals + 2).includes(quote)) continue;
        const name = before.slice(0, equals).trimEnd().match(/[\w:-]+$/)?.[0] ?? "?";
        sites.push(`${file} ${name}`);
        break;
      }
    }
  }
  return sites;
}

const SPECIAL_URL = 'https://example.com/api?a=1&b="quoted"&c=<tag>';
const SPECIAL_ID = 'term&"quoted"<tag>';

describe("attribute bypass detector self-check", () => {
  it("finds a quoted JavaScript string or raw HTML inside an attribute value, wherever it starts", () => {
    const found = attributeBypassSites(
      "x.ts",
      [
        '<div data-a="${jsString(v)}">',
        "<div data-b='${jsString(v)}'>",
        '<div class="x" data-c="prefix ${ safe(v) }">',
        '<button data-d="go(${jsString(v)})">go</button>',
        // An `=` inside the value is not the one that opens it.
        '<a href="/api?uid=${jsString(uid)}">keys</a>',
        '<div data-e="x=y ${jsString(v)}">',
      ].join("\n"),
    );
    expect(found).toEqual([
      "x.ts data-a",
      "x.ts data-b",
      "x.ts data-c",
      "x.ts data-d",
      "x.ts href",
      "x.ts data-e",
    ]);
  }),

  it("leaves a JavaScript string or HTML outside an attribute alone", () => {
    const found = attributeBypassSites(
      "x.ts",
      [
        "const href = `${jsString(url)}`;",
        "const label = 'x ' + jsString(name);",
        'const html = safe(block) + "<p>" + text + "</p>";',
        "const value = `${a}` + `${jsString(b)}`.length;",
        'const same = left === right ? `${jsString(a)}` : "";',
        '<a href="/x">text ${jsString(name)}</a>',
      ].join("\n"),
    );
    expect(found).toEqual([]);
  });
});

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

  // The login page and the debug console were the last two (issue #157): their scripts call the
  // Worker at the address in the attribute, so they could carry it only once the dev tooling made
  // the local Worker name its own loopback address.
  it("loginPage round-trips data-api-host and data-default-endpoint containing &, \", and <", () => {
    const host = SPECIAL_URL;
    const defaultProgrammingEndpoint = `${SPECIAL_URL}&onExisting=UpdateVersion`;
    const html = renderLoginPage({ host, defaultProgrammingEndpoint });

    expect(readHtmlAttribute(html, "login-view", "data-api-host")).toBe(host);
    expect(readHtmlAttribute(html, "login-view", "data-default-endpoint")).toBe(defaultProgrammingEndpoint);
  });

  it("debugConsolePage round-trips data-base-url and data-host containing &, \", and <", () => {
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

  it("no template puts jsString() or safe() inside a quoted HTML attribute", () => {
    const templatesDir = path.resolve(import.meta.dirname, "..", "templates");
    const files = readdirSync(templatesDir).filter((f) => f.endsWith(".ts")).sort();
    const offenders: string[] = [];

    for (const file of files) {
      const content = readFileSync(path.join(templatesDir, file), "utf8");
      for (const line of content.split("\n")) {
        offenders.push(...attributeBypassSites(file, line));
      }
    }

    // A browser reads such an attribute back empty, or as raw HTML.
    expect(offenders.sort()).toEqual([]);
  });
});
