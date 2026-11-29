import crypto from 'node:crypto';
import { getSymbol } from '../config.js';
import { normalizeCandles, requestJson } from './http.js';

/**
 * Bybit v5 REST. Market data works without keys; orders need
 * BYBIT_API_KEY / BYBIT_API_SECRET. Set BYBIT_TESTNET=1 to trade the demo
 * environment (api-testnet.bybit.com) instead of the live book.
 */
export const BYBIT_ENV = ['BYBIT_API_KEY', 'BYBIT_API_SECRET'];
const RECV_WINDOW = '5000';
const INTERVAL = { '1m': '1', '5m': '5', '15m': '15', '1h': '60' };

export function baseUrl(env = process.env) {
  if (env.BYBIT_BASE_URL) return env.BYBIT_BASE_URL.replace(/\/+$/, '');
  return env.BYBIT_TESTNET === '1' ? 'https://api-testnet.bybit.com' : 'https://api.bybit.com';
}

export function configured(env = process.env) {
  return Boolean(env.BYBIT_API_KEY && env.BYBIT_API_SECRET);
}

function sign(secret, payload) {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

async function signedRequest(env, path, { method = 'GET', params = {}, body = null, fetchImpl } = {}) {
  const timestamp = String(Date.now());
  const query = new URLSearchParams(params).toString();
  const bodyText = body == null ? '' : JSON.stringify(body);
  const payload = `${timestamp}${env.BYBIT_API_KEY}${RECV_WINDOW}${method === 'GET' ? query : bodyText}`;
  const headers = {
    'X-BAPI-API-KEY': env.BYBIT_API_KEY,
    'X-BAPI-TIMESTAMP': timestamp,
    'X-BAPI-RECV-WINDOW': RECV_WINDOW,
    'X-BAPI-SIGN': sign(env.BYBIT_API_SECRET, payload),
    'X-BAPI-SIGN-TYPE': '2',
  };
  const url = `${baseUrl(env)}${path}${method === 'GET' && query ? `?${query}` : ''}`;
  const data = await requestJson(url, { method, headers, body, fetchImpl });
  if (data && data.retCode !== 0) {
    throw new Error(`Bybit: ${data.retMsg || `retCode ${data.retCode}`}`);
  }
  return data?.result ?? {};
}

export async function probe(env = process.env) {
  const data = await requestJson(`${baseUrl(env)}/v5/market/time`);
  return { ok: data?.retCode === 0, serverTime: data?.time ?? null };
}

export async function klines(symbol, timeframe, limit = 200, { env = process.env, fetchImpl } = {}) {
  const meta = getSymbol(symbol);
  if (meta.market !== 'crypto') throw new Error(`Bybit quotes crypto pairs, not ${symbol}`);
  const interval = INTERVAL[timeframe];
  if (!interval) throw new Error(`Bybit does not serve ${timeframe} candles`);
  const url = `${baseUrl(env)}/v5/market/kline?category=linear&symbol=${meta.binance}&interval=${interval}&limit=${Math.min(limit, 1000)}`;
  const data = await requestJson(url, { fetchImpl });
  if (data?.retCode !== 0) throw new Error(`Bybit: ${data?.retMsg || 'kline request failed'}`);
  const rows = (data?.result?.list ?? []).map((row) => ({
    openTime: Number(row[0]),
    open: row[1],
    high: row[2],
    low: row[3],
    close: row[4],
    volume: row[5],
  }));
  return normalizeCandles(rows);
}

export async function account({ env = process.env, fetchImpl } = {}) {
  const result = await signedRequest(env, '/v5/account/wallet-balance', { params: { accountType: 'UNIFIED' }, fetchImpl });
  const wallet = result.list?.[0] ?? {};
  return {
    balance: Number(wallet.totalEquity ?? wallet.totalWalletBalance ?? 0),
    equity: Number(wallet.totalEquity ?? 0),
    currency: 'USDT',
  };
}

export async function order({ symbol, side, qty, sl = null, tp = null, reduceOnly = false }, { env = process.env, fetchImpl } = {}) {
  const meta = getSymbol(symbol);
  if (meta.market !== 'crypto') throw new Error(`Bybit trades crypto, not ${symbol}`);
  const body = {
    category: 'linear',
    symbol: meta.binance,
    side: side === 'long' ? 'Buy' : 'Sell',
    orderType: 'Market',
    qty: String(qty),
  };
  if (sl != null) body.stopLoss = String(sl);
  if (tp != null) body.takeProfit = String(tp);
  if (reduceOnly) body.reduceOnly = true;
  const result = await signedRequest(env, '/v5/order/create', { method: 'POST', body, fetchImpl });
  return { brokerOrderId: String(result.orderId ?? '') };
}
