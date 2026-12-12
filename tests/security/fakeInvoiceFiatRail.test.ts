import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { IRequest } from "itty-router";
import type { Env } from "../../types/core.js";

const mockConvertOverride = vi.hoisted(() => ({
  fn: null as ((amountSats: number, currency: string) => Promise<number>) | null,
}));

vi.mock("../../utils/fiat-rails/currency.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/fiat-rails/currency.js")>();
  return {
    ...actual,
    convertSatsToCurrency: async (amountSats: number, currency: string) => {
      if (mockConvertOverride.fn) {
        return mockConvertOverride.fn(amountSats, currency);
      }
      return actual.convertSatsToCurrency(amountSats, currency);
    },
  };
});

import { handleFakeInvoice } from "../../handlers/fakeInvoiceHandler.js";
import * as currencyModule from "../../utils/fiat-rails/currency.js";
import { _resetRateCache } from "../../utils/fiat-rails/currency.js";
import { decodeBolt11Amount } from "../../utils/bolt11.js";

const TEST_ENV = {} as unknown as Env;

function makeRequest(path: string, headers: Record<string, string> = {}): IRequest {
  return new Request(`https://example.com${path}`, { method: "GET", headers }) as IRequest;
}

describe("fakeInvoiceHandler fiat rail fail-closed behaviour (OBS-2)", () => {
  beforeEach(() => {
    mockConvertOverride.fn = null;
    // The rate cache is module-level with a 5 minute TTL: without a reset the
    // fallback-dependent tests below could pass on a cached live rate left by
    // whichever test ran first (E2 review F6).
    _resetRateCache();
  });

  afterEach(() => {
    mockConvertOverride.fn = null;
    _resetRateCache();
    vi.restoreAllMocks();
  });

  it.each([
    ["payto", "/api/fake-invoice?amount=500000&rail=payto&currency=EUR&iban=GB33BUKB20201555555555"],
    ["upi", "/api/fake-invoice?amount=500000&rail=upi&currency=INR&pa=merchant@example"],
    ["spayd", "/api/fake-invoice?amount=500000&rail=spayd&currency=CZK&acc=CZ000000-0000000001"],
  ])("fails closed with no payment request when exchange-rate conversion throws on %s rail", async (_rail, path) => {
    mockConvertOverride.fn = async () => {
      throw new Error("Upstream rate service unavailable");
    };

    const resp = await handleFakeInvoice(makeRequest(path), TEST_ENV);
    expect(resp.status).toBe(502);

    const body = await resp.json() as Record<string, unknown>;
    expect(body.status).toBe("ERROR");
    expect(body.pr).toBeUndefined();
    expect(body.description).toBeUndefined();
  });

  it.each([
    ["payto", "/api/fake-invoice?amount=500000&rail=payto&currency=EUR"],
    ["upi", "/api/fake-invoice?amount=500000&rail=upi&currency=INR"],
    ["spayd", "/api/fake-invoice?amount=500000&rail=spayd&currency=CZK"],
  ])("fails closed when conversion returns zero, negative, NaN or Infinity on %s rail", async (_rail, path) => {
    for (const badValue of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      mockConvertOverride.fn = async () => badValue;

      const resp = await handleFakeInvoice(makeRequest(path), TEST_ENV);
      expect(resp.status).toBe(502);

      const body = await resp.json() as Record<string, unknown>;
      expect(body.status).toBe("ERROR");
      expect(body.pr).toBeUndefined();
      expect(body.description).toBeUndefined();
    }
  });

  it.each([
    ["payto", "/api/fake-invoice?amount=1000&rail=payto&currency=EUR"],
    ["upi", "/api/fake-invoice?amount=1000&rail=upi&currency=INR"],
    ["spayd", "/api/fake-invoice?amount=1000&rail=spayd&currency=CZK"],
  ])("fails closed when positive fiat amount rounds to 0.00 on %s rail", async (_rail, path) => {
    mockConvertOverride.fn = async () => 0.004;

    const resp = await handleFakeInvoice(makeRequest(path), TEST_ENV);
    expect(resp.status).toBe(400);

    const body = await resp.json() as Record<string, unknown>;
    expect(body.status).toBe("ERROR");
    expect(body.pr).toBeUndefined();
    expect(body.description).toBeUndefined();
  });

  it("keeps non-fiat bolt11 rail byte-identical without touching the rate source", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    mockConvertOverride.fn = async () => {
      throw new Error("should not be called for bolt11");
    };

    const resp = await handleFakeInvoice(makeRequest("/api/fake-invoice?amount=5000"), TEST_ENV);
    expect(resp.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();

    const body = await resp.json() as Record<string, unknown>;
    expect(typeof body.pr).toBe("string");
    expect(body.pr as string).toMatch(/^lnbc/);
    expect(decodeBolt11Amount(body.pr as string)).toBe(5000);
    expect(body.description).toBeUndefined();
  });

  it("rejects non-finite rate strings such as Infinity from upstream rate payload", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({ data: { currency: "BTC", rates: { USD: "Infinity" } } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const price = await currencyModule.getBtcPrice("USD");
    expect(Number.isFinite(price)).toBe(true);
    expect(price).toBeGreaterThan(0);
  });

  it("sends no card or operator data to the rate source and attaches an abort timeout signal", async () => {
    const capturedCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      capturedCalls.push({ url, init });
      return new Response(
        JSON.stringify({ data: { currency: "BTC", rates: { EUR: "60000" } } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const resp = await handleFakeInvoice(
      makeRequest(
        "/api/fake-invoice?amount=10000000&rail=payto&currency=EUR&iban=GB33BUKB20201555555555&accountName=SyntheticShop",
        {
          Cookie: "op_session=secret-session-cookie; op_csrf=secret-csrf",
          Authorization: "Bearer synthetic-operator-token",
          "X-BoltCard-UID": "04b10000000001",
        },
      ),
      TEST_ENV,
    );

    expect(resp.status).toBe(200);
    expect(capturedCalls).toHaveLength(1);
    const call = capturedCalls[0]!;
    expect(call.url).toBe("https://api.coinbase.com/v2/exchange-rates?currency=BTC");
    expect(call.init?.signal).toBeDefined();
    expect(call.init?.headers).toBeUndefined();
    expect(call.init?.body).toBeUndefined();
  });

  it("does not hang when rate source aborts via signal timeout", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const err = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      expect(init?.signal).toBeDefined();
      throw err;
    });

    const rates = await currencyModule.fetchBtcRates();
    expect(rates).toBeNull();
  });

  it("characterizes the open owner decision: answers 200 at the hard-coded fallback rate when the rate source cannot be reached (E2 review F2)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));

    const resp = await handleFakeInvoice(
      makeRequest("/api/fake-invoice?amount=10000000&rail=payto&currency=EUR&iban=GB33BUKB20201555555555"),
      TEST_ENV,
    );

    // 10 000 sats priced at FALLBACK_RATES.EUR (60 000 EUR/BTC) = 6.00 EUR,
    // not at a live rate; the response carries no marker that says so.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(resp.status).toBe(200);
    const body = await resp.json() as Record<string, unknown>;
    expect(body.pr).toMatch(/^lnbc/);
    expect(body.description).toContain("amount=EUR:6.00");
    expect(body.rateSource).toBeUndefined();
  });
});
