import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.dirname(fileURLToPath(import.meta.url));
export const PUBLIC_DIR = path.join(ROOT, '..', 'public');
export const DATA_DIR = process.env.TICKDECK_DATA || path.join(ROOT, '..', 'data');
export const DB_PATH = process.env.TICKDECK_DB || path.join(DATA_DIR, 'tickdeck.db');
export const PORT = Number(process.env.PORT || 8080);
export const HOST = process.env.HOST || '0.0.0.0';
/** When set, every dashboard and API request needs this token. Empty means open (LAN/Termux use). */
export const TOKEN = process.env.TICKDECK_TOKEN || '';
/** API-only mode: no dashboard assets are served. Good for a VPS behind a tunnel. */
export const HEADLESS = process.env.TICKDECK_HEADLESS === '1';

export const TIMEFRAMES = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
};

export const DEFAULT_TIMEFRAME = '1m';
export const HISTORY_BARS = 480;
export const START_BALANCE = Number(process.env.TICKDECK_BALANCE || 10_000);
export const MAX_LEVERAGE = 5;
export const DEFAULT_LEVERAGE = Math.max(1, Math.min(Number(process.env.TICKDECK_LEVERAGE || 2), MAX_LEVERAGE));
export const FEE_BPS = 1; // 0.01% per side
export const MAX_SPEED = 240;
/** Resume the run that was live when the desk last stopped, on boot. */
export const AUTO_RESUME = process.env.TICKDECK_AUTO_RESUME !== '0';
/** Futures recommendations are built on this timeframe for every crypto symbol. */
export const RECOMMEND_TIMEFRAME = '5m';
export const NEWS_TIMEFRAME = '1h';

/**
 * Seeded symbol book. `volatility` is the per-minute sigma of log returns;
 * `spread` is the full spread as a fraction of mid price.
 */
export const SYMBOLS = [
  { symbol: 'BTCUSDT', market: 'crypto', base: 'BTC', quote: 'USDT', decimals: 2, pip: 0.01, spread: 0.00005, volatility: 0.0006, minQty: 0.00001, qtyStep: 0.00001, binance: 'BTCUSDT', startPrice: 92_000 },
  { symbol: 'ETHUSDT', market: 'crypto', base: 'ETH', quote: 'USDT', decimals: 2, pip: 0.01, spread: 0.00008, volatility: 0.0007, minQty: 0.0001, qtyStep: 0.0001, binance: 'ETHUSDT', startPrice: 3_150 },
  { symbol: 'SOLUSDT', market: 'crypto', base: 'SOL', quote: 'USDT', decimals: 3, pip: 0.001, spread: 0.0002, volatility: 0.0009, minQty: 0.001, qtyStep: 0.001, binance: 'SOLUSDT', startPrice: 178 },
  { symbol: 'BNBUSDT', market: 'crypto', base: 'BNB', quote: 'USDT', decimals: 2, pip: 0.01, spread: 0.00012, volatility: 0.0007, minQty: 0.001, qtyStep: 0.001, binance: 'BNBUSDT', startPrice: 620 },
  { symbol: 'XRPUSDT', market: 'crypto', base: 'XRP', quote: 'USDT', decimals: 4, pip: 0.0001, spread: 0.0002, volatility: 0.0009, minQty: 1, qtyStep: 1, binance: 'XRPUSDT', startPrice: 2.2 },
  { symbol: 'ADAUSDT', market: 'crypto', base: 'ADA', quote: 'USDT', decimals: 4, pip: 0.0001, spread: 0.00025, volatility: 0.001, minQty: 1, qtyStep: 1, binance: 'ADAUSDT', startPrice: 0.85 },
  { symbol: 'DOGEUSDT', market: 'crypto', base: 'DOGE', quote: 'USDT', decimals: 5, pip: 0.00001, spread: 0.0003, volatility: 0.0012, minQty: 1, qtyStep: 1, binance: 'DOGEUSDT', startPrice: 0.32 },
  { symbol: 'AVAXUSDT', market: 'crypto', base: 'AVAX', quote: 'USDT', decimals: 3, pip: 0.001, spread: 0.00025, volatility: 0.001, minQty: 0.01, qtyStep: 0.01, binance: 'AVAXUSDT', startPrice: 38 },
  { symbol: 'LINKUSDT', market: 'crypto', base: 'LINK', quote: 'USDT', decimals: 3, pip: 0.001, spread: 0.00022, volatility: 0.0009, minQty: 0.01, qtyStep: 0.01, binance: 'LINKUSDT', startPrice: 21 },
  { symbol: 'TRXUSDT', market: 'crypto', base: 'TRX', quote: 'USDT', decimals: 5, pip: 0.00001, spread: 0.0002, volatility: 0.0007, minQty: 1, qtyStep: 1, binance: 'TRXUSDT', startPrice: 0.34 },
  { symbol: 'EURUSD', market: 'forex', base: 'EUR', quote: 'USD', decimals: 5, pip: 0.0001, spread: 0.00006, volatility: 0.00012, minQty: 1_000, qtyStep: 1_000, binance: null, startPrice: 1.0865 },
  { symbol: 'GBPUSD', market: 'forex', base: 'GBP', quote: 'USD', decimals: 5, pip: 0.0001, spread: 0.00008, volatility: 0.00013, minQty: 1_000, qtyStep: 1_000, binance: null, startPrice: 1.2712 },
  { symbol: 'USDJPY', market: 'forex', base: 'USD', quote: 'JPY', decimals: 3, pip: 0.01, spread: 0.00007, volatility: 0.00013, minQty: 1_000, qtyStep: 1_000, binance: null, startPrice: 154.3 },
  { symbol: 'XAUUSD', market: 'forex', base: 'XAU', quote: 'USD', decimals: 2, pip: 0.01, spread: 0.00007, volatility: 0.00018, minQty: 0.01, qtyStep: 0.01, binance: null, startPrice: 4_050 },
  { symbol: 'AAPL', market: 'stock', base: 'AAPL', quote: 'USD', decimals: 2, pip: 0.01, spread: 0.0002, volatility: 0.00055, minQty: 0.01, qtyStep: 0.01, binance: null, startPrice: 268.4 },
  { symbol: 'NVDA', market: 'stock', base: 'NVDA', quote: 'USD', decimals: 2, pip: 0.01, spread: 0.0002, volatility: 0.0008, minQty: 0.01, qtyStep: 0.01, binance: null, startPrice: 190.6 },
  { symbol: 'TSLA', market: 'stock', base: 'TSLA', quote: 'USD', decimals: 2, pip: 0.01, spread: 0.00025, volatility: 0.0009, minQty: 0.01, qtyStep: 0.01, binance: null, startPrice: 431.2 },
  { symbol: 'MSFT', market: 'stock', base: 'MSFT', quote: 'USD', decimals: 2, pip: 0.01, spread: 0.0002, volatility: 0.0005, minQty: 0.01, qtyStep: 0.01, binance: null, startPrice: 505.8 },
  { symbol: 'AMZN', market: 'stock', base: 'AMZN', quote: 'USD', decimals: 2, pip: 0.01, spread: 0.0002, volatility: 0.00065, minQty: 0.01, qtyStep: 0.01, binance: null, startPrice: 241.7 },
  { symbol: 'META', market: 'stock', base: 'META', quote: 'USD', decimals: 2, pip: 0.01, spread: 0.00025, volatility: 0.0007, minQty: 0.01, qtyStep: 0.01, binance: null, startPrice: 662.5 },
];

