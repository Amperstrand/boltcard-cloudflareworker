import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../index.js";
import { getStaticJsHash, getStaticJsHashes } from "../static/js/registry.js";
import { getStaticScriptCacheKey, staticJsUrl, staticScript } from "../utils/rawTemplate.js";
import { renderTailwindPage } from "../templates/pageShell.js";
import { auditStaticScripts, NON_PRODUCER_DIRS, PRODUCER_SOURCES } from "../scripts/check-static-script.js";
import { makePageEnv } from "./testHelpers.js";

const ORIGIN = "https://example.com";
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** The one place that spells a script's address and reads its key. */
const HELPER_FILE = "utils/rawTemplate.ts";
/** Files of the repository root that stand in for the root entry of the list in the planted audit. */
const ROOT_FILES = ["index.ts", "replayProtection.ts"];
const RAW_ADDRESS = /\bsrc[ \t]*=[ \t]*(?:(["'`])\/static\/js\/|\/static\/js\/)/;
const KEY_HELPER = /\bgetStaticScriptCacheKey\(/;
const SCRIPT_TAG = /<script\s+src="(\/static\/js\/[^"]+)"/g;
const ADDRESS_FORM = /^\/static\/js\/([a-z0-9-]+\.js)\?v=([0-9a-f]{12})$/;

function sourcesOf(source: { dir?: string; rootFiles?: boolean }): Array<{ file: string; content: string }> {
  if (source.rootFiles) {
    return readdirSync(REPO)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".d.ts") && !name.endsWith(".config.ts"))
      .sort()
      .map((name) => ({ file: name, content: readFileSync(join(REPO, name), "utf8") }));
  }
  const path = join(REPO, source.dir!);
  return readdirSync(path)
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map((name) => ({ file: `${source.dir}/${name}`, content: readFileSync(join(path, name), "utf8") }));
}

/** A repository root for the audit: every source of the list present, and what `planted` returns written into it. */
function auditRoot(planted: (path: string) => string | null): string {
  const root = mkdtempSync(join(tmpdir(), "boltcard-static-script-audit-"));
  for (const source of PRODUCER_SOURCES) {
    if (source.rootFiles) {
      for (const file of ROOT_FILES) {
        const content = planted(file);
        if (content !== null) writeFileSync(join(root, file), content);
      }
      continue;
    }
    mkdirSync(join(root, source.dir!), { recursive: true });
    const content = planted(source.dir!);
    if (content !== null) writeFileSync(join(root, source.dir!, "planted.ts"), content);
  }
  for (const dir of ["static/js", "scripts"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "static", "js", "registry.ts"), 'const X = { "nfc.js": { content: A, hash: B }, "helpers.js": { content: C, hash: D } };\n');
  writeFileSync(join(root, "scripts", "sync-js-exports.mjs"), 'const F = ["nfc.js", "helpers.js",];\n');
  return root;
}

function scriptAddresses(html: string): string[] {
  return [...html.matchAll(SCRIPT_TAG)].map((match) => match[1]!);
}

async function page(path: string): Promise<string> {
  const res = await worker.fetch(new Request(ORIGIN + path), makePageEnv(), {} as ExecutionContext);
  expect(res.status, path).toBe(200);
  return res.text();
}

