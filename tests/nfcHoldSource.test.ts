import { describe, test, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const STATIC_JS_DIR = path.resolve(process.cwd(), "static/js");
const DOC_PATH = path.resolve(process.cwd(), "docs/nfc-reader-hold.md");
const ALLOWED_CONSTRUCTOR_FILES = new Set(["nfc.js", "exports.ts"]);

const DOCUMENTED_STATUS_TEXTS = [
  "NFC: held",
  "NFC: held, page hidden",
  "NFC: tap the page to start",
  "NFC: released",
  "NFC: released (hold off)",
  "NFC: refused (permission denied)",
  "NFC: unavailable",
  "NFC: lost (Retrying\u2026)",
  "NFC: lost \u2014 tap to resume",
];

function findNdefReaderConstructions(dir: string): Array<{ file: string; line: number; text: string }> {
  const hits: Array<{ file: string; line: number; text: string }> = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".js") && !entry.name.endsWith(".ts")) continue;
    if (ALLOWED_CONSTRUCTOR_FILES.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    const lines = fs.readFileSync(fullPath, "utf8").split("\n");
    lines.forEach((line, idx) => {
      if (/\bnew\s+(?:window\.)?NDEFReader\s*\(/.test(line)) {
        hits.push({ file: entry.name, line: idx + 1, text: line.trim() });
      }
    });
  }
  return hits;
}

describe("NFC single-reader ownership", () => {
  test("no file under static/js/ other than nfc.js constructs NDEFReader", () => {
    const violations = findNdefReaderConstructions(STATIC_JS_DIR);
    expect(violations).toEqual([]);
  });

  test("nfc.js constructs NDEFReader", () => {
    const nfcSrc = fs.readFileSync(path.join(STATIC_JS_DIR, "nfc.js"), "utf8");
    expect(/\bnew\s+NDEFReader\s*\(/.test(nfcSrc)).toBe(true);
  });

  test("nfc.js does not abort on pagehide or beforeunload", () => {
    const nfcSrc = fs.readFileSync(path.join(STATIC_JS_DIR, "nfc.js"), "utf8");
    expect(nfcSrc).not.toMatch(/addEventListener\s*\(\s*['"]pagehide['"]/);
    expect(nfcSrc).not.toMatch(/addEventListener\s*\(\s*['"]beforeunload['"]/);
  });

  test("docs/nfc-reader-hold.md lists every documented hold status text", () => {
    const doc = fs.readFileSync(DOC_PATH, "utf8");
    for (const statusText of DOCUMENTED_STATUS_TEXTS) {
      expect(doc, `missing status text in docs/nfc-reader-hold.md: ${statusText}`).toContain(statusText);
    }
  });
});
