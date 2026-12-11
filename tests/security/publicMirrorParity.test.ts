import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { TAILWIND_CSS } from "../../static/tailwind-css.js";
import { BOLT_ICON_SVG, MANIFEST_JSON } from "../../static/pwa-assets.js";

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

// The mirror also holds the three non-script assets a restored [assets] binding
// would serve in place of the Worker routes. They must be what the Worker serves.
// Icon and manifest are compared without trailing whitespace: the constants are
// built in code and the files end with a newline.
describe("the mirrored stylesheet, icon and manifest are the ones the Worker serves (E2b review, L2)", () => {
  it("the mirrored stylesheet equals the stylesheet constant", () => {
    const mirrored = readFileSync(new URL("../css/tailwind.css", MIRROR_DIR), "utf8");
    expect(mirrored).toBe(TAILWIND_CSS);
  });

  it("the mirrored icon and manifest equal the served constants", () => {
    const icon = readFileSync(new URL("../icons/bolt.svg", MIRROR_DIR), "utf8");
    const manifest = readFileSync(new URL("../manifest.webmanifest", MIRROR_DIR), "utf8");
    expect(icon.trimEnd()).toBe(BOLT_ICON_SVG.trimEnd());
    expect(manifest.trimEnd()).toBe(MANIFEST_JSON.trimEnd());
  });
});
