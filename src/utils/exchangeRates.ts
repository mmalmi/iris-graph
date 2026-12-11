import {
  EXCHANGE_RATE_FRESH_TTL_MS,
  createExchangeRateClient,
  isFiatCurrency,
  type ExchangeRateCurrency,
  type ExchangeRateSnapshot,
} from "@iris/svelte-ui/exchangeRates";

export {
  COINBASE_BTC_RATES_URL,
  CURRENCY_LABELS,
  EXCHANGE_RATE_CURRENCIES,
  EXCHANGE_RATE_FETCH_TIMEOUT_MS,
  EXCHANGE_RATE_FRESH_TTL_MS,
  FIAT_CURRENCIES,
  KRAKEN_BTC_TICKERS_URL,
  convertFiatToSats,
  convertSats,
  formatSatsAmount,
  formatZapAmount,
  isFiatCurrency,
  isValidCurrency,
  type ExchangeRateCurrency,
  type ExchangeRateSnapshot,
  type ExchangeRateSource,
  type ExchangeRateTable,
  type FiatExchangeRateCurrency,
  type NetworkExchangeRateSource,
} from "@iris/svelte-ui/exchangeRates";

export const EXCHANGE_RATE_CACHE_KEY = "iris.graph.btc-exchange-rates.v1";
const ENSURE_RETRY_INTERVAL_MS = 60_000;

export function readCachedExchangeRates(now = Date.now()): ExchangeRateSnapshot | null {
  return createExchangeRateClient({
    cacheKey: EXCHANGE_RATE_CACHE_KEY,
    fetch: null,
    now: () => now,
  }).readCachedRates();
}

type RateListener = (snapshot: ExchangeRateSnapshot | null) => void;
const listeners = new Set<RateListener>();
let currentSnapshot: ExchangeRateSnapshot | null = readCachedExchangeRates();
let inFlight: Promise<ExchangeRateSnapshot | null> | null = null;
let lastEnsureAt = 0;

function notifyListeners(snapshot: ExchangeRateSnapshot | null): void {
  currentSnapshot = snapshot;
  for (const listener of listeners) listener(snapshot);
}

export function getExchangeRatesSnapshot(): ExchangeRateSnapshot | null {
  return currentSnapshot;
}

export function subscribeExchangeRates(listener: RateListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function refreshExchangeRates(
  forceRefresh = false,
  fetcher: typeof fetch | null = typeof fetch === "function" ? fetch.bind(globalThis) : null
): Promise<ExchangeRateSnapshot | null> {
  if (inFlight) return inFlight;
  const cached = currentSnapshot ?? readCachedExchangeRates();
  if (!forceRefresh && cached && Date.now() - cached.updatedAt < EXCHANGE_RATE_FRESH_TTL_MS) {
    if (cached !== currentSnapshot) notifyListeners(cached);
    return cached;
  }
  if (!fetcher) return cached;

  const client = createExchangeRateClient({
    cacheKey: EXCHANGE_RATE_CACHE_KEY,
    fetch: fetcher,
  });

  const request = client.getRates({ forceRefresh }).then((snapshot) => {
    if (snapshot) {
      notifyListeners(snapshot);
      return snapshot;
    }
    return cached;
  });

  inFlight = request;
  const clear = () => {
    if (inFlight === request) inFlight = null;
  };
  void request.then(clear, clear);
  return request;
}

export function ensureExchangeRates(currency: ExchangeRateCurrency): void {
  if (!isFiatCurrency(currency)) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  const now = Date.now();
  if (currentSnapshot && now - currentSnapshot.updatedAt < EXCHANGE_RATE_FRESH_TTL_MS) return;
  if (now - lastEnsureAt < ENSURE_RETRY_INTERVAL_MS) return;
  lastEnsureAt = now;
  void refreshExchangeRates(false).catch(() => undefined);
}
