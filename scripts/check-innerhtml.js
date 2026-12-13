#!/usr/bin/env node
// Audit gate: fail if innerHTML usage in static/js/*.js exceeds baseline, or if a
// page rendered from handlers/, routes/ or templates/ carries an inline event
// handler or an inline script block.
// Run via: node scripts/check-innerhtml.js
//
// Purpose: prevent new XSS-unsafe innerHTML assignments from creeping into
// browser JS files. The current count is the baseline; any increase fails CI.
//
// Auto-discovers ALL .js files in static/js/ — no manual enumeration needed.
// New files are automatically audited with a baseline of 0.
//
// The page policy is `script-src 'self'` (index.ts): a browser refuses every
// inline `on...=` handler and every <script> block without a src, so such code
// is dead on arrival. Register listeners from a file in static/js and reference
// it with staticScript(). Only <script> tags WITHOUT a src are inline: a tag
// with src (staticScript(), pageShell's hashed tags) is the permitted form.

import { readdirSync, readFileSync } from "fs";
import { join, relative, resolve } from "path";
import { fileURLToPath } from "url";

const STATIC_JS_DIR = join(import.meta.dirname, "..", "static", "js");
const REPO_ROOT = join(import.meta.dirname, "..");

// Baseline: maximum allowed innerHTML occurrences per file.
// If you intentionally add a new innerHTML, update this map.
// Files NOT listed here default to baseline 0 (auto-caught).
const BASELINE = {
  // Hash-pinned vendored artifact (qrcodejs@1.0.0) — byte-for-byte from the
  // pinned upstream, innerHTML is its DOM fallback renderer. Do not edit the
  // file; do not raise this baseline for first-party code.
  "vendor-qrcodejs.js": 2,
  "bolt11-decode.js": 0,
  "menu-editor.js": 0,
  "card-audit.js": 0,
  "bulk-wipe.js": 0,
  "login.js": 0,
  "card-dashboard.js": 0,
  "debug.js": 0,
  "helpers.js": 0,
  "identity.js": 0,
  "wipe.js": 0,
  "pos.js": 0,
  "activate.js": 0,
  "analytics.js": 0,
  "card-actions.js": 0,
  "card-info.js": 0,
  "client-error.js": 0,
  "csrf.js": 0,
  "nfc.js": 0,
  "nfc-gate.js": 0,
  "programming.js": 0,
  "refund.js": 0,
  "topup.js": 0,
  "two-factor.js": 0,
};

// Directories whose .ts files render HTML.
const INLINE_SCRIPT_DIRS = ["handlers", "routes", "templates"];

// Remaining inline script blocks that still exist, per file. The count must stay
// exactly at this number: one more fails, and removing one fails until the
// entry is lowered. Do not add entries.
export const INLINE_SCRIPT_BASELINE = {
  // GET /sw-clear: unregisters service workers from an inline block. Left as it
  // was; see the C11 report for what it needs.
  "routes/static.ts": 1,
};

/**
 * One HTML opening tag: where its attributes end.
 * Quote-aware, so a ">" inside an attribute value does not end the tag.
 */
