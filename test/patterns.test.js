import test from 'node:test';
import assert from 'node:assert/strict';
import * as db from '../src/db.js';
import { MIN_SAMPLE, historyBias, patternReport, summarise } from '../src/engine/patterns.js';

const HOUR = 3_600_000;
const OPENED = Date.parse('2026-11-20T00:00:00Z');

/** Store real closed position rows so the report reads what the bot would have written. */
function seeded(rows) {
  const database = db.openDb(':memory:');
  const run = db.createRun(database, {
    symbol: 'BTCUSDT', timeframe: '5m', strategy: 'ema_cross', params: {}, mode: 'paper', speed: 1, riskPct: 1,
  });
  rows.forEach((row, index) => {
    const position = db.insertPosition(database, {
      runId: run.id,
      symbol: row.symbol ?? 'BTCUSDT',
      side: row.side ?? 'long',
      qty: 1,
      entryPrice: 100,
      sl: 99,
      tp: 102,
      fee: 0,
      leverage: 2,
      extreme: 100,
      mode: 'paper',
    });
    db.closePositionRow(database, position.id, {
      exitPrice: 100, pnl: row.pnl, fee: 0, reason: row.reason ?? 'take profit',
    });
    const opened = OPENED + (row.openedHour ?? 10) * HOUR + index * 60_000;
    database.prepare('UPDATE positions SET opened_at = ?, closed_at = ? WHERE id = ?')
      .run(opened, opened + 30 * 60_000, position.id);
  });
  return database;
}

const wins = (n, pnl = 10) => Array.from({ length: n }, () => ({ pnl }));
const losses = (n, pnl = -5) => Array.from({ length: n }, () => ({ pnl }));

test('summarise scores wins, expectancy and profit factor', () => {
  const stats = summarise([...wins(3, 10), ...losses(1, -5)]);
  assert.equal(stats.trades, 4);
  assert.equal(stats.wins, 3);
  assert.equal(stats.winRate, 75);
  assert.equal(stats.net, 25);
  assert.equal(stats.avgPnl, 6.25);
  assert.equal(stats.profitFactor, 6);
});

test('no stored trades means no conclusions, just an honest advice line', () => {
  const database = seeded([]);
  const report = patternReport(database);
  assert.equal(report.overall.trades, 0);
  assert.deepEqual(report.conclusions, []);
  assert.equal(report.edges.length, 0);
  assert.match(report.advice, /No closed trades/);
  assert.deepEqual(historyBias(report), {});
  database.close();
});

test('a symbol and side with enough wins becomes an edge and tilts confidence', () => {
  const database = seeded([...wins(6), ...losses(2)]);
  const report = patternReport(database);
  assert.equal(report.overall.trades, 8);
  assert.equal(report.overall.winRate, 75);
  assert.equal(report.edges.length, 1);
  assert.equal(report.edges[0].label, 'BTCUSDT LONG');
  assert.equal(report.edges[0].verdict, 'edge');
  assert.match(report.conclusions[0].text, /6 of 8 wins \(75%\)/);
  assert.match(report.advice, /Lean on BTCUSDT LONG/);

  const bias = historyBias(report);
  assert.ok(bias['BTCUSDT|LONG'], 'bias keyed by symbol and side');
  assert.equal(bias['BTCUSDT|LONG'].n, 8);
  assert.ok(bias['BTCUSDT|LONG'].adj > 0, `expected a positive tilt, got ${bias['BTCUSDT|LONG'].adj}`);
  database.close();
});

test('losing patterns are named as leaks, not advice to follow', () => {
  const database = seeded(Array.from({ length: 6 }, () => ({ symbol: 'SOLUSDT', side: 'short', pnl: -4 })));
  const report = patternReport(database);
  assert.equal(report.edges.length, 0);
  assert.equal(report.leaks[0].label, 'SOLUSDT SHORT');
  assert.match(report.leaks[0].text, /loses money/);
  assert.match(report.advice, /Nothing in the stored trades is profitable yet/);
  assert.ok(historyBias(report)['SOLUSDT|SHORT'].adj < 0);
  database.close();
});

test('under the sample bar a group stays thin instead of becoming a pattern', () => {
  const database = seeded(wins(MIN_SAMPLE - 2));
  const report = patternReport(database);
  assert.equal(report.edges.length, 0);
  assert.equal(report.leaks.length, 0);
  assert.equal(report.conclusions.length, 1);
  assert.equal(report.conclusions[0].verdict, 'thin');
  assert.match(report.conclusions[0].text, /too few to judge/);
  assert.deepEqual(historyBias(report), {});
  database.close();
});

test('the report groups by symbol, side, strategy, session and exit', () => {
  const database = seeded([
    { pnl: 10, openedHour: 2, reason: 'take profit' },
    { pnl: -5, side: 'short', openedHour: 15, reason: 'stop loss' },
  ]);
  const report = patternReport(database);
  assert.equal(report.groups.symbol[0].key, 'BTCUSDT');
  assert.equal(report.groups.symbol[0].trades, 2);
  assert.equal(report.groups.symbolSide.length, 2);
  assert.equal(report.groups.strategy[0].label, 'ema_cross');
  assert.equal(report.groups.exit.find((g) => g.key === 'take profit').label, 'Take profit');
  assert.equal(report.groups.session.find((g) => g.key === 'asia').trades, 1);
  assert.equal(report.groups.session.find((g) => g.key === 'newyork').trades, 1);
  database.close();
});

test('the pattern index is idempotent and picks up a trade closed later', () => {
  const database = db.openDb(':memory:');
  const run = db.createRun(database, {
    symbol: 'BTCUSDT', timeframe: '5m', strategy: 'breakout', params: {}, mode: 'paper', speed: 1, riskPct: 1,
  });
  const open = (pnl) => db.insertPosition(database, {
    runId: run.id, symbol: 'BTCUSDT', side: 'long', qty: 1, entryPrice: 100, sl: 99, tp: 102, fee: 0, leverage: 2, extreme: 100, mode: 'paper',
  });

  const first = open(10);
  const second = open(-5);
  db.closePositionRow(database, first.id, { exitPrice: 102, pnl: 10, fee: 0, reason: 'take profit' });
  db.closePositionRow(database, second.id, { exitPrice: 99, pnl: -5, fee: 0, reason: 'stop loss' });

  assert.equal(db.refreshPatternIndex(database), 2, 'both closed trades are indexed once');
  assert.equal(db.refreshPatternIndex(database), 0, 'a repeat refresh adds nothing');
  assert.equal(db.patternIndexSize(database), 2);

  // A trade that closes after the first index run appears on the next one only.
  const third = open(7);
  assert.equal(db.refreshPatternIndex(database), 0, 'an open trade is not a document yet');
  db.closePositionRow(database, third.id, { exitPrice: 101, pnl: 7, fee: 0, reason: 'strategy exit' });
  assert.equal(db.refreshPatternIndex(database), 1);
  assert.equal(db.patternIndexSize(database), 3);

  const report = patternReport(database);
  assert.equal(report.overall.trades, 3);
  assert.equal(report.window.docs, 3);
  assert.equal(report.window.added, 0, 'the report refresh found nothing new');
  database.close();
});
