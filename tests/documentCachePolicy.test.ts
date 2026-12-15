import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import worker, { withDocumentCachePolicy } from "../index.js";
import { buildCardTestEnv, virtualTap, type TestEnv } from "./testHelpers.js";
import { getDeterministicKeys } from "../keygenerator.js";

const SYNTHETIC_UID = "04b10000000001";
const ORIGIN = "https://example.com";

function operatorEnv(extraEnv: Partial<TestEnv> = {}): TestEnv {
  return buildCardTestEnv({
    uid: SYNTHETIC_UID,
    operatorAuth: true,
    extraEnv: {
      OPERATOR_PIN: "1234",
      OPERATOR_SESSION_SECRET: "synthetic-document-cache-secret",
      ...extraEnv,
    },
  });
}

function comesBackForEachLoad(cacheControl: string | null): boolean {
  if (cacheControl === null) return false;
  const directives = cacheControl.toLowerCase().split(",").map((directive) => directive.trim());
  if (!directives.some((directive) => directive === "no-cache" || directive === "no-store")) return false;
  return !directives.some((directive) => directive === "immutable" || /^(s-)?max-age=[1-9]/.test(directive));
}

const INVENTORY_ROWS = readFileSync(
  new URL("../docs/engineering-campaign/ROUTE-INVENTORY.md", import.meta.url),
  "utf8",
)
  .split("\n")
  .map((line) => /^\| `([^`]+)` \| (\w+) \| `([^`]*)` \| ([^|]+) \|/.exec(line))
  .filter((match): match is RegExpExecArray => match !== null)
  .map((match) => ({ method: match[2]!, path: match[3]! }));

describe("withDocumentCachePolicy", () => {
  it("answers no-cache for an HTML document that names no policy of its own", () => {
    for (const contentType of ["text/html", "text/html; charset=utf-8", "text/html;charset=UTF-8"]) {
      const res = withDocumentCachePolicy(new Response("<!DOCTYPE html><html></html>", { headers: { "Content-Type": contentType } }));
      expect(res.headers.get("Cache-Control"), contentType).toBe("no-cache");
    }
  });

  it("keeps a policy the handler set", () => {
    const res = withDocumentCachePolicy(
      new Response("<!DOCTYPE html><html></html>", { headers: { "Content-Type": "text/html", "Cache-Control": "no-store" } }),
    );
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("leaves a response that is not a document alone", () => {
    const json = withDocumentCachePolicy(new Response("{}", { headers: { "Content-Type": "application/json" } }));
    expect(json.headers.has("Cache-Control")).toBe(false);
    const redirect = withDocumentCachePolicy(new Response(null, { status: 302, headers: { Location: "/" } }));
    expect(redirect.headers.has("Cache-Control")).toBe(false);
    const script = withDocumentCachePolicy(
      new Response("void 0;", { headers: { "Content-Type": "application/javascript", "Cache-Control": "public, max-age=0" } }),
    );
    expect(script.headers.get("Cache-Control")).toBe("public, max-age=0");
  });
});

describe("a page document comes back for it on each load (issue #170)", () => {
  it("every page in the route inventory is sent with a policy that forbids answering a load without asking", async () => {
    const env = operatorEnv();
    const pages = INVENTORY_ROWS.filter(
      (row) =>
        (row.method === "GET" || row.method === "ALL") &&
        !row.path.includes(":") &&
        !row.path.includes("*"),
    );
    expect(pages.length).toBeGreaterThan(20);

    const documents: string[] = [];
    for (const { path } of pages) {
      const res = await worker.fetch(
        new Request(ORIGIN + path, { headers: { Accept: "text/html" } }),
        env,
        {} as ExecutionContext,
      );
      const contentType = res.headers.get("Content-Type") ?? "";
      if (res.status === 200 && contentType.toLowerCase().startsWith("text/html")) {
        documents.push(path);
        expect(comesBackForEachLoad(res.headers.get("Cache-Control")), path).toBe(true);
      }
    }

    expect(documents.length).toBeGreaterThanOrEqual(29);
    for (const page of ["/", "/login", "/card", "/nfc-uid", "/sw-clear", "/operator/login", "/operator/pos", "/operator/cards"]) {
      expect(documents, page).toContain(page);
    }
  });

  it("an operator page keeps the stricter no-store it already had", async () => {
    const res = await worker.fetch(new Request(`${ORIGIN}/operator/cards`), operatorEnv(), {} as ExecutionContext);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
  });

  it("a page that names a card is sent with the same policy", async () => {
    const env = buildCardTestEnv({ uid: SYNTHETIC_UID });
    const keys = getDeterministicKeys(SYNTHETIC_UID, env, 1);
    const { pHex, cHex } = virtualTap(SYNTHETIC_UID, 1, env.BOLT_CARD_K1!.split(",")[0]!, keys.k2);
    for (const [page, query] of [["/identity", `?p=${pHex}&c=${cHex}`], ["/", `?p=${pHex}&c=${cHex}`]] as const) {
      const res = await worker.fetch(
        new Request(ORIGIN + page + query, { headers: { Accept: "text/html" } }),
        env,
        {} as ExecutionContext,
      );
      expect(res.status, page).toBe(200);
      expect((res.headers.get("Content-Type") ?? "").toLowerCase()).toContain("text/html");
      expect(comesBackForEachLoad(res.headers.get("Cache-Control")), page).toBe(true);
    }
  });
});
