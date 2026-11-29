import test from 'node:test';
import assert from 'node:assert/strict';
import { atr, ema, highest, lowest, rsi, sma, trueRange } from '../src/indicators.js';

test('sma warms up and averages the window', () => {
  const out = sma([1, 2, 3, 4, 5], 3);
  assert.deepEqual(out, [null, null, 2, 3, 4]);
});

test('ema follows the recursive weight', () => {
  const out = ema([1, 2, 3, 4, 5], 3);
  assert.equal(out[0], 1);
  assert.ok(Math.abs(out[1] - 1.5) < 1e-9);
  assert.ok(Math.abs(out[2] - 2.25) < 1e-9);
  assert.ok(Math.abs(out[3] - 3.125) < 1e-9);
  assert.ok(Math.abs(out[4] - 4.0625) < 1e-9);
});

test('rsi is 0 on a fall and 100 on a rise', () => {
  const up = rsi(Array.from({ length: 40 }, (_, i) => 100 + i), 14);
  const down = rsi(Array.from({ length: 40 }, (_, i) => 100 - i), 14);
  assert.equal(up.at(-1), 100);
  assert.equal(down.at(-1), 0);
  const mixed = rsi([1, 2, 3, 2, 1, 2, 3, 4, 3, 2, 1, 2, 3, 4, 5, 4, 3], 14);
  assert.ok(mixed.at(-1) > 0 && mixed.at(-1) < 100);
});

test('true range and atr use the previous close', () => {
  const candles = [
    { high: 10, low: 8, close: 9 },
    { high: 12, low: 9, close: 11 },
  ];
  assert.deepEqual(trueRange(candles), [2, 3]);
  const flat = Array.from({ length: 20 }, () => ({ high: 10, low: 9, close: 9.5 }));
  const values = atr(flat, 14);
  assert.ok(Math.abs(values.at(-1) - 1) < 1e-9);
});

test('donchian helpers ignore the current bar when asked', () => {
  const highs = [1, 5, 2, 3];
  const lows = [0, 2, 1, 1.5];
  assert.equal(highest(highs, 2, 2), 5);
  assert.equal(lowest(lows, 2, 2), 1);
});