describe("one helper spells every page script's address (issue #170)", () => {
  it("no source that can produce a page spells a script's address, and none but the helper reads a script's key itself", () => {
    let count = 0;
    for (const source of PRODUCER_SOURCES) {
      for (const { file, content } of sourcesOf(source)) {
        count++;
        expect(RAW_ADDRESS.test(content), `${file} spells a /static/js/ address`).toBe(false);
        if (file !== HELPER_FILE) expect(KEY_HELPER.test(content), `${file} reads a script's key itself`).toBe(false);
      }
    }
    expect(count).toBeGreaterThan(30);
  });

  it("the list names every directory that holds Worker TypeScript, or says why it produces no page (issue #196)", () => {
    const listed = new Set(PRODUCER_SOURCES.flatMap((source) => (source.dir ? [source.dir] : [])));
    for (const dir of listed) expect(NON_PRODUCER_DIRS, `${dir} is both a producer and not one`).not.toHaveProperty(dir);
    expect(PRODUCER_SOURCES.filter((source) => source.rootFiles).length, "the root entry reads index.ts").toBe(1);
    expect(sourcesOf({ rootFiles: true }).map((source) => source.file)).toContain("index.ts");

    const unlisted: string[] = [];
    for (const entry of readdirSync(REPO, { withFileTypes: true })) {
      if (!entry.isDirectory() || listed.has(entry.name) || entry.name in NON_PRODUCER_DIRS || entry.name === "node_modules") continue;
      if (readdirSync(join(REPO, entry.name)).some((name) => name.endsWith(".ts"))) unlisted.push(entry.name);
    }
    expect(unlisted, "a directory with TypeScript that is on neither list").toEqual([]);
  });

  it("the audit reads every source of the list, and refuses a hand-built address wherever it is written (issue #196)", () => {
    const root = auditRoot(() => '<script src="/static/js/nfc.js"></script>\n');
    try {
      const result = auditStaticScripts({ rootDir: root });
      expect(result.ok).toBe(false);
      for (const source of PRODUCER_SOURCES) {
        for (const file of source.rootFiles ? ROOT_FILES : [`${source.dir}/planted.ts`]) {
          expect(result.violations.some((v: string) => v.includes(`${file}:1:`) && v.includes("nfc.js")), `${file} is read`).toBe(true);
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the audit passes a source that goes through the helper in every directory of the list", () => {
    const root = auditRoot(() => 'export const a = `${staticScript("nfc.js")}`;\n');
    try {
      expect(auditStaticScripts({ rootDir: root }).ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the audit refuses a stylesheet address under another version in every directory of the list but routes/", () => {
    const root = auditRoot(() => '<link rel="stylesheet" href="/static/css/tailwind.css?v=1">\n');
    try {
      const result = auditStaticScripts({ rootDir: root });
      expect(result.ok).toBe(false);
      for (const source of PRODUCER_SOURCES.filter((entry) => entry.stylesheet)) {
        for (const file of source.rootFiles ? ROOT_FILES : [`${source.dir}/planted.ts`]) {
          expect(result.violations.some((v: string) => v.includes(`${file}:1:`) && v.includes("tailwind.css")), `${file} is checked`).toBe(true);
        }
      }
      expect(result.violations.some((v: string) => v.includes("routes/planted.ts"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the helper is the only place that spells the address, and takes the version from the registry", () => {
    const rawTemplate = readFileSync(join(REPO, "utils", "rawTemplate.ts"), "utf8");
    expect(rawTemplate).toContain("`/static/js/${filename}?v=${encodeURIComponent(getStaticScriptCacheKey(filename))}`");
    expect(rawTemplate).toContain("getStaticJsHash(filename)");

    for (const [file, hash] of Object.entries(getStaticJsHashes())) {
      expect(staticJsUrl(file), file).toBe(`/static/js/${file}?v=${hash}`);
      expect(ADDRESS_FORM.test(staticJsUrl(file)), file).toBe(true);
      expect(getStaticScriptCacheKey(file), file).toBe(getStaticJsHash(file));
    }
  });

  it("the helper refuses a file the registry does not serve", () => {
    for (const file of ["unknown-asset.js", "constructor", "toString", "", "nfc.js?v=1", "NFC.JS", "../registry.ts"]) {
      expect(() => staticJsUrl(file), file).toThrow(/Unregistered static JS asset/);
      expect(() => staticScript(file), file).toThrow(/Unregistered static JS asset/);
    }
  });

  it("staticScript offers the two load orders a page uses and nothing else", () => {
    const url = staticJsUrl("client-error.js");
    expect(staticScript("client-error.js").html).toBe(`<script src="${url}" defer></script>`);
    expect(staticScript("client-error.js", {}).html).toBe(`<script src="${url}" defer></script>`);
    expect(staticScript("client-error.js", { defer: true }).html).toBe(`<script src="${url}" defer></script>`);
    expect(staticScript("client-error.js", { defer: false }).html).toBe(`<script src="${url}"></script>`);
  });

  it("every script address on a rendered page is one the helper produces", async () => {
    const shell = renderTailwindPage({ title: "addresses", content: "<p>body</p>", csrf: true });
    const pages: Array<[string, Promise<string>]> = [
      ["pageShell", Promise.resolve(shell)],
      ["/login", page("/login")],
      ["/card", page("/card")],
      ["/debug", page("/debug")],
      ["/nfc-uid", page("/nfc-uid")],
      ["/credential", page("/credential")],
    ];
    for (const [name, html] of pages) {
      const addresses = scriptAddresses(await html);
      expect(addresses.length, name).toBeGreaterThan(1);
      for (const address of addresses) {
        const match = ADDRESS_FORM.exec(address);
        expect(match, `${name}: ${address}`).not.toBeNull();
        expect(address, name).toBe(staticJsUrl(match![1]!));
      }
    }
    expect(scriptAddresses(shell)).toContain(staticJsUrl("csrf.js"));
  });

  it("the audit reads routes/ beside templates/ and handlers/", () => {
    const root = mkdtempSync(join(tmpdir(), "boltcard-static-script-audit-"));
    try {
      for (const dir of [...PRODUCER_SOURCES.flatMap((source) => (source.dir ? [source.dir] : [])), "static/js", "scripts"]) {
        mkdirSync(join(root, dir), { recursive: true });
      }
      writeFileSync(join(root, "templates", "shell.ts"), 'export const a = `${staticScript("nfc.js")}`;\n');
      writeFileSync(join(root, "handlers", "samplePage.ts"), 'export const b = `<script src="/static/js/helpers.js?v=1"></script>`;\n');
      writeFileSync(join(root, "routes", "sampleStatic.ts"), 'export const c = `<script src="/static/js/nfc.js"></script>`;\n');
      writeFileSync(join(root, "static", "js", "registry.ts"), 'const X = { "nfc.js": { content: A, hash: B }, "helpers.js": { content: C, hash: D } };\n');
      writeFileSync(join(root, "scripts", "sync-js-exports.mjs"), 'const F = ["nfc.js", "helpers.js",];\n');

      const result = auditStaticScripts({ rootDir: root });
      expect(result.ok).toBe(false);
      expect(result.violations.some((v: string) => v.includes("samplePage.ts:1:") && v.includes("helpers.js"))).toBe(true);
      expect(result.violations.some((v: string) => v.includes("sampleStatic.ts:1:") && v.includes("nfc.js"))).toBe(true);
      expect(result.violations.some((v: string) => v.includes("shell.ts"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a script with new content gets a new address, and only that script does (issue #170)", () => {
  async function loginPageAddresses(): Promise<Record<string, string>> {
    const { default: freshWorker } = await import("../index.js");
    const res = await freshWorker.fetch(new Request(`${ORIGIN}/login`), makePageEnv(), {} as ExecutionContext);
    expect(res.status).toBe(200);
    const addresses: Record<string, string> = {};
    for (const address of scriptAddresses(await res.text())) {
      const match = ADDRESS_FORM.exec(address)!;
      addresses[match[1]!] = address;
    }
    return addresses;
  }

  it("renders login.js under a new address after its content changes, and no other script under a new one", async () => {
    const before = await loginPageAddresses();
    expect(Object.keys(before).length).toBeGreaterThan(5);
    expect(before["login.js"]).toBe(staticJsUrl("login.js"));

    const changedHash = "abc123def456";
    vi.doMock("../static/js/exports.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../static/js/exports.js")>();
      return { ...actual, LOGIN_JS: `${actual.LOGIN_JS}\n// changed`, LOGIN_JS_HASH: changedHash };
    });
    try {
      vi.resetModules();
      const after = await loginPageAddresses();
      expect(after["login.js"]).toBe(`/static/js/login.js?v=${changedHash}`);
      expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
      for (const file of Object.keys(before)) {
        if (file !== "login.js") expect(after[file], file).toBe(before[file]);
      }
    } finally {
      vi.doUnmock("../static/js/exports.js");
      vi.resetModules();
    }
  });
});
