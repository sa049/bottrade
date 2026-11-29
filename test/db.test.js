import test from 'node:test';
import assert from 'node:assert/strict';
import { SYMBOLS } from '../src/config.js';
import {
  activeRun, addEquity, closePositionRow, closedPositions, createRun, equitySeries,
  getAccount, getCandles, getRun, insertPosition, openPositions, openDb, positionStats,
  saveCandles, setBalance, updateRun,
} from '../src/db.js';

function db() {
  return openDb(':memory:');
}

test('seeds symbols and the 10k account', () => {
  const database = db();
  const account = getAccount(database);
  assert.equal(account.balance, 10_000);
  assert.equal(account.currency, 'USD');
  const symbols = database.prepare('SELECT COUNT(*) AS n FROM symbols').get();
  assert.equal(symbols.n, SYMBOLS.length);
  assert.ok(SYMBOLS.some((s) => s.market === 'stock'), 'share symbols are part of the desk');
  database.close();
});

test('candles upsert on the same bucket and read back in order', () => {
  const database = db();
  const base = [{ openTime: 2000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10, source: 'sim' }];
  saveCandles(database, 'EURUSD', '1m', base);
  saveCandles(database, 'EURUSD', '1m', [{ ...base[0], close: 1.6 }]);
  saveCandles(database, 'EURUSD', '1m', [{ openTime: 1000, open: 0.9, high: 1.1, low: 0.8, close: 1, volume: 5, source: 'sim' }]);
  const candles = getCandles(database, 'EURUSD', '1m', 10);
  assert.equal(candles.length, 2);
  assert.equal(candles[0].openTime, 1000);
  assert.equal(candles[1].close, 1.6);
  database.close();
});

test('a position opens, closes and updates the balance', () => {
  const database = db();
  const run = createRun(database, {
    symbol: 'EURUSD', timeframe: '1m', strategy: 'ema_cross', params: { fast: 9 }, mode: 'paper', speed: 10, riskPct: 1,
  });
  assert.equal(run.status, 'running');
  assert.equal(activeRun(database).id, run.id);

  const position = insertPosition(database, {
    runId: run.id, symbol: 'EURUSD', side: 'long', qty: 10_000, entryPrice: 1.08, sl: 1.07, tp: 1.1,
  });
  assert.equal(openPositions(database, run.id).length, 1);

  const closed = closePositionRow(database, position.id, { exitPrice: 1.09, pnl: 96, fee: 4, reason: 'take profit' });
  assert.equal(closed.status, 'closed');
  assert.equal(closed.pnl, 96);
  assert.equal(openPositions(database, run.id).length, 0);
  assert.equal(closedPositions(database)[0].close_reason, 'take profit');

  const stats = positionStats(database);
  assert.equal(stats.trades, 1);
  assert.equal(stats.wins, 1);
  assert.equal(stats.net, 96);

  setBalance(database, 10_096);
  assert.equal(getAccount(database).balance, 10_096);

  const updated = updateRun(database, run.id, { status: 'stopped' });
  assert.equal(updated.status, 'stopped');
  assert.equal(activeRun(database), null);
  assert.equal(getRun(database, run.id).params.fast, 9);

  addEquity(database, { runId: run.id, equity: 10_096, balance: 10_096 });
  assert.equal(equitySeries(database).length, 1);
  database.close();
});
