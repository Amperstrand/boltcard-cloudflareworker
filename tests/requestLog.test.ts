import { describe, it, expect, vi, afterEach } from "vitest";
import worker from "../index.js";
import { logger } from "../utils/logger.js";
import { getStaticJsHash } from "../static/js/registry.js";
import { makePageEnv } from "./testHelpers.js";

const ORIGIN = "https://example.com";

interface LogLine {
  message: string;
  pathname?: string;
  method?: string;
  status?: number;
}

async function requestLines(path: string, method = "GET"): Promise<LogLine[]> {
  const lines: LogLine[] = [];
  const spy = vi.spyOn(logger, "info").mockImplementation((message: string, context: Record<string, unknown> = {}) => {
    if (message === "Request started" || message === "Request completed") {
      lines.push({ message, pathname: context.pathname as string | undefined, method: context.method as string | undefined, status: context.status as number | undefined });
    }
  });
  try {
    await worker.fetch(new Request(ORIGIN + path, { method }), makePageEnv(), { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext);
  } finally {
    spy.mockRestore();
  }
  return lines;
}

describe("the request log names the version of a page script it serves (issue #170)", () => {
  const hash = getStaticJsHash("nfc.js")!;

  it("logs a script with the query it was asked under, on start and on completion", async () => {
    const lines = await requestLines(`/static/js/nfc.js?v=${hash}`);
    expect(lines.map((line) => line.message)).toEqual(["Request started", "Request completed"]);
    expect(lines[0]).toMatchObject({ pathname: `/static/js/nfc.js?v=${hash}`, method: "GET" });
    expect(lines[1]).toMatchObject({ pathname: `/static/js/nfc.js?v=${hash}`, status: 200 });
  });

  it("logs two versions of one script as two lines a reader can tell apart", async () => {
    const stale = await requestLines(`/static/js/nfc.js?v=${"0".repeat(12)}`);
    const bare = await requestLines("/static/js/nfc.js");
    expect(stale[1]!.pathname).toBe(`/static/js/nfc.js?v=${"0".repeat(12)}`);
    expect(stale[1]!.status).toBe(200);
    expect(bare[1]!.pathname).toBe("/static/js/nfc.js");
  });

  it("logs the stylesheet and a HEAD request the same way", async () => {
    const css = await requestLines("/static/css/tailwind.css?v=0123456789ab", "HEAD");
    expect(css[0]!.pathname).toBe("/static/css/tailwind.css?v=0123456789ab");
    expect(css[0]!.method).toBe("HEAD");
    expect(css[1]!.pathname).toBe("/static/css/tailwind.css?v=0123456789ab");
  });

  it("logs every other path by its pathname alone: a card tap's parameters never reach the log", async () => {
    const tap = await requestLines("/?p=0102030405060708090a0b0c0d0e0f10&c=11223344556677889900aabbccddeeff");
    expect(tap.map((line) => line.pathname)).toEqual(["/", "/"]);
    const status = await requestLines("/status?probe=1");
    expect(status.map((line) => line.pathname)).toEqual(["/status", "/status"]);
    expect(status[1]!.status).toBe(200);
    const api = await requestLines("/api/balance-check?uid=04112233445566");
    expect(api.map((line) => line.pathname)).toEqual(["/api/balance-check", "/api/balance-check"]);
  });

  it("leaves the logger spying on nothing after a request", async () => {
    await requestLines(`/static/js/nfc.js?v=${hash}`);
    const info = vi.spyOn(logger, "info");
    await worker.fetch(new Request(`${ORIGIN}/status`), makePageEnv(), {} as ExecutionContext);
    expect(info.mock.calls.map((call) => call[0])).toContain("Request completed");
    info.mockRestore();
    expect(vi.isMockFunction(logger.info)).toBe(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });
});
