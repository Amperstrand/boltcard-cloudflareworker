// The ecosystem documents cite the tree; this holds them to it. A citation
// of this repository names a file that exists and, with a line, a file long
// enough. (A citation of a sibling checkout reads `repo:path:line` and cannot
// be checked here: the checkouts are not part of the repository.)

import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { loadEcosystem } from "./ecosystem.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const DIRECTORY = "docs/engineering-campaign/ecosystem";
const DOCUMENTS = ["ECOSYSTEM-MAP.md", "USER-STORIES-ECOSYSTEM.md", "E2E-MATRIX.md"] as const;

const read = (doc: string): string => readFileSync(join(REPO_ROOT, DIRECTORY, doc), "utf8");
const readRepo = (path: string): string => readFileSync(join(REPO_ROOT, path), "utf8");
const exists = (path: string): boolean => existsSync(join(REPO_ROOT, path));

/** A citation of this repository in backticks: `path`, `path:line` or `path:line-line`. A citation that carries a label (`repo:path:line`, `handoff:file`) is not checked here. */
const CITATION = /`([A-Za-z0-9_.\-/]+\.[a-z]+)(?::(\d+)(?:-\d+)?)?`/g;
/** A relative markdown link on one line. */
const LINK = /\[[^\]\n]*\]\(([^)\s]+)\)/g;

function citedIn(doc: string): { path: string; line: number | null }[] {
  const found: { path: string; line: number | null }[] = [];
  for (const match of doc.matchAll(CITATION)) {
    const [, path, line] = match as unknown as [string, string, string | undefined];
    found.push({ path, line: line === undefined ? null : Number(line) });
  }
  return found;
}

describe("the ecosystem documents cite the tree", () => {
  it.each(DOCUMENTS)("%s: every in-repo citation names a file that exists and is long enough", (name) => {
    const doc = read(name);
    const citations = citedIn(doc);
    expect(citations.length).toBeGreaterThan(5);
    const missing = citations.filter(({ path }) => !exists(path)).map(({ path }) => `${path}: file not found`);
    const short = citations
      .filter(({ path, line }) => line !== null && exists(path) && readRepo(path).split("\n").length < line)
      .map(({ path, line }) => `${path}:${line}: the file is shorter`);
    expect([...missing, ...short]).toEqual([]);
  });

  it.each(DOCUMENTS)("%s: every relative link resolves", (name) => {
    const doc = read(name);
    const bad: string[] = [];
    for (const match of doc.matchAll(LINK)) {
      const target = (match[1] ?? "").split("#")[0] ?? "";
      if (target === "" || /^[a-z]+:/i.test(target)) continue;
      const path = normalize(join(dirname(join(DIRECTORY, name)), target));
      if (!exists(path)) bad.push(`${name}: ${target}: file not found`);
    }
    expect(bad).toEqual([]);
  });

  it("the matrix and the documents name only stories the stories document defines", () => {
    // A story is defined by a `### ECO-NN` heading or, for the stories with no executor, by a `**ECO-NN**` table row.
    const stories = new Set([...read("USER-STORIES-ECOSYSTEM.md").matchAll(/(?:^### |\*\*)(ECO-\d+)(?: |\*\*)/gm)].map((match) => match[1]!));
    expect(stories.size).toBeGreaterThanOrEqual(8);
    const known = new Set([...readRepo("docs/USER-STORIES.md").matchAll(/^### ([A-Z]+-\d+) /gm)].map((match) => match[1]!));
    for (const name of ["E2E-MATRIX.md", "ECOSYSTEM-MAP.md"]) {
      for (const match of read(name).matchAll(/\b(ECO-\d+)\b/g)) {
        expect(stories.has(match[1]!), `${name} names ${match[1]}, which USER-STORIES-ECOSYSTEM.md does not define`).toBe(true);
      }
    }
    for (const match of read("USER-STORIES-ECOSYSTEM.md").matchAll(/\b((?:OP|CH|IN|AU)-\d+)\b/g)) {
      expect(known.has(match[1]!), `the ecosystem stories cite ${match[1]}, which docs/USER-STORIES.md does not define`).toBe(true);
    }
  });

  it("every leg the documents cite is a leg of ecosystem.json, and the json is valid", () => {
    const file = loadEcosystem();
    const legs = new Set(file.legs.map((leg) => leg.id));
    expect(legs.size).toBe(3);
    for (const name of DOCUMENTS) {
      // A leg is cited by its id, as a word of its own. The same spelling opens file names of the browser
      // executor (`scripts/dev/ecosystem-browser.mjs`, `ci-ecosystem-browser.yml`) and its allow-list tier;
      // a token glued to a path or an identifier is not a leg.
      for (const match of read(name).matchAll(/(?<![A-Za-z0-9_./-])(ecosystem-[a-z-]+)(?![A-Za-z0-9_.-])/g)) {
        expect(legs.has(match[1]!), `${name} cites the leg ${match[1]}, which ecosystem.json does not define`).toBe(true);
      }
    }
  });
});
