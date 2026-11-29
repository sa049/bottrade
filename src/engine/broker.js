import { FEE_BPS, MAX_LEVERAGE, getSymbol, quoteToUsd } from '../config.js';

function stepDecimals(step) {
  const text = String(step);
  const dot = text.indexOf('.');
  return dot === -1 ? 0 : text.length - dot - 1;
}

export function roundToStep(value, step) {
  const digits = stepDecimals(step);
  return Number((Math.floor(value / step + 1e-9) * step).toFixed(digits));
}

/** Spread plus a little adverse slippage, so paper fills are never optimistic. */
export function fillPrice(symbol, side, mid, rnd = Math.random) {
  const { spread } = getSymbol(symbol);
  const half = spread / 2;
  const slip = spread * 0.2 * rnd();
  const price = side === 'long' ? mid * (1 + half + slip) : mid * (1 - half - slip);
  return roundPrice(symbol, price);
}

export function exitFillPrice(symbol, side, mid, rnd = Math.random) {
  return fillPrice(symbol, side === 'long' ? 'short' : 'long', mid, rnd);
}

export function roundPrice(symbol, price) {
  const { decimals } = getSymbol(symbol);
  const factor = 10 ** decimals;
  return Math.round(price * factor) / factor;
}

/** Risk-based size: lose `riskPct` of balance if the stop is hit, capped by leverage. */
export function sizePosition({ symbol, balance, riskPct, entry, stop, leverage = MAX_LEVERAGE, notionalCap = null }) {
  const meta = getSymbol(symbol);
  const perUnitRisk = Math.abs(entry - stop) * quoteToUsd(symbol, entry);
  if (!(perUnitRisk > 0)) return 0;
  const riskUsd = (balance * riskPct) / 100;
  let qty = riskUsd / perUnitRisk;
  const cap = Math.min(balance * Math.max(1, leverage), notionalCap ?? Infinity);
  const maxQty = cap / (entry * quoteToUsd(symbol, entry));
  qty = Math.min(qty, maxQty);
  qty = roundToStep(qty, meta.qtyStep);
  return qty >= meta.minQty ? qty : 0;
}

export function grossPnlUsd({ symbol, side, qty, entry, exit }) {
  const direction = side === 'long' ? 1 : -1;
  const inQuote = (exit - entry) * qty * direction;
  return inQuote * quoteToUsd(symbol, exit);
}

export function feeUsd({ symbol, qty, price }) {
  return Math.abs(qty * price * quoteToUsd(symbol, price)) * (FEE_BPS / 10_000);
}

export function stopAndTarget(symbol, side, price, atrValue, slAtr = 1.5, tpAtr = 3) {
  const stopDistance = Math.max(atrValue * slAtr, price * getSymbol(symbol).spread * 2);
  const targetDistance = Math.max(atrValue * tpAtr, price * getSymbol(symbol).spread * 3);
  const dir = side === 'long' ? 1 : -1;
  return {
    sl: roundPrice(symbol, price - dir * stopDistance),
    tp: roundPrice(symbol, price + dir * targetDistance),
  };
}

export function unrealizedPnl(position, price) {
  const exit = exitFillPrice(position.symbol, position.side, price, () => 0);
  const gross = grossPnlUsd({ symbol: position.symbol, side: position.side, qty: position.qty, entry: position.entry_price, exit });
  const fees = feeUsd({ symbol: position.symbol, qty: position.qty, price: position.entry_price })
    + feeUsd({ symbol: position.symbol, qty: position.qty, price: exit });
  return gross - fees;
}
