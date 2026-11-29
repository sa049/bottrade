import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { buildBriefing, describeMarket, ensureDailyNews, utcDay } from '../src/news.js';

const TF_MS = 3_600_000;

function hourly(closes) {
  return closes.map((close, i) => {
    const open = i ? closes[i - 1] : close;
    return {
      openTime: i * TF_MS,
      open,
      high: Math.max(open, close) * 1.001,
      low: Math.min(open, close) * 0.999,
      close,
      volume: 10,
      source: 'sim',
    };
  });
}

const rising = hourly(Array.from({ length: 120 }, (_, i) => 100 * (1 + i * 0.001)));
const fakeFeed = {
  async subscribe() {},
  snapshot: () => ({ candles: rising, source: 'sim', price: rising.at(-1).close }),
};

test('describeMarket measures the last 24 hourly bars', () => {
  const line = describeMarket({ symbol: 'BTCUSDT', candles: rising, source: 'sim' });
  assert.equal(line.symbol, 'BTCUSDT');
  assert.ok(line.changePct > 0);
  assert.equal(line.high > line.low, true);
  assert.equal(line.tone, 'up');
  assert.equal(line.source, 'sim');
});

test('buildBriefing turns markets, trades and an idea into a daily briefing', () => {
  const day = '2026-11-28';
  const briefing = buildBriefing({
    day,
    markets: [
      { symbol: 'BTCUSDT', last: 92_000, changePct: 2.4, high: 93_000, low: 89_000, rangePct: 4.4, volume: 1_000, source: 'sim', tone: 'up' },
      { symbol: 'ETHUSDT', last: 3_000, changePct: -0.6, high: 3_100, low: 2_950, rangePct: 5.1, volume: 500, source: 'sim', tone: 'down' },
    ],
    stats: { trades: 3, wins: 2, net: 42.18, fees: 0.3 },
    account: { balance: 10_042.18 },
    idea: {
      symbol: 'BTCUSDT', contract: 'BTCUSDT PERP', direction: 'LONG', leverage: 3,
      entry: 92_000, stop: 90_500, target: 96_500, margin: 306.67, riskUsd: 100,
      confidence: 71, reasons: ['EMA20 above EMA50 — trend up'],
    },
    generatedAt: Date.parse('2026-11-28T12:00:00Z'),
  });

  assert.equal(briefing.day, day);
  assert.match(briefing.title, /2026-11-28/);
  assert.match(briefing.title, /\+2\.40%/);
  assert.equal(briefing.items.length, 5);
  assert.equal(briefing.items[0].kind, 'market');
  assert.equal(briefing.items[2].kind, 'desk');
  assert.match(briefing.items[2].body, /\$10,042\.18/);
  assert.equal(briefing.items[3].kind, 'idea');
  assert.match(briefing.items[3].body, /Entry 92000/);
  assert.match(briefing.summary, /Crypto over the last 24h/);
  assert.match(briefing.summary, /Top futures idea: LONG BTCUSDT PERP/);
});

test('buildBriefing handles a quiet day', () => {
  const briefing = buildBriefing({
    day: '2026-11-29',
    markets: [],
    stats: { trades: 0, wins: 0, net: 0, fees: 0 },
    account: { balance: 10_000 },
  });
  assert.match(briefing.summary, /No market data/);
  assert.match(briefing.summary, /closed no trades/);
  assert.equal(briefing.items[0].kind, 'desk');
  assert.match(briefing.title, /daily desk briefing/);
});

test('ensureDailyNews stores one briefing per day and can refresh it', async () => {
  const database = openDb(':memory:');
  try {
    const day = utcDay();
    const first = await ensureDailyNews({
      database, feed: fakeFeed, day, symbols: ['BTCUSDT'], equity: 10_000, riskPct: 1,
      generatedAt: Date.parse(`${day}T09:00:00Z`),
    });
    assert.equal(first.cached, false);
    assert.equal(first.news.day, day);

    const again = await ensureDailyNews({ database, feed: fakeFeed, day, symbols: ['BTCUSDT'] });
    assert.equal(again.cached, true);
    assert.equal(again.news.title, first.news.title);

    const refreshed = await ensureDailyNews({
      database, feed: fakeFeed, day, symbols: ['BTCUSDT'], equity: 10_000, refresh: true,
      generatedAt: Date.parse(`${day}T18:00:00Z`),
    });
    assert.equal(refreshed.cached, false);
    assert.equal(refreshed.news.generated_at, Date.parse(`${day}T18:00:00Z`));
  } finally {
    database.close();
  }
});
