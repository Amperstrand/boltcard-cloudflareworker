// The citation checker of docs/USER-STORIES.md, as a unit test: a cited test file
// that disappears, a renamed test title, a browser spec missing from testMatch or
// a missing describe block fails the unit tier instead of going stale.
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DOC = "docs/USER-STORIES.md";

// `path` — "title", optionally followed by (in "describe block").
const CITE = /`([^`]+)` — "([^"]+)"(?: \(in "([^"]+)"\))?/g;
const TITLE = /^\s*(?:it|test)(?:\.\w+)*\(\s*(['"`])(.*)\1/;
const FAULT = /^\s*title:\s*(["'])(.*)\1/;

interface Citation {
  docLine: number;
  path: string;
  title: string;
  block: string | undefined;
}

interface Source {
  exists: boolean;
  lines: string[];
}

type ReadSource = (path: string) => Source;

const readFromDisk: ReadSource = (path) => {
  const abs = join(REPO_ROOT, path);
  return existsSync(abs) ? { exists: true, lines: readFileSync(abs, "utf8").split("\n") } : { exists: false, lines: [] };
};

/** Every citation in the document that is outside a fenced code block. */
export function citationsIn(doc: string): Citation[] {
  const found: Citation[] = [];
  const lines = doc.split("\n");
  let fenced = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trimStart().startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    for (const match of line.matchAll(CITE)) {
      found.push({ docLine: i + 1, path: match[1]!, title: match[2]!, block: match[3] });
    }
  }
  return found;
}

/** Problems with the citations of a document, one line each; empty when all resolve. */
export function checkCitations(doc: string, readSource: ReadSource, testMatch: ReadonlySet<string>): string[] {
  const bad: string[] = [];
  for (const cite of citationsIn(doc)) {
    const at = `${DOC}:${cite.docLine}`;
    const source = readSource(cite.path);
    if (!source.exists) {
      bad.push(`${at}: ${cite.path}: file not found`);
      continue;
    }
    const titles = new Set<string>();
    for (const line of source.lines) {
      const m = TITLE.exec(line) || (cite.path.includes(".fault.") ? FAULT.exec(line) : null);
      if (m) titles.add(m[2]!);
    }
    if (!titles.has(cite.title)) {
      bad.push(`${at}: ${cite.path}: no test titled "${cite.title}"`);
    } else if (cite.path.startsWith("tests/e2e/") && !testMatch.has(basename(cite.path))) {
      bad.push(`${at}: ${cite.path}: not in testMatch`);
    } else if (cite.block && !source.lines.some((l) => l.trim() === `describe("${cite.block}", () => {`)) {
      bad.push(`${at}: ${cite.path}: no describe "${cite.block}"`);
    }
  }
  return bad;
}

function testMatchFromConfig(): Set<string> {
  const config = readFileSync(join(REPO_ROOT, "playwright.config.ts"), "utf8");
  return new Set(Array.from(config.matchAll(/"([a-z0-9-]+\.spec\.ts)"/g), (m) => m[1]!));
}

describe("citations of docs/USER-STORIES.md", () => {
  const doc = readFileSync(join(REPO_ROOT, DOC), "utf8");
  const testMatch = testMatchFromConfig();

  it("every cited test exists under exactly the cited title, in the testMatch list and describe block when cited", () => {
    expect(checkCitations(doc, readFromDisk, testMatch)).toEqual([]);
  });

  it("the checker sees the document's citations, not an empty set", () => {
    const citations = citationsIn(doc);
    // A story with a proof cites at least one test; 60 keeps a broken pattern from passing on nothing.
    expect(citations.length).toBeGreaterThan(60);
    expect(new Set(citations.map((c) => c.path)).size).toBeGreaterThan(10);
    expect(citations.some((c) => c.path.startsWith("tests/e2e/"))).toBe(true);
    expect(citations.some((c) => c.block !== undefined)).toBe(true);
  });

  it("a renamed title, a missing file, a spec outside testMatch and a missing describe block are each reported", () => {
    const real = readFromDisk;
    const renamed = checkCitations(
      '`tests/auditLog.test.ts` — "returns sorted audit events (oldest first)"',
      real,
      testMatch,
    );
    expect(renamed).toEqual([`${DOC}:1: tests/auditLog.test.ts: no test titled "returns sorted audit events (oldest first)"`]);

    const missing = checkCitations('`tests/gone.test.ts` — "anything"', () => ({ exists: false, lines: [] }), testMatch);
    expect(missing).toEqual([`${DOC}:1: tests/gone.test.ts: file not found`]);

    const cite = '`tests/e2e/shift-report.spec.ts` — "clicking Print / Save PDF calls window.print with no CSP violation"';
    expect(checkCitations(cite, real, new Set())).toEqual([`${DOC}:1: tests/e2e/shift-report.spec.ts: not in testMatch`]);
    expect(checkCitations(cite, real, testMatch)).toEqual([]);

    const inBlock = '`tests/integration/audit-and-shift-reports.test.ts` — "redirects unauthenticated requests to /operator/login" (in "GET /operator/audit/export")';
    expect(checkCitations(inBlock, real, testMatch)).toEqual([]);
    const wrongBlock = inBlock.replace("GET /operator/audit/export", "GET /nowhere");
    expect(checkCitations(wrongBlock, real, testMatch)).toEqual([
      `${DOC}:1: tests/integration/audit-and-shift-reports.test.ts: no describe "GET /nowhere"`,
    ]);
  });

  it("citations inside a fenced code block are examples, not citations", () => {
    const fenced = ["```sh", 'grep -c "`tests/x.test.ts` — "not a citation"`', "```"].join("\n");
    expect(citationsIn(fenced)).toEqual([]);
    expect(citationsIn('`tests/x.test.ts` — "not a citation"' + "\n" + fenced)).toHaveLength(1);
  });

  it("the defect this test exists for: a characterization title that no longer exists fails the tier", () => {
    const stale = doc.replace(
      "exports a card's recorded financial actions as JSON without a limit",
      "exports a card's recorded financial actions as JSON (limit within the KV list maximum)",
    );
    expect(stale).not.toBe(doc);
    const problems = checkCitations(stale, readFromDisk, testMatch);
    expect(problems).toEqual([
      expect.stringContaining(`no test titled "exports a card's recorded financial actions as JSON (limit within the KV list maximum)"`),
    ]);
  });
});
