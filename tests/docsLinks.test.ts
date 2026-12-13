// The link checker of the agent-facing documents, as a unit test: a relative link
// whose target was renamed or deleted fails the unit tier instead of going stale.
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The documents whose relative links this test holds to the tree. */
export const DOCUMENTS: readonly string[] = [
  "AGENTS.md",
  "README.md",
  "docs/README.md",
  "docs/ARCHITECTURE.md",
  "docs/USER-STORIES.md",
  "docs/DESIGN.md",
  "docs/BOLTY-RS-INTEROP.md",
  "docs/card-lifecycle-design.md",
  "docs/boltcard-protocol.md",
];

// [text](target) on one line; a target may carry a title after a space.
const LINK = /\[[^\]\n]*\]\(([^)\n]+)\)/g;
// Left alone: another site, a mail address, a protocol-relative URL, an anchor on this page.
const EXTERNAL = /^(?:https?|mailto|ftp|irc|ircs|wss?):|^\/\/|^#/i;

interface DocLink {
  doc: string;
  docLine: number;
  target: string;
}

type Exists = (path: string) => boolean;

const existsInRepo: Exists = (path) => existsSync(join(REPO_ROOT, path));

const readDoc = (doc: string): string => readFileSync(join(REPO_ROOT, doc), "utf8");

/** Every link in the document that is outside a fenced code block. */
export function linksIn(doc: string, text: string): DocLink[] {
  const found: DocLink[] = [];
  const lines = text.split("\n");
  let fenced = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trimStart().startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    for (const match of line.matchAll(LINK)) {
      found.push({ doc, docLine: i + 1, target: match[1]! });
    }
  }
  return found;
}

/** The file a link names, relative to the repository root; null when the link leaves the tree or stays on the page. */
export function relativeTarget(doc: string, raw: string): string | null {
  const trimmed = raw.trim();
  const first = trimmed.startsWith("<") ? (/^<([^>]*)>/.exec(trimmed)?.[1] ?? "") : (trimmed.split(/\s+/)[0] ?? "");
  if (first === "" || EXTERNAL.test(first)) return null;
  let path = first;
  try {
    path = decodeURIComponent(path);
  } catch {
    // A malformed escape is checked as written.
  }
  return normalize(join(dirname(doc), path.split(/[?#]/)[0] ?? ""));
}

/** Problems with the relative links of the documents, one line each; empty when all resolve. */
export function checkLinks(sources: Readonly<Record<string, string>>, exists: Exists): string[] {
  const bad: string[] = [];
  for (const [doc, text] of Object.entries(sources)) {
    for (const link of linksIn(doc, text)) {
      const path = relativeTarget(doc, link.target);
      if (path !== null && !exists(path)) {
        bad.push(`${doc}:${link.docLine}: ${link.target}: file not found`);
      }
    }
  }
  return bad;
}

describe("Relative links of the agent-facing documents", () => {
  it("every relative link resolves to a file in the tree", () => {
    const sources = Object.fromEntries(DOCUMENTS.map((doc): [string, string] => [doc, readDoc(doc)]));
    expect(checkLinks(sources, existsInRepo)).toEqual([]);
  });

  it("the checker reads the documents' links, not an empty set", () => {
    const links = DOCUMENTS.flatMap((doc) => linksIn(doc, readDoc(doc)));
    const relative = links.filter((link) => relativeTarget(link.doc, link.target) !== null);
    // Three of the seven documents link only to other sites today; they are held so that a relative
    // link is checked from the day it is added.
    expect(new Set(relative.map((link) => link.doc)).size).toBeGreaterThanOrEqual(4);
    expect(relative.length).toBeGreaterThan(100);
    const architectureTargets = new Set(
      relative.filter((link) => link.doc === "docs/ARCHITECTURE.md").map((link) => relativeTarget(link.doc, link.target)),
    );
    expect(architectureTargets.size).toBeGreaterThan(10);
  });

  it("a missing file is reported with its document and line", () => {
    expect(checkLinks({ "docs/a.md": "see [gone](gone.md)\n" }, () => false)).toEqual(["docs/a.md:1: gone.md: file not found"]);
  });

  it("another site, a mail address, an anchor and a link in a fenced code block are not held to the tree", () => {
    const doc = ["x [site](https://example.com/a) [mail](mailto:a@b.c) [part](#part) [old](//host/p.md)", "```md", "[in a fence](nowhere.md)", "```"].join("\n");
    expect(checkLinks({ "docs/a.md": doc }, () => false)).toEqual([]);
  });

  it("a relative link resolves against its document's directory, with anchor and query dropped", () => {
    const seen: string[] = [];
    const doc = "x [a](b/c.md#anchor) [d](../e.md?q=1) [f](<g h.md>)";
    expect(checkLinks({ "docs/a.md": doc }, (path) => (seen.push(path), true))).toEqual([]);
    expect(seen).toEqual([join("docs", "b", "c.md"), "e.md", join("docs", "g h.md")]);
  });

  it("the defect this test exists for: a renamed document fails the tier", () => {
    const onDisk = readDoc("docs/README.md");
    const renamed = onDisk.replace("](LOCAL-DEVELOPMENT.md)", "](gone.md)");
    expect(renamed).not.toBe(onDisk);
    expect(checkLinks({ "docs/README.md": renamed }, existsInRepo)).toEqual([
      expect.stringMatching(/^docs\/README\.md:\d+: gone\.md: file not found$/),
    ]);
  });
});
