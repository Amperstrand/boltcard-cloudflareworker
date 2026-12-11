import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";

const SOURCE_DIR = new URL("../../static/js/", import.meta.url);
const MIRROR_DIR = new URL("../../public/static/js/", import.meta.url);

function listFiles(dir: URL): string[] {
  return readdirSync(dir).filter((f) => f.endsWith(".js")).sort();
}

// AGENTS.md documents a Wrangler [assets] binding that would serve public/ from
// the CDN. Nothing serves the mirror today, but the day the binding is
// restored it must not ship code that differs from the audited source.
describe("public/static/js mirrors static/js byte for byte (E2 review F3)", () => {
  it("every mirrored script is byte-identical to its static/js counterpart", () => {
    const sourceFiles = readdirSync(SOURCE_DIR);
    const mismatches: string[] = [];
    for (const file of listFiles(MIRROR_DIR)) {
      if (!sourceFiles.includes(file)) {
        mismatches.push(`${file}: no counterpart in static/js`);
      } else if (readFileSync(new URL(file, MIRROR_DIR), "utf8") !== readFileSync(new URL(file, SOURCE_DIR), "utf8")) {
        mismatches.push(`${file}: differs from static/js`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("every script in static/js is mirrored", () => {
    const mirrorFiles = readdirSync(MIRROR_DIR);
    const missing = listFiles(SOURCE_DIR).filter((file) => !mirrorFiles.includes(file));
    expect(missing).toEqual([]);
  });
});
