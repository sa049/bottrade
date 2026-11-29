import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import * as db from '../src/db.js';
import { BotManager } from '../src/engine/bot.js';
import { atr } from '../src/indicators.js';

const SYMBOL = 'EURUSD';
const TF = '1m';
const START = Date.parse('2026-11-27T00:00:00Z');

/** A feed that never moves on its own: the test decides every price. */
class FakeFeed extends EventEmitter {
  constructor(prices = {}) {
    super();
    this.prices = prices;
  }

  async subscribe() {}
  start() {}
  setSpeed() {}
  sourceOf() { return 'sim'; }
  snapshot(symbol) { return { symbol, timeframe: TF, price: this.prices[symbol] ?? null, source: 'sim' }; }
}

/** Rising bars: every close clears the previous 20-bar high, so breakout keeps signalling. */
function series(count) {
  return Array.from({ length: count }, (_, i) => {
    const close = 1.1 + i * 0.001;
    return {
      openTime: START + i * 60_000,
      open: close - 0.0004,
      high: close + 0.0002,
      low: close - 0.0002,
      close,
      volume: 100,
    };
  });
}

function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-risk-'));
  const database = db.openDb(path.join(dir, 'desk.db'));
  const feed = new FakeFeed({ [SYMBOL]: 1.1 });
  const notifications = [];
  const events = [];
  let clock = Date.parse('2026-11-27T12:00:00Z');
  const manager = new BotManager({
    db: database,
    feed,
    log: () => {},
    now: () => clock,
    notify: (payload) => {
      notifications.push(payload);
      return { sent: true };
    },
  });
  manager.on('log', (e) => events.push(e));
  /** Store bars and keep the fake last price on the final close, like a real feed. */
  const saveSeries = (count) => {
    const bars = series(count);
    db.saveCandles(database, SYMBOL, TF, bars);
    feed.prices[SYMBOL] = bars.at(-1).close;
    return bars;
  };
  const candles = saveSeries(35);
  return {
    database,
    feed,
    manager,
    notifications,
    events,
    candles,
    saveSeries,
    get clock() { return clock; },
    setClock(value) { clock = value; },
    async cleanup() {
      await manager.stop('test done');
      database.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('a losing streak stops the bot at the daily loss limit and says why', { timeout: 30_000 }, async () => {
  const desk = boot();
  try {
    await desk.manager.start({
      symbol: SYMBOL,
      timeframe: TF,
      strategy: 'breakout',
      speed: 240,
      riskPct: 5,
      leverage: 5,
      risk: { dailyLossPct: 0.5, breakEven: { enabled: false }, trailing: { enabled: false } },
    });
    await desk.manager.handleCandle({ symbol: SYMBOL, timeframe: TF });
    const [position] = db.openPositions(desk.database, desk.manager.run.id);
    assert.ok(position, 'the breakout opened a position');
    assert.equal(position.extreme, desk.candles.at(-1).close, 'high-water mark starts at the entry bar');

    const before = desk.manager.state();
    assert.equal(before.risk.dailyLossPct, 0.5);
    assert.equal(before.risk.breakEven.enabled, false);
    assert.equal(before.halted, null);

    // stop the trade out at its stop: one real loss, then the risk check runs
    desk.feed.prices[SYMBOL] = Number(position.sl) - 0.001;
    await desk.manager.handleTick({ symbol: SYMBOL, timeframe: TF, price: desk.feed.prices[SYMBOL] });

    const state = desk.manager.state();
    assert.equal(state.run.status, 'stopped');
    assert.equal(state.openPositions.length, 0);
    const closed = db.closedPositions(desk.database, 1)[0];
    assert.equal(closed.status, 'closed');
    assert.ok(closed.pnl < 0, `expected a loss, got ${closed.pnl}`);

    assert.ok(state.halted, 'a halt should be recorded');
    assert.match(state.halted.reason, /Daily loss limit hit/);
    assert.match(state.halted.reason, /Trading stopped/);
    assert.ok(state.daily.pnl <= -state.daily.limit, `${state.daily.pnl} should breach ${-state.daily.limit}`);
    assert.equal(state.daily.usedPct, 100);

    const messages = desk.events.map((e) => e.message).join('\n');
    assert.match(messages, /Daily loss limit hit/);
    assert.ok(desk.notifications.some((n) => /trading halted/i.test(n.title)), 'the phone is told why');
    assert.equal(desk.feed.speed ?? 1, 1);

    // a restart cannot walk around the limit
    await assert.rejects(
      desk.manager.start({ symbol: SYMBOL, timeframe: TF, strategy: 'breakout' }),
      /daily loss limit/i,
    );
    // an explicit override can
    await desk.manager.start({ symbol: SYMBOL, timeframe: TF, strategy: 'breakout', overrideHalt: true });
    assert.equal(desk.manager.state().run.status, 'running');
    assert.equal(desk.manager.state().halted, null);
  } finally {
    await desk.cleanup();
  }
});

test('break-even and trailing stops tighten the stop, then exit on the trail', { timeout: 30_000 }, async () => {
  const desk = boot();
  try {
    await desk.manager.start({
      symbol: SYMBOL,
      timeframe: TF,
      strategy: 'breakout',
      speed: 240,
      riskPct: 1,
      leverage: 2,
      risk: { dailyLossPct: 0 },
    });
    await desk.manager.handleCandle({ symbol: SYMBOL, timeframe: TF });
    const [position] = db.openPositions(desk.database, desk.manager.run.id);
    assert.ok(position);
    assert.equal(position.be_moved, 0);
    assert.equal(position.trail_active, 0);

    const atrNow = atr(desk.candles, 14).at(-1);
    assert.ok(atrNow > 0);

    const runUp = position.entry_price + atrNow * 3;
    desk.feed.prices[SYMBOL] = runUp;
    await desk.manager.handleTick({ symbol: SYMBOL, timeframe: TF, price: runUp });

    const live = db.getPosition(desk.database, position.id);
    assert.equal(live.status, 'open');
    assert.equal(live.be_moved, 1, 'break-even should be marked');
    assert.equal(live.trail_active, 1, 'the trail should be active');
    assert.ok(live.sl > position.sl, 'the stop must move up');
    assert.ok(live.sl > position.entry_price, 'and past break-even');
    assert.ok(Math.abs(live.sl - (runUp - atrNow * 1.2)) < 1e-9, `trail SL ${live.sl} vs ${runUp - atrNow * 1.2}`);
    assert.equal(live.extreme, runUp, 'the high-water mark is stored');
    assert.match(desk.events.map((e) => e.message).join('\n'), /trailing stop: SL/);

    desk.feed.prices[SYMBOL] = live.sl;
    await desk.manager.handleTick({ symbol: SYMBOL, timeframe: TF, price: live.sl });
    const closed = db.getPosition(desk.database, position.id);
    assert.equal(closed.status, 'closed');
    assert.equal(closed.close_reason, 'trailing stop');
    assert.ok(closed.pnl > 0, 'a trailed trade exits in profit');

    const fills = desk.notifications.map((n) => n.title);
    assert.ok(fills.some((t) => /LONG EURUSD$/.test(t)), `fill notification missing: ${fills.join(' | ')}`);
    assert.ok(fills.some((t) => /closed/.test(t)), 'close notification missing');
  } finally {
    await desk.cleanup();
  }
});

test('the session filter blocks new entries but never blocks an exit', { timeout: 30_000 }, async () => {
  const desk = boot();
  try {
    desk.setClock(Date.parse('2026-01-10T12:00:00Z')); // Saturday
    await desk.manager.start({
      symbol: SYMBOL,
      timeframe: TF,
      strategy: 'breakout',
      speed: 240,
      riskPct: 1,
      risk: { dailyLossPct: 0, sessions: { enabled: true, startHour: 9, endHour: 17, days: [1, 2, 3, 4, 5] } },
    });
    await desk.manager.handleCandle({ symbol: SYMBOL, timeframe: TF });
    assert.equal(db.openPositions(desk.database, desk.manager.run.id).length, 0, 'closed session: no entry');
    assert.match(desk.events.map((e) => e.message).join('\n'), /Outside the trading session/);
    assert.equal(desk.manager.state().session.open, false);

    desk.setClock(Date.parse('2026-01-05T12:00:00Z')); // Monday
    desk.saveSeries(36);
    await desk.manager.handleCandle({ symbol: SYMBOL, timeframe: TF });
    const [position] = db.openPositions(desk.database, desk.manager.run.id);
    assert.ok(position, 'open session: entry allowed');
    assert.equal(desk.manager.state().session.open, true);

    desk.setClock(Date.parse('2026-01-10T12:00:00Z')); // Saturday again
    desk.feed.prices[SYMBOL] = Number(position.sl) - 0.001;
    await desk.manager.handleTick({ symbol: SYMBOL, timeframe: TF, price: desk.feed.prices[SYMBOL] });
    assert.equal(db.getPosition(desk.database, position.id).status, 'closed', 'exits ignore the session filter');
  } finally {
    await desk.cleanup();
  }
});

test('maxPositions caps concurrent trades while the signal keeps confirming', { timeout: 30_000 }, async () => {
  const desk = boot();
  try {
    await desk.manager.start({
      symbol: SYMBOL,
      timeframe: TF,
      strategy: 'breakout',
      speed: 240,
      riskPct: 1,
      risk: { dailyLossPct: 0, breakEven: { enabled: false }, trailing: { enabled: false }, maxPositions: 2 },
    });
    for (const count of [35, 36, 37]) {
      desk.saveSeries(count);
      await desk.manager.handleCandle({ symbol: SYMBOL, timeframe: TF });
    }
    const open = db.openPositions(desk.database, desk.manager.run.id);
    assert.equal(open.length, 2, 'two positions, the third signal is refused');
    assert.equal(desk.manager.state().openPositions.length, 2);
    assert.notEqual(open[0].entry_price, open[1].entry_price);

    await desk.manager.start({
      symbol: SYMBOL,
      timeframe: TF,
      strategy: 'breakout',
      speed: 240,
      riskPct: 1,
      risk: { dailyLossPct: 0, maxPositions: 1 },
    });
    desk.saveSeries(40);
    await desk.manager.handleCandle({ symbol: SYMBOL, timeframe: TF });
    assert.equal(db.openPositions(desk.database, desk.manager.run.id).length, 1, 'default cap is one position');
  } finally {
    await desk.cleanup();
  }
});
