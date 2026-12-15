import { describe, it, expect } from "vitest";
import worker from "../index.js";
import { getStaticJsHash, getStaticJsHashes, serveStaticJs } from "../static/js/registry.js";
import { makePageEnv } from "./testHelpers.js";

const ORIGIN = "https://example.com";
const IMMUTABLE = "public, max-age=31536000, immutable";
const REVALIDATE = "public, max-age=0";

function request(path: string, method = "GET", headers: Record<string, string> = {}): Promise<Response> {
  return worker.fetch(new Request(ORIGIN + path, { method, headers }), makePageEnv(), {} as ExecutionContext);
}

describe("serveStaticJs: immutable only under the address that carries the hash of what is served (issue #170)", () => {
  const nfcHash = getStaticJsHash("nfc.js")!;
  const helpersHash = getStaticJsHash("helpers.js")!;

  it("serves the versioned address immutable, with the hash as its ETag", async () => {
    const res = serveStaticJs("nfc.js", null, nfcHash);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe(IMMUTABLE);
    expect(res.headers.get("ETag")).toBe(`"${nfcHash}"`);
    expect(res.headers.get("Content-Type")).toBe("application/javascript; charset=utf-8");
    expect(await res.text()).toContain("BoltcardNfc");
  });

  it("serves an address that names no version to be revalidated on every load", () => {
    for (const version of [undefined, null]) {
      const res = serveStaticJs("nfc.js", null, version);
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control"), String(version)).toBe(REVALIDATE);
      expect(res.headers.get("ETag"), String(version)).toBe(`"${nfcHash}"`);
    }
  });

  it("serves an address whose version is not the hash of what is served to be revalidated on every load", () => {
    for (const version of ["", "000000000000", helpersHash, nfcHash.toUpperCase(), `${nfcHash} `]) {
      const res = serveStaticJs("nfc.js", null, version);
      expect(res.status, version).toBe(200);
      expect(res.headers.get("Cache-Control"), JSON.stringify(version)).toBe(REVALIDATE);
      expect(res.headers.get("ETag"), JSON.stringify(version)).toBe(`"${nfcHash}"`);
    }
  });

  it("answers a matching If-None-Match with a 304 that names its ETag and its policy", () => {
    const versioned = serveStaticJs("nfc.js", `"${nfcHash}"`, nfcHash);
    expect(versioned.status).toBe(304);
    expect(versioned.headers.get("ETag")).toBe(`"${nfcHash}"`);
    expect(versioned.headers.get("Cache-Control")).toBe(IMMUTABLE);

    const unversioned = serveStaticJs("nfc.js", `"${nfcHash}"`, null);
    expect(unversioned.status).toBe(304);
    expect(unversioned.headers.get("ETag")).toBe(`"${nfcHash}"`);
    expect(unversioned.headers.get("Cache-Control")).toBe(REVALIDATE);
  });

  it("answers an If-None-Match for other content with the body", () => {
    const res = serveStaticJs("nfc.js", `"${helpersHash}"`, nfcHash);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe(IMMUTABLE);
  });

  it("holds for every registered script", () => {
    const hashes = getStaticJsHashes();
    expect(Object.keys(hashes).length).toBeGreaterThan(30);
    for (const [file, hash] of Object.entries(hashes)) {
      expect(serveStaticJs(file, null, hash).headers.get("Cache-Control"), file).toBe(IMMUTABLE);
      expect(serveStaticJs(file, null).headers.get("Cache-Control"), file).toBe(REVALIDATE);
      expect(serveStaticJs(file, null, "000000000000").headers.get("Cache-Control"), file).toBe(REVALIDATE);
    }
  });

  it("still answers 404, without a cache policy, for a file it does not serve", () => {
    for (const file of [undefined, "", "toString", "constructor", "nonexistent.js", "nfc.js/", "nfc.js x"]) {
      const res = serveStaticJs(file, null, nfcHash);
      expect(res.status, String(file)).toBe(404);
      expect(res.headers.has("Cache-Control"), String(file)).toBe(false);
    }
  });
});

describe("the script route reads the version from the address (issue #170)", () => {
  const nfcHash = getStaticJsHash("nfc.js")!;
  const revalidated = [
    "/static/js/nfc.js",
    `/static/js/nfc.js?v=${"0".repeat(12)}`,
    "/static/js/nfc.js?probe=1",
    "/static/js/nfc.js?v=%ZZ",
    "/static/js/nfc.js?v=",
  ];

  it("GET and HEAD serve the versioned address immutable and every other form for revalidation", async () => {
    for (const method of ["GET", "HEAD"]) {
      const versioned = await request(`/static/js/nfc.js?v=${nfcHash}`, method);
      expect(versioned.status, method).toBe(200);
      expect(versioned.headers.get("Cache-Control"), method).toBe(IMMUTABLE);
      expect(versioned.headers.get("ETag"), method).toBe(`"${nfcHash}"`);

      for (const path of [`/static/js/nfc.js?v=${nfcHash}&probe=1`, `/static/js/nfc.js?v=${nfcHash}&v=other`]) {
        const res = await request(path, method);
        expect(res.status, `${method} ${path}`).toBe(200);
        expect(res.headers.get("Cache-Control"), `${method} ${path}`).toBe(IMMUTABLE);
      }

      for (const path of revalidated) {
        const res = await request(path, method);
        expect(res.status, `${method} ${path}`).toBe(200);
        expect(res.headers.get("Cache-Control"), `${method} ${path}`).toBe(REVALIDATE);
        expect(res.headers.get("ETag"), `${method} ${path}`).toBe(`"${nfcHash}"`);
        expect(res.headers.get("X-Content-Type-Options"), `${method} ${path}`).toBe("nosniff");
      }
    }
  });

  it("serves under the versioned address the same bytes as under the unversioned one", async () => {
    const versioned = await (await request(`/static/js/nfc.js?v=${nfcHash}`)).text();
    const unversioned = await (await request("/static/js/nfc.js")).text();
    expect(unversioned).toBe(versioned);
  });

  it("answers a revalidation with a 304 that carries the policy of the address asked for", async () => {
    const ifNoneMatch = { "If-None-Match": `"${nfcHash}"` };
    const versioned = await request(`/static/js/nfc.js?v=${nfcHash}`, "GET", ifNoneMatch);
    expect(versioned.status).toBe(304);
    expect(versioned.headers.get("ETag")).toBe(`"${nfcHash}"`);
    expect(versioned.headers.get("Cache-Control")).toBe(IMMUTABLE);

    const unversioned = await request("/static/js/nfc.js", "GET", ifNoneMatch);
    expect(unversioned.status).toBe(304);
    expect(unversioned.headers.get("ETag")).toBe(`"${nfcHash}"`);
    expect(unversioned.headers.get("Cache-Control")).toBe(REVALIDATE);
  });

  it("names the version only for a script and the stylesheet: the manifest and the icon keep their policies", async () => {
    const manifest = await request("/static/manifest.webmanifest?v=000000000000");
    expect(manifest.headers.get("Cache-Control")).toBe("public, max-age=3600");
    const icon = await request("/static/icons/bolt.svg?v=000000000000");
    expect(icon.headers.get("Cache-Control")).toBe("public, max-age=86400");
  });
});
