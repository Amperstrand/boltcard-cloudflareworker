import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../index.js";
import { getStaticJsHash, getStaticJsHashes } from "../static/js/registry.js";
import { getStaticScriptCacheKey, staticJsUrl, staticScript } from "../utils/rawTemplate.js";
import { renderTailwindPage } from "../templates/pageShell.js";
import { auditStaticScripts } from "../scripts/check-static-script.js";
import { makePageEnv } from "./testHelpers.js";

const ORIGIN = "https://example.com";
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PRODUCER_DIRS = ["templates", "handlers", "routes"] as const;
const RAW_ADDRESS = /\bsrc[ \t]*=[ \t]*(?:(["'`])\/static\/js\/|\/static\/js\/)/;
const KEY_HELPER = /\bgetStaticScriptCacheKey\(/;
const SCRIPT_TAG = /<script\s+src="(\/static\/js\/[^"]+)"/g;
const ADDRESS_FORM = /^\/static\/js\/([a-z0-9-]+\.js)\?v=([0-9a-f]{12})$/;

function sourcesOf(dir: string): Array<{ file: string; content: string }> {
  const path = join(REPO, dir);
  return readdirSync(path)
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map((name) => ({ file: `${dir}/${name}`, content: readFileSync(join(path, name), "utf8") }));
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
  it("no template, handler or route spells a script's address or a script's key itself", () => {
    let count = 0;
    for (const dir of PRODUCER_DIRS) {
      for (const { file, content } of sourcesOf(dir)) {
        count++;
        expect(RAW_ADDRESS.test(content), `${file} spells a /static/js/ address`).toBe(false);
        expect(KEY_HELPER.test(content), `${file} reads a script's key itself`).toBe(false);
      }
    }
    expect(count).toBeGreaterThan(30);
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
      for (const dir of ["templates", "handlers", "routes", "static/js", "scripts"]) {
        mkdirSync(join(root, dir), { recursive: true });
      }
      writeFileSync(join(root, "templates", "shell.ts"), 'export const a = `${staticScript("nfc.js")}`;\n');
      writeFileSync(join(root, "handlers", "samplePage.ts"), 'export const b = `<script src="/static/js/helpers.js?v=1"></script>`;\n');
      writeFileSync(join(root, "routes", "sampleStatic.ts"), 'export const c = `<script src="/static/js/nfc.js"></script>`;\n');
      writeFileSync(join(root, "static", "js", "registry.ts"), 'const X = { "nfc.js": { content: A, hash: B }, "helpers.js": { content: C, hash: D } };\n');
      writeFileSync(join(root, "scripts", "sync-js-exports.mjs"), 'const F = ["nfc.js", "helpers.js"];\n');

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
