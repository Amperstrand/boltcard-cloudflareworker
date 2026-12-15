// Integration tests for issue #209: every limiter holds a counter of its own.
// They go through the Worker's entry point, where the request-wide limiter lives, with the real KV API
// under the RATE_LIMITS name, and with the clock pinned where each limiter's window starts with the
// request-wide one: for login, the first minute of a quarter-hour; for error reports, any minute.

import { env } from "cloudflare:test";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import worker from "../../index.js";

const WINDOW_START = Date.parse("2026-12-15T10:00:00Z") / 1000;

// The clock stands still inside a describe, so the counters a test leaves are those the next test in
// the same describe starts with: one test per describe, each under its own address.
function pinTheClock(isoTime: string): void {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(isoTime));
  });
  afterAll(() => {
    vi.useRealTimers();
  });
}

/** One request through the entry point, from one address, with rate limiting bound to the tier's KV. */
async function send(
  path: string,
  address: string,
  init: { method?: string; body?: string; contentType?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = { "CF-Connecting-IP": address };
  if (init.body !== undefined) headers["Content-Type"] = init.contentType ?? "application/json";
  const request = new Request(`http://localhost${path}`, {
    method: init.method ?? "GET",
    body: init.body,
    headers,
    redirect: "manual",
  });
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  return worker.fetch(request, { ...env, RATE_LIMITS: env.UID_CONFIG }, ctx);
}

/** The counters an address has in the namespace, without their window start. */
async function countersOf(address: string): Promise<string[]> {
  const listed = await env.UID_CONFIG.list();
  return listed.keys
    .map((key) => key.name)
    .filter((name) => name.startsWith(`${address}:`) || name.includes(`:${address}:`))
    .map((name) => name.replace(/:\d+$/, ""))
    .sort();
}

describe("the login limit counts logins, not requests (issue #209)", () => {
  const ADDRESS = "203.0.113.81";
  const login = (pin: string): Promise<Response> =>
    send("/operator/login", ADDRESS, {
      method: "POST",
      body: `pin=${pin}`,
      contentType: "application/x-www-form-urlencoded",
    });

  pinTheClock("2026-12-15T10:00:10Z");

  it("ordinary requests from an address leave its five login attempts whole", async () => {
    for (let i = 1; i <= 6; i++) {
      expect((await send("/status", ADDRESS)).status, `request ${i}`).toBe(200);
    }
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect((await login("0000")).status, `attempt ${attempt}`).toBe(200);
    }
    const sixth = await login("1234");
    expect(sixth.status).toBe(429);
    expect(((await sixth.json()) as { reason?: string }).reason).toMatch(/too many/i);

    // Two counters for the address: the request-wide one saw the six requests and the six login
    // attempts; the login one saw the five attempts it took (a refused one is not counted again).
    expect(await countersOf(ADDRESS)).toEqual([ADDRESS, `login:${ADDRESS}`].sort());
    expect(await env.UID_CONFIG.get(`${ADDRESS}:${WINDOW_START}`)).toBe("12");
    expect(await env.UID_CONFIG.get(`login:${ADDRESS}:${WINDOW_START}`)).toBe("5");
  });
});

describe("the client-error limit counts error reports, not requests (issue #209)", () => {
  const ADDRESS = "203.0.113.82";
  const report = (): Promise<Response> =>
    send("/api/client-error", ADDRESS, {
      method: "POST",
      body: JSON.stringify({ message: "TypeError: Cannot read properties of undefined", url: "/login" }),
    });

  pinTheClock("2026-12-15T10:02:10Z");

  it("after thirty ordinary requests from an address, its error reports are still taken, thirty of them", async () => {
    for (let i = 1; i <= 30; i++) {
      expect((await send("/status", ADDRESS)).status, `request ${i}`).toBe(200);
    }
    for (let i = 1; i <= 30; i++) {
      expect((await report()).status, `report ${i}`).toBe(204);
    }
    expect((await report()).status).toBe(429);

    // Two counters for the address: the request-wide one saw every request, the thirty ordinary and
    // the thirty-one reports; the report one saw the thirty it took (a refused one is not counted again).
    expect(await countersOf(ADDRESS)).toEqual([ADDRESS, `client-error:${ADDRESS}`].sort());
    expect(await env.UID_CONFIG.get(`${ADDRESS}:${WINDOW_START + 120}`)).toBe("61");
    expect(await env.UID_CONFIG.get(`client-error:${ADDRESS}:${WINDOW_START + 120}`)).toBe("30");
  });
});
