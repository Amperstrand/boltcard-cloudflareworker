import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const STATIC_JS_DIR = new URL("../../static/js/", import.meta.url);

/** Pinned in static/js/VENDOR-README.md; do not update without re-vendoring. */
const PINNED: Array<[string, string]> = [
  ["vendor-aes-js.js", "579277f6e64049ff523b1fd6d6ce1bc9bd2b16b6253dac9862a02665e9bf103d"],
  ["vendor-qrcodejs.js", "c541ef06327885a8415bca8df6071e14189b4855336def4f36db54bde8484f36"],
];

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("vendored third-party scripts (supply-chain pins)", () => {
  it.each(PINNED)("%s is byte-identical to the sha256 pinned in VENDOR-README.md", async (file, pinned) => {
    const content = readFileSync(new URL(file, STATIC_JS_DIR), "utf8");
    expect(await sha256Hex(content)).toBe(pinned);
  });
});
