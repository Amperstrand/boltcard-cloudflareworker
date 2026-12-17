// The executable architecture rules (.dependency-cruiser.cjs): the one rule an
// independent review of #223 found bypassed.
//
// `utils/` is called a leaf layer, but `replayProtection.ts` is a barrel over
// the card domain, and four utils modules import it. A rule that does not count
// the barrel calls that layer a leaf when it is not one.
//
// This pins the rule's shape: the barrel counts, and the exemptions are the
// modules that import it today, by name, and nothing else. That the rule fires
// is seen with dependency-cruiser itself: once another utils module imports the
// barrel, `npm run lint:arch` fails with
// `utils-not-import-upward: utils/<module>.ts -> replayProtection.ts`.

import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const UTILS_DIR = path.join(REPO_ROOT, "utils");
const BARREL_IMPORT = /from\s+"\.\.\/replayProtection\.js"/;

interface Rule {
  name: string;
  severity: string;
  from: { path: string; pathNot?: string };
  to: { path: string };
}
interface CruiseConfig {
  forbidden: Rule[];
}

/** The CommonJS config, read the way the cruiser reads it: a plain object assigned to `module.exports`. */
function readConfig(): CruiseConfig {
  const text = readFileSync(path.join(REPO_ROOT, ".dependency-cruiser.cjs"), "utf8");
  const mod = { exports: {} as unknown };
  new Function("module", "exports", text)(mod, mod.exports);
  return mod.exports as CruiseConfig;
}

function utilsModulesImportingTheBarrel(): string[] {
  return readdirSync(UTILS_DIR)
    .filter((file) => file.endsWith(".ts"))
    .filter((file) => BARREL_IMPORT.test(readFileSync(path.join(UTILS_DIR, file), "utf8")))
    .map((file) => file.replace(/\.ts$/, ""))
    .sort();
}

describe("the utils leaf rule counts the replayProtection.ts barrel", () => {
  const rule = readConfig().forbidden.find((r) => r.name === "utils-not-import-upward");

  it("is an error-level rule over every module under utils/", () => {
    expect(rule?.severity).toBe("error");
    expect(rule?.from.path).toBe("^utils/");
  });

  it("counts the barrel as the layer utils may not import", () => {
    const forbidden = new RegExp(rule!.to.path);
    expect(forbidden.test("replayProtection.ts")).toBe(true);
    expect(forbidden.test("card/doFacade.ts")).toBe(true);
    expect(forbidden.test("utils/helper.ts")).toBe(false);
  });

  it("exempts by name exactly the utils modules that import the barrel today, and no other", () => {
    const exempt = /\^utils\/\(([^)]+)\)\\\.ts\$/.exec(rule!.from.pathNot ?? "");
    expect(exempt, "the exemption must name modules: ^utils/(a|b)\\.ts$").not.toBeNull();
    const named = (exempt?.[1] ?? "").split("|").sort();
    const importers = utilsModulesImportingTheBarrel();

    expect(importers.length).toBeGreaterThan(0);
    expect(named).toEqual(importers);
  });
});
