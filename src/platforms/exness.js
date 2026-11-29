import { getSymbol } from '../config.js';
import { requestJson } from './http.js';

/**
 * Exness runs on MetaTrader 5, which has no public REST API: every MT5 order
 * goes through a terminal. TickDeck therefore speaks a small JSON protocol to
 * an MT5 bridge the trader runs next to the terminal (scripts/mt5-bridge):
 *
 *   GET  /account                  -> { login, server, currency, balance, equity }
 *   POST /order {symbol, side, volume, sl, tp, comment, deviation}
 *                                  -> { ticket, price, volume }
 *   POST /close {ticket, volume}   -> { ticket, price }
 *   GET  /ping                     -> { ok: true }
 *
 * `volume` is in lots (0.01 = the usual Exness minimum), `side` is buy|sell.
 * Auth is `Authorization: Bearer $EXNESS_BRIDGE_TOKEN`.
 */
export const EXNESS_ENV = ['EXNESS_BRIDGE_URL', 'EXNESS_BRIDGE_TOKEN'];
export const EXNESS_TIMEOUT_MS = 8_000;
/** Units per lot, so the desk's risk-based size can be sent as an MT5 volume. */
export function lotUnits(symbol) {
  const meta = getSymbol(symbol);
  if (meta.market === 'forex') return meta.base === 'XAU' ? 100 : 100_000;
  return 1;
}
const round2 = (n) => Math.round(n * 100) / 100;

export function configured(env = process.env) {
  return Boolean(env.EXNESS_BRIDGE_URL && env.EXNESS_BRIDGE_TOKEN);
}

function call(env, path, { method = 'GET', body = null } = {}) {
  if (!configured(env)) {
    const err = new Error('Exness bridge is not configured — set EXNESS_BRIDGE_URL and EXNESS_BRIDGE_TOKEN');
    err.missing = EXNESS_ENV;
    throw err;
  }
  const base = env.EXNESS_BRIDGE_URL.replace(/\/+$/, '');
  return requestJson(`${base}${path}`, {
    method,
    body,
    timeoutMs: EXNESS_TIMEOUT_MS,
    headers: { Authorization: `Bearer ${env.EXNESS_BRIDGE_TOKEN}` },
  });
}

export async function account(env = process.env) {
  const data = await call(env, '/account');
  return {
    login: data.login ?? null,
    server: data.server ?? null,
    currency: data.currency ?? 'USD',
    balance: Number(data.balance),
    equity: Number(data.equity ?? data.balance),
  };
}

export async function probe(env = process.env) {
  const data = await call(env, '/ping');
  return { ok: data?.ok !== false };
}

/** Volume in lots for a size in instrument units. */
export function toLots(symbol, qty) {
  const lots = round2(qty / lotUnits(symbol));
  if (!(lots >= 0.01)) {
    throw new Error(`${symbol}: ${qty} units is below the Exness 0.01 lot minimum (${lotUnits(symbol)} units per lot)`);
  }
  return lots;
}

export async function order({ symbol, side, qty, sl = null, tp = null, comment = 'tickdeck' }, env = process.env) {
  const meta = getSymbol(symbol);
  if (!['forex', 'stock'].includes(meta.market)) throw new Error(`Exness bridge trades forex and shares, not ${meta.market}`);
  const res = await call(env, '/order', {
    method: 'POST',
    body: {
      symbol: meta.base === 'XAU' ? 'XAUUSD' : symbol,
      side: side === 'long' ? 'buy' : 'sell',
      volume: toLots(symbol, qty),
      sl,
      tp,
      comment: String(comment).slice(0, 26),
      deviation: 20,
    },
  });
  return { brokerOrderId: String(res.ticket ?? ''), fillPrice: Number(res.price) || null, volume: Number(res.volume) || null };
}

export async function close({ symbol, brokerOrderId, qty = null }, env = process.env) {
  if (!brokerOrderId) throw new Error('Exness close needs the ticket returned when the position was opened');
  const res = await call(env, '/close', {
    method: 'POST',
    body: { ticket: Number(brokerOrderId), volume: qty == null ? null : toLots(symbol, qty) },
  });
  return { brokerOrderId: String(res.ticket ?? brokerOrderId), fillPrice: Number(res.price) || null };
}
