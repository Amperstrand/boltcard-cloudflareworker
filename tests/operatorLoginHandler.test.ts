
import { handleRequest } from "../index.js";
import { buildCardTestEnv } from "./testHelpers.js";

function makeEnv(overrides = {}) {
  return buildCardTestEnv({ operatorAuth: true, extraEnv: overrides });
}

describe("GET /operator/login", () => {
  it("returns HTML login page", async () => {
    const res = await handleRequest(
      new Request("https://test.local/operator/login"),
      makeEnv(),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Operator");
  });

  it("includes return URL in the page when provided", async () => {
    const res = await handleRequest(
      new Request("https://test.local/operator/login?return=/operator/refund"),
      makeEnv(),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("/operator/refund");
  });
});

describe("POST /operator/login", () => {
  it("returns 500 when PIN not configured", async () => {
    const res = await handleRequest(
      new Request("https://test.local/operator/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "pin=1234",
      }),
      makeEnv({ OPERATOR_PIN: "12" }),
    );
    expect(res.status).toBe(500);
    const json = await res.json() as Record<string, unknown>;
    expect(json.reason).toMatch(/not configured/i);
  });

  it("returns HTML with error when PIN is empty", async () => {
    const res = await handleRequest(
      new Request("https://test.local/operator/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "pin=",
      }),
      makeEnv(),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/required/i);
  });

  it("returns HTML with error on wrong PIN", async () => {
    const res = await handleRequest(
      new Request("https://test.local/operator/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "pin=9999",
      }),
      makeEnv(),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/incorrect/i);
  });

  it("returns 302 redirect with session cookie on correct PIN", async () => {
    const res = await handleRequest(
      new Request("https://test.local/operator/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "pin=1234",
      }),
      makeEnv(),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/operator/pos");
    const cookie = res.headers.get("Set-Cookie");
    expect(cookie).toContain("op_session=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
  });

  it("redirects to return URL when provided in form", async () => {
    const res = await handleRequest(
      new Request("https://test.local/operator/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "pin=1234&return=/operator/refund",
      }),
      makeEnv(),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/operator/refund");
  });

  it("returns 400 for invalid form data", async () => {
    const res = await handleRequest(
      new Request("https://test.local/operator/login", {
        method: "POST",
        body: "not-form-data",
      }),
      makeEnv(),
    );
    expect(res.status).toBe(400);
    const json = await res.json() as Record<string, unknown>;
    expect(json.reason).toMatch(/invalid form/i);
  });

  it("returns 429 when rate limited", async () => {
    const kvStore: Record<string, string> = {};
    const rateLimitedEnv = makeEnv({
      RATE_LIMITS: {
        get: async (key: string) => kvStore[key] ?? null,
        put: async (key: string, val: string) => { kvStore[key] = val; },
      },
    });

    for (let i = 0; i < 6; i++) {
      await handleRequest(
        new Request("https://test.local/operator/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "CF-Connecting-IP": "1.2.3.4",
          },
          body: "pin=9999",
        }),
        rateLimitedEnv,
      );
    }

    const res = await handleRequest(
      new Request("https://test.local/operator/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "CF-Connecting-IP": "1.2.3.4",
        },
        body: "pin=1234",
      }),
      rateLimitedEnv,
    );
    expect(res.status).toBe(429);
    const json = await res.json() as Record<string, unknown>;
    expect(json.reason).toMatch(/too many/i);
  });

  it("keeps a counter of its own: the request-wide counter of the address does not use up its login attempts", async () => {
    const kvStore: Record<string, string> = {};
    const env = makeEnv({
      RATE_LIMITS: {
        // Whatever the window, the request-wide counter of this address reads "full".
        get: async (key: string) => (/^1\.2\.3\.4:\d+$/.test(key) ? "100" : (kvStore[key] ?? null)),
        put: async (key: string, val: string) => { kvStore[key] = val; },
      },
    });

    const res = await handleRequest(
      new Request("https://test.local/operator/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": "1.2.3.4" },
        body: "pin=9999",
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(Object.keys(kvStore)).toEqual([expect.stringMatching(/^login:1\.2\.3\.4:\d+$/)]);

    // Without the address header the counter is the one every such request shares, as before.
    const anonymous = await handleRequest(
      new Request("https://test.local/operator/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "pin=9999",
      }),
      env,
    );
    expect(anonymous.status).toBe(200);
    expect(Object.keys(kvStore)).toEqual([
      expect.stringMatching(/^login:1\.2\.3\.4:\d+$/),
      expect.stringMatching(/^login:unknown:\d+$/),
    ]);
  });
});

describe("POST /operator/logout", () => {
  it("returns 302 to login page with expired cookie", async () => {
    const res = await handleRequest(
      new Request("https://test.local/operator/logout", {
        method: "POST",
        headers: { Cookie: "op_session=test" },
      }),
      makeEnv(),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/operator/login");
    const cookie = res.headers.get("Set-Cookie");
    expect(cookie).toContain("op_session=");
    expect(cookie).toContain("Max-Age=0");
  });
});