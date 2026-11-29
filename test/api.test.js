import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startApp(dbPath) {
  const app = await createApp({ dbPath });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const get = async (route) => {
    const res = await fetch(base + route);
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    return body;
  };
  const post = async (route, body) => {
    const res = await fetch(base + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    const data = await res.json();
    return { status: res.status, data };
  };
  return { app, base, get, post };
}

test('end to end: a bot trades, the trade is in SQLite and survives a restart', { timeout: 90_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-'));
  const dbPath = path.join(dir, 'desk.db');
  let first = await startApp(dbPath);

  try {
    const health = await first.get('/api/health');
    assert.equal(health.ok, true);

    const started = await first.post('/api/bot/start', {
      symbol: 'EURUSD',
      timeframe: '1m',
      strategy: 'rsi_reversion',
      speed: 240,
      riskPct: 1,
    });
    assert.equal(started.status, 200);
    assert.equal(started.data.run.status, 'running');
    assert.equal(started.data.run.symbol, 'EURUSD');
    assert.equal(started.data.account.initialBalance, 10_000);

    // the chart gets real candles through the public API
    const chart = await first.get('/api/candles?symbol=EURUSD&timeframe=1m&limit=120');
    assert.ok(chart.candles.length > 60);
    assert.equal(chart.candles[0].open, chart.candles[0].open);
    assert.ok(chart.price > 0);

    // wait for the EA to open and close at least one trade
    let trades = [];
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && trades.length === 0) {
      await sleep(500);
      trades = await first.get('/api/trades?limit=5');
    }
    assert.ok(trades.length > 0, 'expected at least one closed trade');

    const trade = trades[0];
    assert.ok(trade.entry_price > 0);
    assert.ok(trade.exit_price > 0);
    assert.equal(trade.status, 'closed');
    assert.ok(Number.isFinite(trade.pnl));
    assert.ok(trade.close_reason);

    const row = first.app.db.prepare('SELECT * FROM positions WHERE id = ?').get(trade.id);
    assert.equal(row.status, 'closed');
    assert.equal(row.symbol, 'EURUSD');
    const candles = first.app.db.prepare('SELECT COUNT(*) AS n FROM candles').get();
    assert.ok(candles.n > 100);

    const stopped = await first.post('/api/bot/stop');
    assert.equal(stopped.data.run.status, 'stopped');
    const openAfterStop = await first.get('/api/positions');
    assert.equal(openAfterStop.open.length, 0);

    await first.app.close();
    first = null;

    // a fresh process on the same file still sees the trade
    const second = await startApp(dbPath);
    try {
      const reloaded = await second.get('/api/trades?limit=5');
      assert.ok(reloaded.some((t) => t.id === trade.id));
      const state = await second.get('/api/bot');
      assert.equal(state.run, null);
      assert.equal(state.account.initialBalance, 10_000);
    } finally {
      await second.app.close();
    }
  } finally {
    if (first) await first.app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('api rejects unknown symbols and timeframes', { timeout: 30_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-'));
  const { app, post, get } = await startApp(path.join(dir, 'desk.db'));
  try {
    const badSymbol = await post('/api/bot/start', { symbol: 'DOGEUSD', timeframe: '1m' });
    assert.equal(badSymbol.status, 400);
    assert.match(badSymbol.data.error, /Unknown symbol/);

    const badTf = await post('/api/bot/start', { symbol: 'EURUSD', timeframe: '7m' });
    assert.equal(badTf.status, 400);
    assert.match(badTf.data.error, /Unknown timeframe/);

    const badRoute = await post('/api/nope', {});
    assert.equal(badRoute.status, 404);

    const backtest = await post('/api/backtest', { symbol: 'EURUSD', timeframe: '5m', strategy: 'ema_cross', bars: 400 });
    assert.equal(backtest.status, 200);
    assert.ok(backtest.data.metrics.trades >= 1);
    assert.ok(backtest.data.curve.length > 0);

    const candles = await get('/api/candles?symbol=GBPUSD&timeframe=15m&limit=80');
    assert.equal(candles.symbol, 'GBPUSD');
    assert.ok(candles.candles.length > 20);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