function findTagEnd(source, attrStart) {
  let quote = null;
  for (let i = attrStart; i < source.length; i += 1) {
    const ch = source[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

/**
 * Attribute names of one opening tag, in order. Values (quoted or not) are
 * skipped, so text inside a value such as title="press onclick=..." is not
 * mistaken for a handler.
 */
function attributeNames(attrText) {
  const names = [];
  const attrRe = /\s([^\s"'`=/<>$]+)(?:\s*=\s*("[^"]*"|'[^']*'|`[^`]*`|[^\s>]*))?/g;
  let m;
  while ((m = attrRe.exec(attrText)) !== null) {
    names.push(m[1]);
  }
  return names;
}

/**
 * Inline event handlers and inline script blocks in one source file.
 * @returns {Array<{ line: number, kind: "handler" | "script", name: string, tag: string }>}
 */
export function findInlineScripts(source) {
  const found = [];
  const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/g;
  let m;
  while ((m = tagRe.exec(source)) !== null) {
    const tag = m[1].toLowerCase();
    const tagEnd = findTagEnd(source, m.index + m[0].length);
    if (tagEnd === -1) break;
    const names = attributeNames(source.slice(m.index + m[0].length, tagEnd));
    const line = source.slice(0, m.index).split("\n").length;
    for (const name of names) {
      if (/^on[a-z]+$/i.test(name)) {
        found.push({ line, kind: "handler", name: name.toLowerCase(), tag });
      }
    }
    if (tag === "script" && !names.some((name) => name.toLowerCase() === "src")) {
      found.push({ line, kind: "script", name: "script", tag });
    }
    tagRe.lastIndex = tagEnd + 1;
  }
  return found;
}

function formatFinding(file, v) {
  return v.kind === "handler"
    ? `  ${file}:${v.line}: inline event handler "${v.name}" on <${v.tag}> — register the listener from a static script instead`
    : `  ${file}:${v.line}: inline <script> block — move the code into a file in static/js and reference it with staticScript()`;
}

/**
 * @param {{ files: Record<string, string>, baseline?: Record<string, number> }} args
 */
export function auditInlineScriptsFromMap({ files, baseline = INLINE_SCRIPT_BASELINE }) {
  const violations = [];
  const baselined = [];
  let total = 0;
  for (const file of Object.keys(files).sort()) {
    const content = files[file];
    if (typeof content !== "string") continue;
    const found = findInlineScripts(content);
    total += found.length;
    const allowed = baseline[file] ?? 0;
    if (found.length === allowed) {
      for (const v of found) baselined.push(formatFinding(file, v));
    } else if (found.length > allowed) {
      for (const v of found) violations.push(formatFinding(file, v));
      violations.push(`  ${file}: ${found.length} inline script(s) (allowed: ${allowed}) — NEW inline script detected!`);
    } else {
      violations.push(
        `  ${file}: ${found.length} inline script(s) (allowed: ${allowed}) — lower INLINE_SCRIPT_BASELINE in scripts/check-innerhtml.js`,
      );
    }
  }
  for (const file of Object.keys(baseline)) {
    if (!(file in files)) {
      violations.push(`  ${file}: listed in INLINE_SCRIPT_BASELINE but has no counterpart on disk — remove the entry`);
    }
  }
  return {
    ok: violations.length === 0,
    checkedFiles: Object.keys(files).length,
    total,
    violations,
    baselined,
  };
}

export function auditInlineScripts(options = {}) {
  const rootDir = options.rootDir ?? REPO_ROOT;
  const files = {};
  for (const dir of INLINE_SCRIPT_DIRS) {
    let entries;
    try {
      entries = readdirSync(join(rootDir, dir), { recursive: true, withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) continue;
      const rel = relative(rootDir, join(entry.parentPath ?? entry.path, entry.name));
      files[rel] = readFileSync(join(rootDir, rel), "utf8");
    }
  }
  return auditInlineScriptsFromMap({ files });
}

/**
 * @param {{ files: Record<string, string>, baseline?: Record<string, number> }} args
 */
export function auditInnerHtmlFromMap({ files, baseline = BASELINE }) {
  const violations = [];
  let totalCurrent = 0;
  let totalBaseline = 0;

  for (const file of Object.keys(baseline)) {
    if (!(file in files)) {
      violations.push(`  ${file}: listed in the baseline but missing from static/js — remove the entry`);
      totalBaseline += baseline[file];
    }
  }

  for (const file of Object.keys(files).sort()) {
    const content = files[file];
    // Count innerHTML occurrences (assignments and reads)
    const count = (content.match(/\.innerHTML/g) || []).length;
    totalCurrent += count;

    const fileBaseline = baseline[file] ?? 0;
    totalBaseline += fileBaseline;

    if (count > fileBaseline) {
      violations.push(`  ${file}: ${count} innerHTML (baseline: ${fileBaseline}) — NEW innerHTML detected!`);
    } else if (count < fileBaseline) {
      violations.push(
        `  ${file}: ${count} innerHTML (baseline: ${fileBaseline}) — baseline should be lowered. Update scripts/check-innerhtml.js`,
      );
    }

    // New file with innerHTML not in baseline
    if (!(file in baseline) && count > 0) {
      violations.push(`  ${file}: ${count} innerHTML — NEW FILE with innerHTML! Add to baseline in scripts/check-innerhtml.js`);
    }
  }

  return { ok: violations.length === 0, totalCurrent, totalBaseline, violations };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const jsFiles = {};
  for (const file of readdirSync(STATIC_JS_DIR).filter((f) => f.endsWith(".js"))) {
    jsFiles[file] = readFileSync(join(STATIC_JS_DIR, file), "utf8");
  }

  const innerHtml = auditInnerHtmlFromMap({ files: jsFiles });
  console.log(`innerHTML audit: ${innerHtml.totalCurrent} total (baseline: ${innerHtml.totalBaseline})`);

  const inline = auditInlineScripts();
  const inlineBaseline = Object.values(INLINE_SCRIPT_BASELINE).reduce((sum, n) => sum + n, 0);
  console.log(
    `inline script audit: ${inline.total} found in ${inline.checkedFiles} files under ${INLINE_SCRIPT_DIRS.join("/")} (allowed: ${inlineBaseline})`,
  );
  for (const line of inline.baselined) {
    console.log(`  allowed by baseline: ${line.trim()}`);
  }

  const violations = [...innerHtml.violations, ...inline.violations];
  if (violations.length > 0) {
    console.error("\nViolations:");
    for (const v of violations) {
      console.error(v);
    }
    console.error(
      "\nFix: either remove the innerHTML (preferred) or update the baseline in scripts/check-innerhtml.js",
    );
    console.error("Fix: move inline scripts into static/js and register listeners from there (staticScript())");
    process.exit(1);
  }

  console.log("OK — no new innerHTML detected.");
  process.exit(0);
}