export const SYMBOL_MAP = new Map(SYMBOLS.map((s) => [s.symbol, s]));

export function getSymbol(symbol) {
  const entry = SYMBOL_MAP.get(symbol);
  if (!entry) throw new Error(`Unknown symbol: ${symbol}`);
  return entry;
}

export function quoteToUsd(symbol, price) {
  const sym = getSymbol(symbol);
  if (sym.quote === 'JPY') return 1 / price;
  return 1;
}

export function brokerMode() {
  const key = process.env.BINANCE_TESTNET_API_KEY;
  const secret = process.env.BINANCE_TESTNET_API_SECRET;
  return key && secret ? 'testnet' : 'paper';
}

/**
 * Where orders for each market go by default. A run can name a venue
 * explicitly; otherwise the market decides. Paper stays the fallback whenever
 * the chosen venue has no credentials.
 */
export const DEFAULT_VENUE = { crypto: 'binance', forex: 'exness', stock: 'exness' };

/** Market data provider per market. Crypto uses Binance's public API, which needs no key. */
export const DATA_PROVIDER = { crypto: 'binance', forex: 'oanda', stock: 'finnhub' };

export function marketVenue(market, env = process.env) {
  const override = env[`TICKDECK_VENUE_${String(market).toUpperCase()}`];
  return override || DEFAULT_VENUE[market] || 'paper';
}

/** A prediction at or above this confidence is executed without asking. */
export const GATE_DEFAULTS = Object.freeze({
  enabled: true,
  threshold: 70,
  maxPerScan: 3,
  timeframe: RECOMMEND_TIMEFRAME,
});

/** How often the auto gate rescans the universe while the EA is running. */
export const GATE_INTERVAL_MS = Math.max(15_000, Number(process.env.TICKDECK_GATE_INTERVAL_MS || 60_000));

/**
 * Daily profit aim. 75% is the middle of the 70–80% band the desk was asked
 * for; the target panel reports what that actually requires rather than
 * promising it.
 */
export const TARGET_DEFAULTS = Object.freeze({ enabled: true, dailyPct: 75, stopAtTarget: true });
