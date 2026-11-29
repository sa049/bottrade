import { getSymbol } from '../config.js';
import { normalizeCandles, requestJson } from './http.js';

/**
 * OANDA v20 REST — forex and metals. Works against the practice account by
 * default; OANDA_ENV=live switches to the funded environment.
 * Needs OANDA_API_TOKEN and OANDA_ACCOUNT_ID.
 */
export const OANDA_ENV = ['OANDA_API_TOKEN', 'OANDA_ACCOUNT_ID'];
const GRANULARITY = { '1m': 'M1', '5m': 'M5', '15m': 'M15', '1h': 'H1' };

export function baseUrl(env = process.env) {
  if (env.OANDA_API_URL) return env.OANDA_API_URL.replace(/\/+$/, '');
  return env.OANDA_ENV === 'live' ? 'https://api-fxtrade.oanda.com' : 'https://api-fxpractice.oanda.com';
}

export function configured(env = process.env) {
  return Boolean(env.OANDA_API_TOKEN && env.OANDA_ACCOUNT_ID);
}

export function instrument(symbol) {
  const meta = getSymbol(symbol);
  if (meta.market !== 'forex') throw new Error(`OANDA streams forex and metals, not ${symbol}`);
  return `${meta.base}_${meta.quote}`;
}

async function call(env, path, { method = 'GET', body = null, fetchImpl } = {}) {
  if (!configured(env)) {
    const err = new Error('OANDA is not configured — set OANDA_API_TOKEN and OANDA_ACCOUNT_ID');
    err.missing = OANDA_ENV;
    throw err;
  }
  return requestJson(`${baseUrl(env)}${path}`, {
    method,
    body,
    fetchImpl,
    headers: { Authorization: `Bearer ${env.OANDA_API_TOKEN}` },
  });
}

export async function probe(env = process.env) {
  const data = await call(env, `/v3/accounts/${env.OANDA_ACCOUNT_ID}/summary`);
  return { ok: Boolean(data?.account), currency: data?.account?.currency ?? null };
}

export async function account({ env = process.env, fetchImpl } = {}) {
  const data = await call(env, `/v3/accounts/${env.OANDA_ACCOUNT_ID}/summary`, { fetchImpl });
  const acct = data?.account ?? {};
  return {
    balance: Number(acct.balance ?? 0),
    equity: Number(acct.NAV ?? acct.balance ?? 0),
    currency: acct.currency ?? 'USD',
  };
}

export async function candles(symbol, timeframe, limit = 300, { env = process.env, fetchImpl } = {}) {
  const granularity = GRANULARITY[timeframe];
  if (!granularity) throw new Error(`OANDA does not serve ${timeframe} candles`);
  const count = Math.min(Math.max(Number(limit) || 300, 2), 5000);
  const url = `/v3/instruments/${instrument(symbol)}/candles?granularity=${granularity}&count=${count}&price=M`;
  const data = await call(env, url, { fetchImpl });
  const rows = (data?.candles ?? [])
    .filter((c) => c.complete !== false && c.mid)
    .map((c) => ({
      openTime: Date.parse(c.time),
      open: c.mid.o,
      high: c.mid.h,
      low: c.mid.l,
      close: c.mid.c,
      volume: c.volume,
    }));
  return normalizeCandles(rows);
}

export function toUnits(symbol, qty) {
  const units = Math.round(qty);
  if (!units) throw new Error(`${symbol}: ${qty} is below OANDA's one-unit minimum`);
  return units;
}

export async function order({ symbol, side, qty, sl = null, tp = null, reduceOnly = false }, { env = process.env, fetchImpl } = {}) {
  // Closing a position is the opposite order: a long is reduced by selling, a
  // short by buying. REDUCE_ONLY keeps the closing order from opening anything.
  const signed = side === 'long' ? 1 : -1;
  const order = {
    type: 'MARKET',
    instrument: instrument(symbol),
    units: String(signed * toUnits(symbol, qty)),
    timeInForce: 'FOK',
    positionFill: reduceOnly ? 'REDUCE_ONLY' : 'DEFAULT',
  };
  if (sl != null) order.stopLossOnFill = { price: String(sl), timeInForce: 'GTC' };
  if (tp != null) order.takeProfitOnFill = { price: String(tp), timeInForce: 'GTC' };
  const data = await call(env, `/v3/accounts/${env.OANDA_ACCOUNT_ID}/orders`, { method: 'POST', body: { order }, fetchImpl });
  const fill = data?.orderFillTransaction;
  if (!fill) {
    const rejected = data?.orderRejectTransaction;
    throw new Error(`OANDA rejected the order: ${rejected?.rejectReason || 'no fill returned'}`);
  }
  return { brokerOrderId: String(fill.id), fillPrice: Number(fill.price) || null };
}
