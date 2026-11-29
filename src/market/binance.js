import crypto from 'node:crypto';

const SPOT = 'https://api.binance.com/api/v3';
export const TESTNET = 'https://testnet.binance.vision/api/v3';

/** Binance signed-request query: sorted params, HMAC-SHA256 hex (documented scheme). */
export function sign(query, secret) {
  return crypto.createHmac('sha256', secret).update(query).digest('hex');
}

export function signedQuery(params, secret) {
  const query = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&');
  return `${query}&signature=${sign(query, secret)}`;
}

async function request(url, options = {}, timeout = 4000) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeout) });
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const message = body && body.msg ? body.msg : `HTTP ${res.status}`;
    const err = new Error(`Binance: ${message}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

export async function probe(timeout = 2500) {
  try {
    await request(`${SPOT}/ping`, {}, timeout);
    return true;
  } catch {
    return false;
  }
}

export function mapKline(row) {
  return {
    openTime: Number(row[0]),
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
    volume: Number(row[5]),
    closeTime: Number(row[6]),
    source: 'binance',
  };
}

export async function klines(symbol, interval, limit = 500) {
  const url = `${SPOT}/klines?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}`;
  const rows = await request(url, {}, 5000);
  return rows.map(mapKline);
}

export async function price(symbol) {
  const body = await request(`${SPOT}/ticker/price?symbol=${encodeURIComponent(symbol)}`);
  return Number(body.price);
}

export async function testnetOrder({ apiKey, apiSecret, symbol, side, quantity, clientOrderId, timeout = 6000 }) {
  const params = {
    symbol,
    side: side.toUpperCase(),
    type: 'MARKET',
    quantity,
    newOrderRespType: 'RESULT',
    timestamp: Date.now(),
    recvWindow: 5000,
    newClientOrderId: clientOrderId,
  };
  const body = signedQuery(params, apiSecret);
  return request(`${TESTNET}/order`, {
    method: 'POST',
    headers: {
      'X-MBX-APIKEY': apiKey,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  }, timeout);
}

export async function testnetAccount({ apiKey, apiSecret }) {
  const body = signedQuery({ timestamp: Date.now(), recvWindow: 5000 }, apiSecret);
  return request(`${TESTNET}/account?${body}`, { headers: { 'X-MBX-APIKEY': apiKey } }, 6000);
}
