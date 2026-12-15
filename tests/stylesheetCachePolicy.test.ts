import { describe, it, expect } from "vitest";
import worker from "../index.js";
import { TAILWIND_CSS, TAILWIND_CSS_HASH } from "../static/tailwind-css.js";
import { getStaticJsHash } from "../static/js/registry.js";
import { serveTailwindCss } from "../static/stylesheet.js";
import { makePageEnv } from "./testHelpers.js";

const ORIGIN = "https://example.com";
const IMMUTABLE = "public, max-age=31536000, immutable";
const REVALIDATE = "public, max-age=0";
const SHEET = "/static/css/tailwind.css";
const CONTENT_TYPE = "text/css; charset=utf-8";

function request(path: string, method = "GET", headers: Record<string, string> = {}): Promise<Response> {
  return worker.fetch(new Request(ORIGIN + path, { method, headers }), makePageEnv(), {} as ExecutionContext);
}

describe("serveTailwindCss: immutable only under the address that carries the hash of what is served (issue #197)", () => {
  const scriptHash = getStaticJsHash("nfc.js")!;

  it("serves the versioned address immutable, with the hash as its ETag and the stylesheet's content type", async () => {
    const res = serveTailwindCss(null, TAILWIND_CSS_HASH);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe(IMMUTABLE);
    expect(res.headers.get("ETag")).toBe(`"${TAILWIND_CSS_HASH}"`);
    expect(res.headers.get("Content-Type")).toBe(CONTENT_TYPE);
    expect(await res.text()).toBe(TAILWIND_CSS);
  });

  it("serves an address that names no version to be revalidated on every load", () => {
    for (const version of [undefined, null]) {
      const res = serveTailwindCss(null, version);
      expect(res.status, String(version)).toBe(200);
      expect(res.headers.get("Cache-Control"), String(version)).toBe(REVALIDATE);
      expect(res.headers.get("ETag"), String(version)).toBe(`"${TAILWIND_CSS_HASH}"`);
    }
  });

  it("serves an address whose version is not the hash of what is served to be revalidated on every load", () => {
    const others = ["", "000000000000", TAILWIND_CSS_HASH.toUpperCase(), `${TAILWIND_CSS_HASH} `, scriptHash];
    for (const version of others) {
      const res = serveTailwindCss(null, version);
      expect(res.status, JSON.stringify(version)).toBe(200);
      expect(res.headers.get("Cache-Control"), JSON.stringify(version)).toBe(REVALIDATE);
      expect(res.headers.get("ETag"), JSON.stringify(version)).toBe(`"${TAILWIND_CSS_HASH}"`);
    }
    expect(scriptHash, "a script's hash is not the stylesheet's").not.toBe(TAILWIND_CSS_HASH);
  });

  it("answers a matching If-None-Match with a 304 that names its ETag and the policy of the address asked for", () => {
    const ifNoneMatch = `"${TAILWIND_CSS_HASH}"`;
    const versioned = serveTailwindCss(ifNoneMatch, TAILWIND_CSS_HASH);
    expect(versioned.status).toBe(304);
    expect(versioned.headers.get("ETag")).toBe(ifNoneMatch);
    expect(versioned.headers.get("Cache-Control")).toBe(IMMUTABLE);

    const unversioned = serveTailwindCss(ifNoneMatch, null);
    expect(unversioned.status).toBe(304);
    expect(unversioned.headers.get("ETag")).toBe(ifNoneMatch);
    expect(unversioned.headers.get("Cache-Control")).toBe(REVALIDATE);
  });

  it("answers an If-None-Match for other content with the stylesheet", async () => {
    const res = serveTailwindCss(`"${scriptHash}"`, TAILWIND_CSS_HASH);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe(IMMUTABLE);
    expect(await res.text()).toBe(TAILWIND_CSS);
  });
});

describe("the stylesheet route reads the version from the address (issue #197)", () => {
  const revalidated = [SHEET, `${SHEET}?v=${"0".repeat(12)}`, `${SHEET}?probe=1`, `${SHEET}?v=%ZZ`, `${SHEET}?v=`];

  it("GET and HEAD serve the versioned address immutable and every other form for revalidation", async () => {
    for (const method of ["GET", "HEAD"]) {
      for (const path of [`${SHEET}?v=${TAILWIND_CSS_HASH}`, `${SHEET}?v=${TAILWIND_CSS_HASH}&probe=1`, `${SHEET}?v=${TAILWIND_CSS_HASH}&v=other`]) {
        const res = await request(path, method);
        expect(res.status, `${method} ${path}`).toBe(200);
        expect(res.headers.get("Cache-Control"), `${method} ${path}`).toBe(IMMUTABLE);
        expect(res.headers.get("ETag"), `${method} ${path}`).toBe(`"${TAILWIND_CSS_HASH}"`);
      }
      for (const path of revalidated) {
        const res = await request(path, method);
        expect(res.status, `${method} ${path}`).toBe(200);
        expect(res.headers.get("Cache-Control"), `${method} ${path}`).toBe(REVALIDATE);
        expect(res.headers.get("ETag"), `${method} ${path}`).toBe(`"${TAILWIND_CSS_HASH}"`);
        expect(res.headers.get("Content-Type"), `${method} ${path}`).toBe(CONTENT_TYPE);
        expect(res.headers.get("X-Content-Type-Options"), `${method} ${path}`).toBe("nosniff");
      }
    }
  });

  it("serves under the versioned address the same bytes as under the unversioned one", async () => {
    const versioned = await (await request(`${SHEET}?v=${TAILWIND_CSS_HASH}`)).text();
    expect(versioned).toBe(TAILWIND_CSS);
    expect(await (await request(SHEET)).text()).toBe(versioned);
  });

  it("answers a revalidation with a 304 that carries the policy of the address asked for", async () => {
    const ifNoneMatch = { "If-None-Match": `"${TAILWIND_CSS_HASH}"` };
    const versioned = await request(`${SHEET}?v=${TAILWIND_CSS_HASH}`, "GET", ifNoneMatch);
    expect(versioned.status).toBe(304);
    expect(versioned.headers.get("ETag")).toBe(`"${TAILWIND_CSS_HASH}"`);
    expect(versioned.headers.get("Cache-Control")).toBe(IMMUTABLE);

    const unversioned = await request(SHEET, "GET", ifNoneMatch);
    expect(unversioned.status).toBe(304);
    expect(unversioned.headers.get("ETag")).toBe(`"${TAILWIND_CSS_HASH}"`);
    expect(unversioned.headers.get("Cache-Control")).toBe(REVALIDATE);
  });

  it("names the stylesheet, on every page that carries it, under the address that carries its hash", async () => {
    for (const path of ["/login", "/card", "/debug", "/virtual", "/identity"]) {
      const res = await request(path);
      expect(res.status, path).toBe(200);
      const html = await res.text();
      expect(html, path).toContain(`href="${SHEET}?v=${TAILWIND_CSS_HASH}"`);
      expect(html, path).not.toContain(`href="${SHEET}"`);
    }
  });
});
