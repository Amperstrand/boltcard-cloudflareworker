import { logger } from "../logger.js";

const FALLBACK_RATES: Record<string, number> = {
  EUR: 60000,
  USD: 65000,
  INR: 7000000,
  CZK: 1500000,
  GBP: 50000,
  CHF: 60000,
  NOK: 700000,
  SEK: 650000,
};

const COINBASE_EXCHANGE_RATES_URL = "https://api.coinbase.com/v2/exchange-rates?currency=BTC";
const RATE_FETCH_TIMEOUT_MS = 5000;

let cachedRates: Record<string, string> | null = null;
let cachedRatesExpiry = 0;
const CACHE_TTL_MS = 5 * 60 * 1000;

export function _resetRateCache(): void {
  cachedRates = null;
  cachedRatesExpiry = 0;
}

export async function fetchBtcRates(): Promise<Record<string, string> | null> {
  if (cachedRates && Date.now() < cachedRatesExpiry) return cachedRates;

  try {
    const response = await fetch(COINBASE_EXCHANGE_RATES_URL, {
      signal: AbortSignal.timeout(RATE_FETCH_TIMEOUT_MS),
    });

    if (response.ok) {
      const data = await response.json() as { data?: { rates?: Record<string, string> } };
      const rates = data?.data?.rates;
      if (rates && typeof rates === "object") {
        cachedRates = rates;
        cachedRatesExpiry = Date.now() + CACHE_TTL_MS;
        return rates;
      }
    }
  } catch (error: unknown) {
    logger.warn("Failed to fetch BTC exchange rates from Coinbase", { error: error instanceof Error ? error.message : String(error) });
  }

  return null;
}

export async function getBtcPrice(currency: string): Promise<number> {
  const rates = await fetchBtcRates();
  if (rates && rates[currency]) {
    const price = parseFloat(rates[currency]);
    if (Number.isFinite(price) && price > 0) return price;
  }

  const fallback = FALLBACK_RATES[currency] ?? FALLBACK_RATES["EUR"]!;
  logger.warn("Using fallback exchange rate", { currency, rate: fallback });
  return fallback;
}

export async function convertCurrencyToSats(amount: number, currency: string): Promise<number> {
  if (amount <= 0) {
    throw new Error(`${currency} amount must be positive`);
  }

  const btcPrice = await getBtcPrice(currency.toUpperCase());
  const btcAmount = amount / btcPrice;
  return Math.ceil(btcAmount * 100000000);
}

export async function convertSatsToCurrency(amountSats: number, currency: string): Promise<number> {
  if (amountSats <= 0) return 0;

  const btcPrice = await getBtcPrice(currency.toUpperCase());
  const satPrice = btcPrice / 100000000;
  return amountSats * satPrice;
}
