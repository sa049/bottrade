import { getSymbol } from '../config.js';

/** Deterministic pseudo-random helpers: the same bucket always yields the same candle. */

export function hashSeed(text) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gauss(rnd) {
  let u = 0;
  let v = 0;
  while (u === 0) u = rnd();
  while (v === 0) v = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function simulatePath(symbol, bucket, tfMs, prevClose, steps = 40) {
  const meta = getSymbol(symbol);
  const rnd = mulberry32(hashSeed(`${symbol}:${bucket}:${tfMs}`));
  const sigma = meta.volatility * Math.sqrt(tfMs / 60_000) * (0.55 + rnd() * 0.9);
  const drift = (rnd() - 0.5) * sigma * 0.7;
  const stepSigma = sigma / Math.sqrt(steps);
  const path = [prevClose];
  let price = prevClose;
  for (let i = 1; i <= steps; i += 1) {
    price *= Math.exp(drift / steps + stepSigma * gauss(rnd));
    path.push(price);
  }
  const volume = Math.round((meta.market === 'crypto' ? 80 : 500) * (0.4 + rnd() * 1.8) * Math.sqrt(tfMs / 60_000));
  return { path, volume, rnd };
}

export function candleFromPath(path, upTo) {
  let high = -Infinity;
  let low = Infinity;
  for (let i = 0; i <= upTo; i += 1) {
    if (path[i] > high) high = path[i];
    if (path[i] < low) low = path[i];
  }
  return { open: path[0], high, low, close: path[upTo] };
}

export function generateCandle(symbol, bucket, tfMs, prevClose) {
  const { path, volume } = simulatePath(symbol, bucket, tfMs, prevClose);
  const ohlc = candleFromPath(path, path.length - 1);
  return { openTime: bucket, ...ohlc, volume, source: 'sim' };
}

export function startPrice(symbol) {
  return getSymbol(symbol).startPrice;
}

/**
 * Build `count` consecutive closed candles ending at `endBucket`.
 * Used to seed a new database with believable history for every symbol.
 */
/**
 * Extend history *backwards* so the newest generated candle lands exactly on
 * `firstClose`, keeping one continuous price series for deeper backtests.
 */
export function backfillBefore(symbol, tfMs, count, firstBucket, firstClose) {
  const out = [];
  let target = firstClose;
  for (let i = count; i >= 1; i -= 1) {
    const bucket = firstBucket - i * tfMs;
    const { path, volume } = simulatePath(symbol, bucket, tfMs, target);
    const ratios = path.map((p) => p / path[0]);
    const last = ratios.at(-1);
    const open = target / last;
    const high = target * (Math.max(...ratios) / last);
    const low = target * (Math.min(...ratios) / last);
    out.push({ openTime: bucket, open, high, low, close: target, volume, source: 'sim' });
    target = open;
  }
  return out;
}

export function backfillCandles(symbol, tfMs, count, endBucket, fromPrice) {
  const out = [];
  let close = fromPrice ?? startPrice(symbol);
  const first = endBucket - count * tfMs;
  for (let i = 0; i < count; i += 1) {
    const bucket = first + i * tfMs;
    const candle = generateCandle(symbol, bucket, tfMs, close);
    out.push(candle);
    close = candle.close;
  }
  return out;
}
