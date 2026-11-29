import test from 'node:test';
import assert from 'node:assert/strict';
import { recommendFor, scoreSeries } from '../src/engine/recommend.js';

const TF_MS = 300_000;

function candlesFrom(closes) {
  return closes.map((close, i) => {
    const open = i ? closes[i - 1] : close;
    return {
      openTime: i * TF_MS,
      open,
      high: Math.max(open, close) * 1.0004,
      low: Math.min(open, close) * 0.9996,
      close,
      volume: 100 + i,
      source: 'sim',
    };
  });
}

function trending(from, rate, bars = 140) {
  const closes = [];
  let price = from;
  for (let i = 0; i < bars; i += 1) {
    price *= 1 + rate;
    closes.push(price);
  }
  return candlesFrom(closes);
}

test('scoreSeries reads a clean uptrend as long', () => {
  const analysis = scoreSeries(trending(50_000, 0.0008));
  assert.ok(analysis, 'expected an analysis');
  assert.equal(analysis.direction, 'LONG');
  assert.ok(analysis.score >= 20, `score ${analysis.score} should clear the long band`);
  assert.ok(analysis.confidence >= 10 && analysis.confidence <= 92);
  assert.equal(analysis.reasons.length, 5);
  assert.ok(analysis.metrics.emaFast > analysis.metrics.emaSlow);
});

test('scoreSeries reads a clean downtrend as short', () => {
  const analysis = scoreSeries(trending(50_000, -0.0008));
  assert.equal(analysis.direction, 'SHORT');
  assert.ok(analysis.score <= -20);
  assert.ok(analysis.metrics.emaFast < analysis.metrics.emaSlow);
});

test('scoreSeries stays neutral on a flat market', () => {
  const closes = Array.from({ length: 140 }, (_, i) => 100 + (i % 2 ? 0.01 : -0.01));
  const analysis = scoreSeries(candlesFrom(closes));
  assert.equal(analysis.direction, 'WAIT');
  assert.ok(Math.abs(analysis.score) < 20);
});

test('scoreSeries refuses thin history', () => {
  assert.equal(scoreSeries(candlesFrom([100, 101, 102])), null);
});

test('recommendFor sizes a long with a stop below entry and a capped leverage', () => {
  const rec = recommendFor({
    symbol: 'BTCUSDT',
    candles: trending(50_000, 0.0008),
    equity: 10_000,
    riskPct: 1,
    maxLeverage: 5,
  });
  assert.equal(rec.direction, 'LONG');
  assert.equal(rec.side, 'long');
  assert.ok(rec.stop < rec.entry);
  assert.ok(rec.target > rec.entry);
  assert.ok(rec.leverage >= 1 && rec.leverage <= 5);
  assert.equal(rec.tradeable, true);
  assert.ok(rec.qty > 0);
  assert.ok(rec.margin > 0);
  assert.ok(rec.margin <= 3_000 + 0.5, `margin ${rec.margin} should stay inside 30% of equity`);
  assert.ok(rec.riskUsd <= 100 + 0.5, `risk ${rec.riskUsd} should stay inside 1% of equity`);
  assert.ok(['ema_cross', 'rsi_reversion', 'donchian_break'].includes(rec.strategyHint));
});

test('recommendFor returns a wait plan without levels', () => {
  const closes = Array.from({ length: 140 }, (_, i) => 100 + (i % 2 ? 0.01 : -0.01));
  const rec = recommendFor({ symbol: 'ETHUSDT', candles: candlesFrom(closes) });
  assert.equal(rec.direction, 'WAIT');
  assert.equal(rec.entry, null);
  assert.equal(rec.tradeable, false);
  assert.equal(rec.leverage, null);
});

test('recommendFor covers forex and shares, not just crypto', () => {
  const fx = recommendFor({ symbol: 'EURUSD', candles: trending(1.1, 0.0002) });
  assert.equal(fx.market, 'forex');
  assert.equal(fx.contract, 'EUR/USD');
  assert.equal(fx.venue, 'exness');
  const stock = recommendFor({ symbol: 'AAPL', candles: trending(200, 0.4) });
  assert.equal(stock.market, 'stock');
  assert.equal(stock.contract, 'AAPL shares');
});
