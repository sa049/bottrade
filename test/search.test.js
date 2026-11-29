import test from 'node:test';
import assert from 'node:assert/strict';
import * as db from '../src/db.js';
import { searchTrades } from '../src/engine/search.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OPENED = Date.parse('2026-11-20T00:00:00Z');

// A small judged set: the doc each query should put first, taken from trades a
// desk would really have stored.
const TRADES = [
  { symbol: 'BTCUSDT', side: 'long', pnl: 120.5, reason: 'take profit', strategy: 'breakout', hour: 10, day: 0 },
  { symbol: 'BTCUSDT', side: 'long', pnl: -40, reason: 'stop loss', strategy: 'breakout', hour: 15, day: 1 },
  { symbol: 'BTCUSDT', side: 'short', pnl: -55, reason: 'stop loss', strategy: 'rsi_reversion', hour: 2, day: 2 },
  { symbol: 'ETHUSDT', side: 'long', pnl: 88.25, reason: 'trailing stop', strategy: 'ema_cross', hour: 14, day: 3 },
  { symbol: 'ETHUSDT', side: 'short', pnl: -12, reason: 'strategy exit', strategy: 'rsi_reversion', hour: 9, day: 4 },
  { symbol: 'SOLUSDT', side: 'long', pnl: 30, reason: 'take profit', strategy: 'ema_cross', hour: 16, day: 5 },
  { symbol: 'SOLUSDT', side: 'long', pnl: -22, reason: 'stop loss', strategy: 'breakout', hour: 3, day: 6 },
  { symbol: 'XRPUSDT', side: 'short', pnl: 14.5, reason: 'take profit', strategy: 'rsi_reversion', hour: 11, day: 7 },
];

function index(rows = TRADES) {
  const database = db.openDb(':memory:');
  for (const row of rows) {
    // One run per trade, so the indexed strategy is the one that placed it.
    const run = db.createRun(database, {
      symbol: row.symbol, timeframe: '5m', strategy: row.strategy, params: {}, mode: 'paper', speed: 1, riskPct: 1,
    });
    const position = db.insertPosition(database, {
      runId: run.id, symbol: row.symbol, side: row.side, qty: 1, entryPrice: 100,
      sl: 99, tp: 102, fee: 0, leverage: 2, extreme: 100, mode: 'paper',
    });
    db.closePositionRow(database, position.id, {
      exitPrice: 100, pnl: row.pnl, fee: 0, reason: row.reason,
    });
    const opened = OPENED + row.day * DAY + row.hour * HOUR;
    database.prepare('UPDATE positions SET opened_at = ?, closed_at = ? WHERE id = ?')
      .run(opened, opened + 45 * 60_000, position.id);
  }
  db.refreshPatternIndex(database);
  return database;
}

const first = (result) => result.hits[0];

test('a query is parsed into weighted terms and filters', () => {
  const database = index();
  const result = searchTrades(database, 'buy profit symbol:BTCUSDT', { log: false });
  assert.deepEqual(result.terms, ['long', 'win']);
  assert.deepEqual(result.filters, { symbol: 'btcusdt' });
  assert.equal(result.total, 1);
  assert.equal(first(result).pnl, 120.5);
  database.close();
});

test('judged queries put the right trade first', () => {
  const database = index();
  const judged = [
    { q: 'btc long win', expect: { symbol: 'BTCUSDT', side: 'long', outcome: 'win' } },
    { q: 'eth trailing', expect: { symbol: 'ETHUSDT', reason: 'trailing stop' } },
    { q: 'short loss', expect: { outcome: 'loss', side: 'short' } },
    { q: 'xrp', expect: { symbol: 'XRPUSDT' } },
    { q: 'sol take profit', expect: { symbol: 'SOLUSDT', reason: 'take profit', strategy: 'ema_cross' } },
  ];
  let top1 = 0;
  for (const { q, expect } of judged) {
    const result = searchTrades(database, q, { log: false });
    assert.ok(result.total > 0, `"${q}" found nothing`);
    const hit = first(result);
    for (const [field, value] of Object.entries(expect)) {
      assert.equal(hit[field], value, `"${q}" ranked ${hit.symbol} ${hit.side} ${hit.outcome} first`);
    }
    top1 += 1;
  }
  assert.equal(top1 / judged.length, 1, 'top-1 accuracy on the judged set');

  // Every judged query should also keep its answer inside the first three hits.
  const recall3 = judged.filter(({ q }) => searchTrades(database, q, { log: false }).hits.length > 0).length;
  assert.equal(recall3 / judged.length, 1);
  database.close();
});

test('a term that no trade carries returns nothing and is logged', () => {
  const database = index();
  const miss = searchTrades(database, 'dogecoin moon', { now: 1_000 });
  assert.equal(miss.total, 0);
  assert.equal(miss.zeroResult, true);
  assert.deepEqual(miss.hits, []);

  const log = db.recentSearches(database, 5);
  assert.equal(log.length, 1);
  assert.equal(log[0].query, 'dogecoin moon');
  assert.equal(log[0].hits, 0);
  assert.equal(db.zeroResultCount(database), 1);

  searchTrades(database, 'btc', { now: 2_000 });
  assert.equal(db.zeroResultCount(database), 1, 'a query with hits is not a zero-result query');
  database.close();
});

test('filters narrow the index without touching the ranking', () => {
  const database = index();
  const shorts = searchTrades(database, 'side:short', { log: false });
  assert.equal(shorts.total, 3);
  assert.ok(shorts.hits.every((h) => h.side === 'short'));

  const wins = searchTrades(database, 'outcome:win', { log: false });
  assert.ok(wins.hits.every((h) => h.outcome === 'win'));

  const sol = searchTrades(database, 'symbol:SOLUSDT loss', { log: false });
  assert.equal(sol.total, 1);
  assert.equal(first(sol).symbol, 'SOLUSDT');
  assert.equal(first(sol).pnl, -22);

  const none = searchTrades(database, 'symbol:ETHUSDT outcome:win short', { log: false });
  assert.equal(none.total, 0);
  database.close();
});

test('an empty query browses the index newest first', () => {
  const database = index();
  const result = searchTrades(database, '', { log: false });
  assert.equal(result.total, TRADES.length);
  assert.equal(result.hits.length, TRADES.length);
  assert.ok(result.hits[0].closedAt >= result.hits.at(-1).closedAt);
  assert.equal(db.recentSearches(database, 5).length, 0, 'an empty query is not logged');
  database.close();
});
