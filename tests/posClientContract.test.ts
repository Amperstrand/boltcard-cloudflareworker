import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as v from "valibot";
import { posChargeBodySchema } from "../utils/schemas.js";

// The POS terminal (static/js/pos.js) builds each charge line in the browser.
// The server validates the body with posChargeBodySchema and strips every key
// the schema does not declare. If the two sides disagree on a key's name, that
// field is lost silently (C3FR-8: the terminal sent "unitPrice", the schema
// declared "price"). This reads the terminal's source and runs what it sends
// through the real schema.

const TERMINAL = new URL("../static/js/pos.js", import.meta.url);

/** The keys the terminal puts on one charge line, read from its source. */
function lineKeysInTerminal(): string[] {
  const source = readFileSync(TERMINAL, "utf8");
  const body = /cart\.map\(function\(c\) \{ return \{([^}]*)\}; \}\)/.exec(source)?.[1];
  if (body === undefined) throw new Error("pos.js: the line the terminal builds for one cart entry was not found");
  return body
    .split(",")
    .map((part) => {
      const trimmed = part.trim();
      const match = /^([A-Za-z0-9_$]+):/.exec(trimmed);
      if (!match?.[1]) throw new Error(`pos.js: unrecognized cart line field "${trimmed}"`);
      return match[1];
    });
}

describe("the POS terminal and the server agree on what a charge line is", () => {
  it("sends the unit price under the name the schema declares", () => {
    expect(lineKeysInTerminal()).toEqual(["name", "qty", "price"]);
  });

  it("every key the terminal sends is declared by the schema, so none is dropped", () => {
    const keys = lineKeysInTerminal();
    expect(keys.length).toBeGreaterThan(0);
    const line = Object.fromEntries(keys.map((key) => [key, key === "name" ? "coffee" : 2]));
    const parsed = v.parse(posChargeBodySchema, { p: "00", c: "00", amount: 4, items: [line] });
    expect(parsed.items).toEqual([line]);
  });
});
