import { atr, ema, highest, lowest, rsi } from './indicators.js';

/**
 * An EA is a pure function of the candle history plus the open position.
 * evaluate() returns { action: 'long' | 'short' | 'close' | null, reason, slAtr, tpAtr }.
 * The bot owns execution, sizing and risk; strategies only see closed candles.
 */

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

export const STRATEGIES = {
  ema_cross: {
    id: 'ema_cross',
    name: 'EMA cross + RSI filter',
    summary: 'Fast EMA crossing a slow EMA, filtered so crossovers are not bought into exhaustion.',
    defaults: { fast: 9, slow: 21, rsiPeriod: 14, rsiCap: 72, rsiFloor: 28, slAtr: 1.5, tpAtr: 3, atrPeriod: 14 },
    schema: [
      { key: 'fast', label: 'Fast EMA', min: 2, max: 50, step: 1 },
      { key: 'slow', label: 'Slow EMA', min: 5, max: 200, step: 1 },
      { key: 'rsiPeriod', label: 'RSI period', min: 2, max: 40, step: 1 },
      { key: 'rsiCap', label: 'RSI cap (no longs above)', min: 50, max: 95, step: 1 },
      { key: 'rsiFloor', label: 'RSI floor (no shorts below)', min: 5, max: 50, step: 1 },
      { key: 'slAtr', label: 'Stop (ATR x)', min: 0.3, max: 6, step: 0.1 },
      { key: 'tpAtr', label: 'Target (ATR x)', min: 0.3, max: 12, step: 0.1 },
    ],
    evaluate({ candles, position, params }) {
      const p = { ...this.defaults, ...params };
      if (candles.length < Math.max(p.slow, p.rsiPeriod) + 2) return { action: null };
      const closes = candles.map((c) => c.close);
      const fast = ema(closes, num(p.fast, 9));
      const slow = ema(closes, num(p.slow, 21));
      const rsiVals = rsi(closes, num(p.rsiPeriod, 14));
      const atrVals = atr(candles, num(p.atrPeriod, 14));
      const i = closes.length - 1;
      const atrNow = atrVals[i];
      if (!atrNow) return { action: null };

      const crossedUp = fast[i - 1] <= slow[i - 1] && fast[i] > slow[i];
      const crossedDown = fast[i - 1] >= slow[i - 1] && fast[i] < slow[i];
      const r = rsiVals[i];

      if (position) {
        const opposed = (position.side === 'long' && crossedDown) || (position.side === 'short' && crossedUp);
        if (opposed) return { action: 'close', reason: 'EMA cross reversed' };
        return { action: null };
      }
      if (crossedUp && r < num(p.rsiCap, 72)) {
        return { action: 'long', reason: `EMA${p.fast} crossed above EMA${p.slow}, RSI ${r.toFixed(1)}`, slAtr: p.slAtr, tpAtr: p.tpAtr };
      }
      if (crossedDown && r > num(p.rsiFloor, 28)) {
        return { action: 'short', reason: `EMA${p.fast} crossed below EMA${p.slow}, RSI ${r.toFixed(1)}`, slAtr: p.slAtr, tpAtr: p.tpAtr };
      }
      return { action: null };
    },
  },

  breakout: {
    id: 'breakout',
    name: 'Donchian breakout',
    summary: 'Buys a close above the last N highs, sells a close below the last N lows, trails with the opposite channel.',
    defaults: { lookback: 20, exitLookback: 10, slAtr: 1.2, tpAtr: 4, atrPeriod: 14 },
    schema: [
      { key: 'lookback', label: 'Breakout bars', min: 5, max: 120, step: 1 },
      { key: 'exitLookback', label: 'Exit channel bars', min: 3, max: 60, step: 1 },
      { key: 'slAtr', label: 'Stop (ATR x)', min: 0.3, max: 6, step: 0.1 },
      { key: 'tpAtr', label: 'Target (ATR x)', min: 0.3, max: 12, step: 0.1 },
    ],
    evaluate({ candles, position, params }) {
      const p = { ...this.defaults, ...params };
      const n = num(p.lookback, 20);
      const exitN = num(p.exitLookback, 10);
      if (candles.length < Math.max(n, exitN) + 5) return { action: null };
      const highs = candles.map((c) => c.high);
      const lows = candles.map((c) => c.low);
      const atrVals = atr(candles, num(p.atrPeriod, 14));
      const i = candles.length - 1;
      const close = candles[i].close;
      const atrNow = atrVals[i];
      if (!atrNow) return { action: null };

      if (position) {
        const exitLow = lowest(lows, exitN, i - 1);
        const exitHigh = highest(highs, exitN, i - 1);
        if (position.side === 'long' && close < exitLow) return { action: 'close', reason: `Close broke ${exitN}-bar low` };
        if (position.side === 'short' && close > exitHigh) return { action: 'close', reason: `Close broke ${exitN}-bar high` };
        return { action: null };
      }
      const upper = highest(highs, n, i - 1);
      const lower = lowest(lows, n, i - 1);
      if (close > upper) return { action: 'long', reason: `Close ${close} above ${n}-bar high ${upper.toFixed(5)}`, slAtr: p.slAtr, tpAtr: p.tpAtr };
      if (close < lower) return { action: 'short', reason: `Close ${close} below ${n}-bar low ${lower.toFixed(5)}`, slAtr: p.slAtr, tpAtr: p.tpAtr };
      return { action: null };
    },
  },

  rsi_reversion: {
    id: 'rsi_reversion',
    name: 'RSI mean reversion',
    summary: 'Fades stretched moves: buys oversold turns, sells overbought turns, exits at the mid line.',
    defaults: { period: 14, oversold: 30, overbought: 70, exitLevel: 50, slAtr: 2, tpAtr: 2.5, atrPeriod: 14 },
    schema: [
      { key: 'period', label: 'RSI period', min: 2, max: 40, step: 1 },
      { key: 'oversold', label: 'Oversold', min: 5, max: 45, step: 1 },
      { key: 'overbought', label: 'Overbought', min: 55, max: 95, step: 1 },
      { key: 'slAtr', label: 'Stop (ATR x)', min: 0.3, max: 6, step: 0.1 },
      { key: 'tpAtr', label: 'Target (ATR x)', min: 0.3, max: 12, step: 0.1 },
    ],
    evaluate({ candles, position, params }) {
      const p = { ...this.defaults, ...params };
      const period = num(p.period, 14);
      if (candles.length < period + 5) return { action: null };
      const closes = candles.map((c) => c.close);
      const vals = rsi(closes, period);
      const atrVals = atr(candles, num(p.atrPeriod, 14));
      const i = closes.length - 1;
      const r = vals[i];
      const prev = vals[i - 1];
      const atrNow = atrVals[i];
      if (r == null || prev == null || !atrNow) return { action: null };

      if (position) {
        if (position.side === 'long' && r >= num(p.exitLevel, 50)) return { action: 'close', reason: `RSI ${r.toFixed(1)} reached mid line` };
        if (position.side === 'short' && r <= num(p.exitLevel, 50)) return { action: 'close', reason: `RSI ${r.toFixed(1)} reached mid line` };
        return { action: null };
      }
      if (prev < num(p.oversold, 30) && r >= num(p.oversold, 30)) {
        return { action: 'long', reason: `RSI turned up from ${prev.toFixed(1)}`, slAtr: p.slAtr, tpAtr: p.tpAtr };
      }
      if (prev > num(p.overbought, 70) && r <= num(p.overbought, 70)) {
        return { action: 'short', reason: `RSI turned down from ${prev.toFixed(1)}`, slAtr: p.slAtr, tpAtr: p.tpAtr };
      }
      return { action: null };
    },
  },
};

export function strategyMeta() {
  return Object.values(STRATEGIES).map(({ id, name, summary, defaults, schema }) => ({ id, name, summary, defaults, schema }));
}

export function getStrategy(id) {
  const s = STRATEGIES[id];
  if (!s) throw new Error(`Unknown strategy: ${id}`);
  return s;
}
