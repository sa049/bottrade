import { getSymbol } from '../config.js';
import { normalizeCandles, requestJson } from './http.js';

/**
 * Finnhub covers US shares: quotes on the free plan, candles on paid plans
 * (the free key answers 403 for /stock/candle — the desk reports that instead
 * of inventing prices). Needs FINNHUB_API_KEY.
 */
export const FINNHUB_ENV = ['FINNHUB_API_KEY'];
const RESOLUTION = { '1m': '1', '5m': '5', '15m': '15', '1h': '60' };

export function baseUrl(env = process.env) {
  return (env.FINNHUB_BASE_URL || 'https://finnhub.io/api/v1').replace(/\/+$/, '');
}

export function configured(env = process.env) {
  return Boolean(env.FINNHUB_API_KEY);
}

function token(env, extra = {}) {
  return new URLSearchParams({ ...extra, token: env.FINNHUB_API_KEY }).toString();
}

async function call(env, path, params, { fetchImpl } = {}) {
  if (!configured(env)) {
    const err = new Error('Finnhub is not configured — set FINNHUB_API_KEY');
    err.missing = FINNHUB_ENV;
    throw err;
  }
  return requestJson(`${baseUrl(env)}${path}?${token(env, params)}`, { fetchImpl });
}

export async function probe(env = process.env) {
  const data = await call(env, '/quote', { symbol: 'AAPL' });
  return { ok: Number.isFinite(data?.c) && data.c > 0 };
}

export async function quote(symbol, { env = process.env, fetchImpl } = {}) {
  const meta = getSymbol(symbol);
  if (meta.market !== 'stock') throw new Error(`Finnhub quotes shares, not ${symbol}`);
  const data = await call(env, '/quote', { symbol }, { fetchImpl });
  if (!Number.isFinite(data?.c) || data.c <= 0) throw new Error(`Finnhub returned no price for ${symbol}`);
  return { price: Number(data.c), open: Number(data.o), high: Number(data.h), low: Number(data.l), prevClose: Number(data.pc) };
}

export async function candles(symbol, timeframe, limit = 300, { env = process.env, fetchImpl, now = Date.now() } = {}) {
  const meta = getSymbol(symbol);
  if (meta.market !== 'stock') throw new Error(`Finnhub serves shares, not ${symbol}`);
  const resolution = RESOLUTION[timeframe];
  if (!resolution) throw new Error(`Finnhub does not serve ${timeframe} candles`);
  const minutes = { '1m': 1, '5m': 5, '15m': 15, '1h': 60 }[timeframe];
  const to = Math.floor(now / 1000);
  const from = to - Math.min(Math.max(Number(limit) || 300, 10), 1000) * minutes * 60 - 3_600;
  const data = await call(env, '/stock/candle', { symbol, resolution, from, to }, { fetchImpl });
  if (data?.s !== 'ok' || !Array.isArray(data?.t)) {
    throw new Error(`Finnhub has no ${timeframe} candles for ${symbol} on this plan (${data?.s || 'empty response'})`);
  }
  return normalizeCandles(data.t.map((t, i) => ({
    openTime: t * 1000,
    open: data.o[i],
    high: data.h[i],
    low: data.l[i],
    close: data.c[i],
    volume: data.v?.[i] ?? 0,
  })));
}
