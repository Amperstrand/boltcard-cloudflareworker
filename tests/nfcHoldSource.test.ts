import { describe, test, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const STATIC_JS_DIR = path.resolve(process.cwd(), "static/js");
const ALLOWED_CONSTRUCTOR_FILES = new Set(["nfc.js", "exports.ts"]);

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
});
