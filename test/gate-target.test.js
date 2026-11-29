import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { BotManager } from '../src/engine/bot.js';
import * as db from '../src/db.js';
import { evaluateGate, normalizeGate } from '../src/engine/gate.js';
import { projectTarget, targetState, utcDayKey } from '../src/engine/target.js';

const TF = '5m';
const START = Date.parse('2026-11-27T12:00:00Z');

class FakeFeed extends EventEmitter {
  async subscribe() {}
  start() {}
  setSpeed() {}
  sourceOf() { return 'sim'; }
  snapshot(symbol) { return { symbol, timeframe: TF, price: 100, source: 'sim' }; }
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
  leverage: 2,
  qty: 0.001,
  strategyHint: 'trend',
  ...overrides,
});

function boot({ ideas = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-gate-'));
  const database = db.openDb(path.join(dir, 'desk.db'));
  const bars = Array.from({ length: 40 }, (_, i) => ({
    openTime: START + i * 300_000, open: 100, high: 100.4, low: 99.6, close: 100, volume: 10,
  }));
  for (const symbol of ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']) db.saveCandles(database, symbol, TF, bars);
  const manager = new BotManager({
    db: database,
    feed: new FakeFeed(),
    log: () => {},
    now: () => START + 60 * 60_000,
    notify: () => ({ sent: true }),
    scan: async () => ideas,
  });
  return { database, manager, dir };
}

async function start(desk) {
  await desk.manager.start({
    symbol: 'BTCUSDT',
    timeframe: TF,
    strategy: 'breakout',
    speed: 60,
    riskPct: 1,
    leverage: 2,
    risk: {
      maxPositions: 4, session: { enabled: false }, breakEven: { enabled: false }, trailing: { enabled: false },
    },
  });
}

test('gate rules: only ideas at or above the threshold are accepted', () => {
  const result = evaluateGate([
    idea('BTCUSDT', { confidence: 70 }),
    idea('ETHUSDT', { confidence: 69 }),
    idea('SOLUSDT', { confidence: 82, side: 'short', direction: 'SHORT' }),
    idea('XRPUSDT', { direction: 'WAIT', side: null }),
  ], { threshold: 70, maxPerScan: 3 });
  const bySymbol = Object.fromEntries(result.decisions.map((d) => [d.symbol, d]));
  assert.equal(bySymbol.BTCUSDT.accepted, true, 'exactly at the threshold passes');
  assert.equal(bySymbol.ETHUSDT.accepted, false);
  assert.match(bySymbol.ETHUSDT.reason, /below the 70% threshold/);
  assert.equal(bySymbol.SOLUSDT.accepted, true);
  assert.equal(bySymbol.XRPUSDT.accepted, false);
  assert.match(bySymbol.XRPUSDT.reason, /no tradeable side/);
  assert.deepEqual(result.accepted.map((d) => d.symbol), ['SOLUSDT', 'BTCUSDT'], 'highest confidence first');
});

test('gate rules: the per-scan cap keeps the strongest signals and explains the rest', () => {
  const result = evaluateGate(
    [idea('BTCUSDT', { confidence: 75 }), idea('ETHUSDT', { confidence: 90 }), idea('SOLUSDT', { confidence: 80 })],
    { threshold: 70, maxPerScan: 2 },
  );
  assert.deepEqual(result.accepted.map((d) => d.symbol), ['ETHUSDT', 'SOLUSDT']);
  const dropped = result.decisions.find((d) => d.symbol === 'BTCUSDT');
  assert.equal(dropped.accepted, false);
  assert.match(dropped.reason, /2-signal cap/);
});

test('gate settings are clamped to a usable range', () => {
  const gate = normalizeGate({ threshold: 5, maxPerScan: 99 });
  assert.equal(gate.threshold, 50);
  assert.equal(gate.maxPerScan, 10);
  assert.equal(normalizeGate({ threshold: 70 }).threshold, 70);
});

test('a gate run executes the 70%+ idea on the desk and logs every decision', { timeout: 30_000 }, async () => {
  const desk = boot({
    ideas: [idea('BTCUSDT', { confidence: 78 }), idea('ETHUSDT', { confidence: 55 })],
  });
  try {
    await start(desk);
    desk.manager.setGate({ threshold: 70, maxPerScan: 3 });
    const res = await desk.manager.runGate({ action: 'manual' });
    assert.equal(res.scanned, 2);
    assert.equal(res.accepted, 1);

    const open = db.openPositions(desk.database);
    assert.equal(open.length, 1, 'the 78% idea became a real position');
    assert.equal(open[0].symbol, 'BTCUSDT');

    const rows = db.recentGateDecisions(desk.database, 10);
    assert.equal(rows.length, 2, 'both ideas are auditable, taken or not');
    const btc = rows.find((r) => r.symbol === 'BTCUSDT');
    const eth = rows.find((r) => r.symbol === 'ETHUSDT');
    assert.equal(btc.accepted, 1);
    assert.equal(btc.executed, 1);
    assert.equal(btc.confidence, 78);
    assert.equal(eth.accepted, 0);
    assert.equal(eth.executed, 0);
    assert.match(eth.reason, /below the 70% threshold/);
  } finally {
    await desk.manager.stop('test done');
    desk.database.close();
    fs.rmSync(desk.dir, { recursive: true, force: true });
  }
});

test('a gate run with the gate switched off executes nothing', { timeout: 30_000 }, async () => {
  const desk = boot({ ideas: [idea('BTCUSDT', { confidence: 95 })] });
  try {
    await start(desk);
    desk.manager.setGate({ enabled: false });
    const res = await desk.manager.runGate({ action: 'manual' });
    assert.equal(res.accepted, 0);
    assert.equal(db.openPositions(desk.database).length, 0);
    const row = db.recentGateDecisions(desk.database, 1)[0];
    assert.equal(row.accepted, 0);
    assert.match(row.reason, /switched off/);
  } finally {
    await desk.manager.stop('test done');
    desk.database.close();
    fs.rmSync(desk.dir, { recursive: true, force: true });
  }
});

test('the projection names an unreachable target instead of promising it', () => {
  const weak = projectTarget({ winRate: 0.4, rr: 1.2, riskPct: 1, dailyPct: 75, tradesLeft: 20 });
  assert.ok(['out-of-reach', 'near-impossible', 'short-of-target', 'negative-edge'].includes(weak.verdict), weak.verdict);
  assert.notEqual(weak.verdict, 'on-track');

  const strong = projectTarget({ winRate: 0.95, rr: 3, riskPct: 1, dailyPct: 5, tradesLeft: 20 });
  assert.ok(Number.isFinite(strong.neededWinRate), 'needed win rate is a number, not a raw fraction claim');
  assert.equal(strong.verdict, 'on-track');
});

test('target state uses the day opening balance, survives a restart and reports progress', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-target-'));
  const database = db.openDb(path.join(dir, 'desk.db'));
  const now = Date.now();
  const close = (symbol, pnl, minutesAgo) => {
    const pos = db.insertPosition(database, {
      symbol, side: 'long', qty: 1, entryPrice: 100, leverage: 1, openedAt: now - minutesAgo - 60_000,
    });
    db.closePositionRow(database, pos.id, { exitPrice: 100 + pnl / 100, pnl, fee: 0, reason: pnl > 0 ? 'take profit' : 'stop' });
  };
  try {
    close('BTCUSDT', 300, 4);
    close('ETHUSDT', -100, 3);

    const first = targetState(database, { now, equity: 10_200, balance: 10_000, config: { dailyPct: 75 }, riskPct: 1 });
    assert.equal(first.day, utcDayKey(now));
    assert.equal(first.startBalance, 10_000);
    assert.equal(first.needed, 7_500);
    assert.equal(first.gained, 200);
    assert.equal(first.reached, false);
    assert.equal(first.stats.trades, 2);
    assert.equal(first.stats.wins, 1);
    assert.equal(first.stats.winRate, 0.5);
    assert.equal(first.progressPct, 2);

    const second = targetState(database, { now, equity: 10_050, balance: 9_000, config: { dailyPct: 75 } });
    assert.equal(second.startBalance, 10_000, 'a restart does not re-base the day');
  } finally {
    database.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
