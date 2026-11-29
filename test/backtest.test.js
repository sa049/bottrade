import test from 'node:test';
import assert from 'node:assert/strict';
import { runBacktest } from '../src/engine/backtest.js';
import { backfillCandles } from '../src/market/simulator.js';
import { getStrategy } from '../src/strategies.js';

const candles = backfillCandles('EURUSD', 300_000, 900, 1_700_000_100_000, 1.0865);

test('every strategy survives a replay and returns the metrics the UI reads', () => {
  for (const id of Object.keys({ ema_cross: 1, breakout: 1, rsi_reversion: 1 })) {
    const result = runBacktest({ symbol: 'EURUSD', timeframe: '5m', candles, strategy: id, balance: 10_000, riskPct: 1 });
    assert.equal(result.strategy, id);
    assert.ok(result.bars > 0);
    assert.equal(result.curve.length, result.bars);
    assert.equal(result.trades.length, result.metrics.trades);
    for (const key of ['net', 'winRate', 'profitFactor', 'maxDrawdownPct', 'sharpe', 'avgTrade']) {
      assert.ok(Number.isFinite(result.metrics[key]), `${id} ${key} should be finite`);
    }
    assert.ok(result.metrics.winRate >= 0 && result.metrics.winRate <= 100);
    assert.ok(result.metrics.maxDrawdownPct >= 0);
    for (const trade of result.trades) {
      assert.ok(trade.entry > 0 && trade.exit > 0);
      assert.ok(Number.isFinite(trade.pnl));
      assert.ok(trade.side === 'long' || trade.side === 'short');
    }
    const last = result.curve.at(-1).equity;
    assert.ok(Math.abs(last - result.endBalance) < 1);
  }
});

test('ema_cross opens positions on a trending series', () => {
  const result = runBacktest({ symbol: 'EURUSD', timeframe: '5m', candles, strategy: 'ema_cross' });
  assert.ok(result.metrics.trades > 0, 'expected the EA to trade');
  const first = result.trades[0];
  if (first.side === 'long') {
    assert.ok(first.sl < first.entry);
    assert.ok(first.tp > first.entry);
  } else {
    assert.ok(first.sl > first.entry);
    assert.ok(first.tp < first.entry);
  }
});

test('a higher risk setting never shrinks the position', () => {
  const small = runBacktest({ symbol: 'EURUSD', timeframe: '5m', candles, strategy: 'breakout', riskPct: 0.5 });
  const big = runBacktest({ symbol: 'EURUSD', timeframe: '5m', candles, strategy: 'breakout', riskPct: 5 });
  assert.ok(small.trades.length > 0 && big.trades.length > 0);
  assert.ok(big.trades[0].qty >= small.trades[0].qty);
  assert.ok(Math.abs(big.metrics.net) >= Math.abs(small.metrics.net));
});

test('backtests reject empty input', () => {
  assert.throws(() => runBacktest({ symbol: 'EURUSD', timeframe: '1m', candles: [], strategy: 'ema_cross' }), /Not enough candles/);
});

test('strategies expose a parameter schema the dashboard can render', () => {
  const strategy = getStrategy('ema_cross');
  assert.ok(strategy.schema.length > 0);
  for (const field of strategy.schema) {
    assert.equal(typeof field.key, 'string');
    assert.ok(field.max > field.min);
    assert.ok(strategy.defaults[field.key] != null);
  }
});
