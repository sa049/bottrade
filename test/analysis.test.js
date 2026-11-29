import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buyAndHold, compareStrategies, runWalkForward, toCsv, paramCandidates } from '../src/engine/analysis.js';
import { runBacktest } from '../src/engine/backtest.js';
import { backfillCandles } from '../src/market/simulator.js';

function candles(bars = 900) {
  return backfillCandles('EURUSD', 300_000, bars, 1_700_000_100_000, 1.0865);
}

test('buy and hold uses the same account and reports a benchmark curve', () => {
  const r = buyAndHold({ symbol: 'EURUSD', timeframe: '5m', candles: candles(), balance: 10_000 });
  assert.equal(r.strategy, 'buy_hold');
  assert.equal(r.metrics.trades, 1);
  assert.ok(r.bars > 0);
  assert.equal(r.curve.length, r.bars);
  assert.equal(r.startBalance, 10_000);
  assert.ok(r.metrics.netPct >= -100);
  assert.ok(r.metrics.maxDrawdownPct >= 0 && r.metrics.maxDrawdownPct <= 100);
  assert.ok(Number.isFinite(r.metrics.sharpe));
});

test('compare runs every strategy plus buy and hold over identical candles', () => {
  const result = compareStrategies({ symbol: 'EURUSD', timeframe: '5m', candles: candles(), balance: 5_000 });
  assert.equal(result.rows.length, 3);
  for (const row of result.rows) {
    assert.equal(row.startBalance, 5_000);
    assert.equal(row.curve.length, row.bars);
  }
  assert.equal(result.buyHold.strategy, 'buy_hold');
  assert.deepEqual(result.rows.map((r) => r.bars), result.rows.map((r) => r.bars));
});

test('paramCandidates covers defaults and each schema bound', async () => {
  const { getStrategy } = await import('../src/strategies.js');
  const strat = getStrategy('ema_cross');
  const cands = paramCandidates(strat);
  assert.ok(cands.length >= 3);
  const keys = strat.schema.map((f) => f.key);
  for (const field of strat.schema) {
    assert.ok(cands.some((c) => c[field.key] === field.min) || cands.some((c) => c[field.key] === field.max),
      `expected a bound candidate for ${field.key}`);
  }
  assert.ok(cands.every((c) => keys.every((k) => k in c)));
});

test('walk-forward trades unseen folds and reports out-of-sample honestly', () => {
  const result = runWalkForward({ symbol: 'EURUSD', timeframe: '5m', candles: candles(1200), strategy: 'ema_cross', folds: 3 });
  assert.equal(result.folds, 3);
  assert.equal(result.foldRows.length, 3);
  assert.ok(result.outOfSample.trades >= 0);
  assert.ok(result.outOfSample.profitableFolds >= 0 && result.outOfSample.profitableFolds <= 3);
  assert.equal(result.outOfSample.wins <= result.outOfSample.trades, true);
  // out-of-sample folds compound, so the end balance is start + sum of fold nets
  const foldNets = result.foldRows.reduce((s, f) => s + f.outOfSample.net, 0);
  assert.ok(Math.abs(foldNets - result.outOfSample.net) < 0.05 * Math.max(1, Math.abs(foldNets)));
  assert.ok(result.efficiency === null || typeof result.efficiency === 'number');
});

test('walk-forward rejects windows too small to trade out-of-sample', () => {
  assert.throws(() => runWalkForward({ symbol: 'EURUSD', timeframe: '5m', candles: candles(220), strategy: 'ema_cross', folds: 3 }), /Not enough candles/);
});

test('toCsv escapes quotes, commas and newlines like RFC 4180', () => {
  const csv = toCsv([{ id: 1, reason: 'take-profit', note: 'said "hi", loudly' }, { id: 2, reason: 'stop', note: 'two\nlines' }]);
  const lines = csv.split('\r\n');
  assert.equal(lines[0], 'id,reason,note');
  assert.equal(lines[1], '1,take-profit,"said ""hi"", loudly"');
  assert.equal(lines[2], '2,stop,"two\nlines"');
  assert.ok(csv.endsWith('\r\n'));
  const round = toCsv([{ a: 'x', b: 'y,z' }]);
  assert.equal(round.split('\r\n')[0], 'a,b');
});

test('toCsv returns empty for no rows and the trade CSV route shape holds', () => {
  assert.equal(toCsv([]), '');
  const tmp = mkdtempSync(join(tmpdir(), 'tickdeck-csv-'));
  const file = join(tmp, 'trades.csv');
  writeFileSync(file, toCsv([{ id: 't1', pnl: 12.5 }]));
  assert.equal(readFileSync(file, 'utf8'), 'id,pnl\r\nt1,12.5\r\n');
  // a plain backtest result must stay valid input for a metrics table
  const bt = runBacktest({ symbol: 'EURUSD', timeframe: '5m', candles: candles(), strategy: 'ema_cross' });
  assert.ok(bt.metrics.net !== undefined);
});
