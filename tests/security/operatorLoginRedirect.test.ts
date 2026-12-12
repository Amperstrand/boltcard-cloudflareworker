import { describe, it, expect } from "vitest";
import { handleRequest } from "../../index.js";
import { buildCardTestEnv } from "../testHelpers.js";

function makeEnv() {
  return buildCardTestEnv({
    operatorAuth: true,
    extraEnv: {
      OPERATOR_PIN: "1234",
      OPERATOR_SESSION_SECRET: "synthetic-login-secret",
    },
  });
}

const HOSTILE_RETURN_URLS = [
  "/\\evil.example",
  "/\\/evil.example",
  "/\t/evil.example",
  "/\n/evil.example",
  "//evil.example/phish",
  "https://evil.example/phish",
  "javascript:alert(1)",
  "/\r/evil.example",
];

describe("Operator login open-redirect protection", () => {
  it.each(HOSTILE_RETURN_URLS)(
    "POST /operator/login refuses hostile return target %j and falls back to /operator/pos",
    async (badReturn) => {
      const params = new URLSearchParams({ pin: "1234", return: badReturn });
      const res = await handleRequest(
        new Request("https://example.com/operator/login", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: params.toString(),
        }),
        makeEnv(),
      );

      expect(res.status).toBe(302);
      const location = res.headers.get("Location");
      expect(location).toBe("/operator/pos");
    },
  );

  it("GET /operator/login strips hostile return query parameters from the rendered form", async () => {
    for (const badReturn of ["/\\evil.example", "https://evil.example/phish", "//evil.example"]) {
      const res = await handleRequest(
        new Request(`https://example.com/operator/login?return=${encodeURIComponent(badReturn)}`),
        makeEnv(),
      );
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).not.toContain("evil.example");
    }
  });

  it("preserves legitimate relative return paths with query strings", async () => {
    const target = "/operator/cards?state=active";
    const getRes = await handleRequest(
      new Request(`https://example.com/operator/login?return=${encodeURIComponent(target)}`),
      makeEnv(),
    );
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toContain(target);

    const params = new URLSearchParams({ pin: "1234", return: target });
    const postRes = await handleRequest(
      new Request("https://example.com/operator/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      }),
      makeEnv(),
    );
    expect(postRes.status).toBe(302);
    expect(postRes.headers.get("Location")).toBe(target);
  });
});
