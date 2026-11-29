import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { BotManager } from '../src/engine/bot.js';
import * as db from '../src/db.js';

const TF = '5m';
const SYMBOL = 'BTCUSDT';
const START = Date.parse('2026-11-27T12:00:00Z');

class FakeFeed extends EventEmitter {
  constructor(prices) {
    super();
    this.prices = prices;
    this.subscribed = [];
  }

  async subscribe(symbol) { this.subscribed.push(symbol); }
  start() {}
  setSpeed() {}
  sourceOf() { return 'sim'; }
  snapshot(symbol) { return { symbol, timeframe: TF, price: this.prices[symbol] ?? null, source: 'sim' }; }
}

const idea = (symbol, overrides = {}) => ({
  symbol,
  side: 'long',
  direction: 'LONG',
  score: 42,
  confidence: 71,
  tradeable: true,
  entry: 100,
  stop: 98,
  target: 105,
  leverage: 3,
  qty: 0.001,
  strategyHint: 'trend',
  ...overrides,
});

function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-submit-'));
  const database = db.openDb(path.join(dir, 'desk.db'));
  const bars = Array.from({ length: 40 }, (_, i) => ({
    openTime: START + i * 300_000,
    open: 100, high: 100.4, low: 99.6, close: 100, volume: 10,
  }));
  for (const symbol of [SYMBOL, 'ETHUSDT', 'SOLUSDT']) db.saveCandles(database, symbol, TF, bars);
  const feed = new FakeFeed({ [SYMBOL]: 100, ETHUSDT: 100, SOLUSDT: 100 });
  const manager = new BotManager({
    db: database,
    feed,
    log: () => {},
    now: () => START + 60 * 60_000,
    notify: () => ({ sent: true }),
  });
  return { database, feed, manager, dir };
}

async function start(desk, risk = {}) {
  await desk.manager.start({
    symbol: SYMBOL,
    timeframe: TF,
    strategy: 'breakout',
    speed: 60,
    riskPct: 1,
    leverage: 2,
    risk: { maxPositions: 2, session: { enabled: false }, breakEven: { enabled: false }, trailing: { enabled: false }, ...risk },
  });
}

test('submit all signals opens one position per idea and keeps the scan plan', { timeout: 30_000 }, async () => {
  const desk = boot();
  try {
    await start(desk);
    const res = await desk.manager.submitSignals([idea(SYMBOL), idea('ETHUSDT', { side: 'short', direction: 'SHORT' })]);
    assert.equal(res.scanned, 2);
    assert.equal(res.submitted.length, 2, JSON.stringify(res.skipped));
    assert.deepEqual(res.submitted.map((s) => s.symbol).sort(), ['BTCUSDT', 'ETHUSDT']);

    const open = db.openPositions(desk.database);
    assert.equal(open.length, 2);
    const btc = open.find((p) => p.symbol === SYMBOL);
    assert.equal(btc.side, 'long');
    assert.ok(btc.sl > 0 && btc.tp > btc.entry_price, 'scan stop and target carried over');
    assert.equal(btc.leverage, 3);
    assert.equal(open.find((p) => p.symbol === 'ETHUSDT').side, 'short');
    assert.deepEqual([...new Set(desk.feed.subscribed)], ['BTCUSDT', 'ETHUSDT'], 'each submitted symbol is subscribed for ticks');

    const signals = desk.database
      .prepare('SELECT * FROM signals WHERE run_id = ? ORDER BY id DESC LIMIT 10')
      .all(desk.manager.run.id);
    assert.ok(signals.some((s) => /scan submit/.test(s.reason)), 'the submit is recorded as a signal');
  } finally {
    await desk.manager.stop('test done');
    desk.database.close();
    fs.rmSync(desk.dir, { recursive: true, force: true });
  }
});

test('a second submit skips symbols that already hold a position', { timeout: 30_000 }, async () => {
  const desk = boot();
  try {
    await start(desk);
    await desk.manager.submitSignals([idea(SYMBOL)]);
    const again = await desk.manager.submitSignals([idea(SYMBOL)]);
    assert.equal(again.submitted.length, 0);
    assert.equal(again.skipped.length, 1);
    assert.match(again.skipped[0].reason, /already open/);
    assert.equal(db.openPositions(desk.database).length, 1);
  } finally {
    await desk.manager.stop('test done');
    desk.database.close();
    fs.rmSync(desk.dir, { recursive: true, force: true });
  }
});

test('the position cap and a WAIT idea are reported as skips, not errors', { timeout: 30_000 }, async () => {
  const desk = boot();
  try {
    await start(desk, { maxPositions: 1 });
    const res = await desk.manager.submitSignals([
      idea(SYMBOL),
      idea('ETHUSDT'),
      idea('SOLUSDT', { direction: 'WAIT', tradeable: false, side: null }),
    ]);
    assert.equal(res.submitted.length, 1);
    assert.equal(res.scanned, 2, 'WAIT ideas are not counted as signals');
    assert.equal(res.skipped.length, 1);
    assert.match(res.skipped[0].reason, /cap of 1/);
  } finally {
    await desk.manager.stop('test done');
    desk.database.close();
    fs.rmSync(desk.dir, { recursive: true, force: true });
  }
});

test('signals are refused when the desk is not running', async () => {
  const desk = boot();
  try {
    await assert.rejects(() => desk.manager.submitSignals([idea(SYMBOL)]), /Start the EA first/);
  } finally {
    desk.database.close();
    fs.rmSync(desk.dir, { recursive: true, force: true });
  }
});

test('each symbol tick manages its own position only', { timeout: 30_000 }, async () => {
  const desk = boot();
  try {
    await start(desk);
    await desk.manager.submitSignals([idea(SYMBOL, { stop: 90, target: 200 }), idea('ETHUSDT', { stop: 90, target: 120 })]);
    // A BTC tick past the ETH target must not close the ETH trade.
    await desk.manager.handleTick({ symbol: SYMBOL, timeframe: TF, price: 150 });
    assert.equal(db.openPositions(desk.database).length, 2, 'cross-symbol tick left the ETH position alone');
    await desk.manager.handleTick({ symbol: 'ETHUSDT', timeframe: TF, price: 150 });
    const open = db.openPositions(desk.database);
    assert.equal(open.length, 1);
    assert.equal(open[0].symbol, SYMBOL);
  } finally {
    await desk.manager.stop('test done');
    desk.database.close();
    fs.rmSync(desk.dir, { recursive: true, force: true });
  }
});
