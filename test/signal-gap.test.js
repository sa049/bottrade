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
  constructor(prices) { super(); this.prices = prices; }
  async subscribe() {}
  start() {}
  setSpeed() {}
  sourceOf() { return 'sim'; }
  snapshot(symbol) { return { symbol, timeframe: TF, price: this.prices[symbol] ?? null, source: 'sim' }; }
}

const idea = (symbol, overrides = {}) => ({
  symbol, side: 'long', direction: 'LONG', score: 42, confidence: 80, tradeable: true,
  entry: 100, stop: 98, target: 105, leverage: 2, qty: 0.001, strategyHint: 'trend', ...overrides,
});

async function boot(price) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-gap-'));
  const database = db.openDb(path.join(dir, 'desk.db'));
  const bars = Array.from({ length: 40 }, (_, i) => ({
    openTime: START + i * 300_000, open: 100, high: 100.4, low: 99.6, close: 100, volume: 10,
  }));
  db.saveCandles(database, SYMBOL, TF, bars);
  const manager = new BotManager({
    db: database, feed: new FakeFeed({ [SYMBOL]: price }), log: () => {},
    now: () => START + 3_600_000, notify: () => ({ sent: true }),
  });
  await manager.start({
    symbol: SYMBOL, timeframe: TF, strategy: 'breakout', speed: 60, riskPct: 1, leverage: 2,
    risk: { maxPositions: 2, session: { enabled: false }, breakEven: { enabled: false }, trailing: { enabled: false } },
  });
  return { database, manager, dir };
}

const close = async (desk) => {
  await desk.manager.stop('test done');
  desk.database.close();
  fs.rmSync(desk.dir, { recursive: true, force: true });
};

test('a gap between the scan and the fill never inverts the stop and target', { timeout: 30_000 }, async () => {
  const desk = await boot(120);
  try {
    const res = await desk.manager.submitSignals([idea(SYMBOL), idea('ETHUSDT', { side: 'short', direction: 'SHORT', symbol: 'ETHUSDT' })]);
    assert.equal(res.submitted.length, 2, JSON.stringify(res.skipped));

    for (const pos of db.openPositions(desk.database)) {
      if (pos.side === 'long') {
        assert.ok(pos.sl < pos.entry_price, `long stop ${pos.sl} sits below the fill ${pos.entry_price}`);
        assert.ok(pos.tp > pos.entry_price, `long target ${pos.tp} sits above the fill ${pos.entry_price}`);
      } else {
        assert.ok(pos.sl > pos.entry_price, `short stop ${pos.sl} sits above the fill ${pos.entry_price}`);
        assert.ok(pos.tp < pos.entry_price, `short target ${pos.tp} sits below the fill ${pos.entry_price}`);
      }
    }
    const long = db.openPositions(desk.database).find((p) => p.side === 'long');
    assert.ok(Math.abs((long.entry_price - long.sl) - 2) < 0.05, 'the scan stop distance is kept, re-anchored on the fill');
    assert.ok(Math.abs((long.tp - long.entry_price) - 5) < 0.2, 'the scan target distance is kept');
  } finally {
    await close(desk);
  }
});

test('garbled idea levels fall back to a fresh ATR stop and target', { timeout: 30_000 }, async () => {
  const desk = await boot(120);
  try {
    const bad = idea(SYMBOL, { stop: 130, target: 90 });
    const res = await desk.manager.submitSignals([bad]);
    assert.equal(res.submitted.length, 1, JSON.stringify(res.skipped));
    const pos = db.openPositions(desk.database)[0];
    assert.ok(pos.sl < pos.entry_price && pos.tp > pos.entry_price, `levels rebuilt: sl ${pos.sl} tp ${pos.tp} entry ${pos.entry_price}`);
  } finally {
    await close(desk);
  }
});
