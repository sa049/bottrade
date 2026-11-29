import test from 'node:test';
import assert from 'node:assert/strict';
import {
  exitFillPrice, feeUsd, fillPrice, grossPnlUsd, roundToStep, sizePosition, stopAndTarget, unrealizedPnl,
} from '../src/engine/broker.js';

test('risk sizing respects the 1% risk and the leverage cap', () => {
  const qty = sizePosition({ symbol: 'EURUSD', balance: 10_000, riskPct: 1, entry: 1.0865, stop: 1.0855 });
  assert.equal(qty, 46_000); // 100 USD risk at 10 pips, capped by 5x notional on a 10k account
});

test('risk sizing returns 0 when the stop is at the entry', () => {
  assert.equal(sizePosition({ symbol: 'EURUSD', balance: 10_000, riskPct: 1, entry: 1.1, stop: 1.1 }), 0);
});

test('fills cross the spread in the right direction', () => {
  const mid = 1.0865;
  const buy = fillPrice('EURUSD', 'long', mid, () => 0);
  const sell = fillPrice('EURUSD', 'short', mid, () => 0);
  assert.ok(buy > mid);
  assert.ok(sell < mid);
  assert.ok(Math.abs(buy - mid) < mid * 0.0001);
  const closeLong = exitFillPrice('EURUSD', 'long', mid, () => 0);
  assert.ok(closeLong < mid);
});

test('pnl converts the quote currency to USD', () => {
  assert.ok(Math.abs(grossPnlUsd({ symbol: 'EURUSD', side: 'long', qty: 1_000, entry: 1.08, exit: 1.09 }) - 10) < 1e-9);
  const jpy = grossPnlUsd({ symbol: 'USDJPY', side: 'long', qty: 1_000, entry: 154, exit: 155 });
  assert.ok(Math.abs(jpy - 1000 / 155) < 1e-9);
  const short = grossPnlUsd({ symbol: 'EURUSD', side: 'short', qty: 1_000, entry: 1.09, exit: 1.08 });
  assert.ok(Math.abs(short - 10) < 1e-9);
});

test('fees are one basis point per side', () => {
  assert.ok(Math.abs(feeUsd({ symbol: 'EURUSD', qty: 1_000, price: 1.08 }) - 0.108) < 1e-9);
});

test('stops and targets sit on the right side of the entry', () => {
  const long = stopAndTarget('EURUSD', 'long', 1.1, 0.001, 2, 3);
  assert.ok(long.sl < 1.1 && long.tp > 1.1);
  const short = stopAndTarget('EURUSD', 'short', 1.1, 0.001, 2, 3);
  assert.ok(short.sl > 1.1 && short.tp < 1.1);
});

test('quantities round down to the symbol step', () => {
  assert.equal(roundToStep(4_6123.987, 1_000), 46_000);
  assert.equal(roundToStep(0.0234567, 0.001), 0.023);
});

test('unrealised pnl includes spread and both fees', () => {
  const position = { symbol: 'EURUSD', side: 'long', qty: 10_000, entry_price: 1.08, sl: 1.07, tp: 1.1 };
  const pnl = unrealizedPnl(position, 1.09);
  const gross = grossPnlUsd({ symbol: 'EURUSD', side: 'long', qty: 10_000, entry: 1.08, exit: exitFillPrice('EURUSD', 'long', 1.09, () => 0) });
  assert.ok(pnl < gross);
  assert.ok(pnl > 0);
});
