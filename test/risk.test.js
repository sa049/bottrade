import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RISK_DEFAULTS, dailyLossHit, dayKey, manageStop, normalizeRisk, sessionLabel, sessionOpen,
} from '../src/engine/risk.js';

const at = (iso) => new Date(iso);

test('normalizeRisk fills defaults and clamps wild values', () => {
  const defaults = normalizeRisk();
  assert.deepEqual(defaults, RISK_DEFAULTS);
  assert.equal(Object.isFrozen(defaults), false);

  const wild = normalizeRisk({ maxPositions: 9, dailyLossPct: 99, trailing: { enabled: false, atr: -3 } });
  assert.equal(wild.maxPositions, 4);
  assert.equal(wild.dailyLossPct, 20);
  assert.equal(wild.trailing.enabled, false);
  assert.equal(wild.trailing.atr, 0.1);

  const mixed = normalizeRisk({ maxPositions: 2.6, sessions: { enabled: true, days: [0, 1, 9, 3, 3] } });
  assert.equal(mixed.maxPositions, 3);
  assert.deepEqual(mixed.sessions.days, [1, 3]);
  assert.equal(mixed.sessions.enabled, true);

  const emptyDays = normalizeRisk({ sessions: { enabled: true, days: [] } });
  assert.deepEqual(emptyDays.sessions.days, [1, 2, 3, 4, 5, 6, 7]);
});

test('sessionOpen honours a UTC hour window and weekdays', () => {
  const weekday = { enabled: true, startHour: 9, endHour: 17, days: [1, 2, 3, 4, 5] };
  // 2026-01-05 is a Monday, 2026-01-10 a Saturday.
  assert.equal(sessionOpen(weekday, at('2026-01-05T10:00:00Z')), true);
  assert.equal(sessionOpen(weekday, at('2026-01-05T08:59:00Z')), false);
  assert.equal(sessionOpen(weekday, at('2026-01-05T17:00:00Z')), false);
  assert.equal(sessionOpen(weekday, at('2026-01-10T12:00:00Z')), false);
  assert.equal(sessionOpen({ ...weekday, enabled: false }, at('2026-01-10T03:00:00Z')), true);
});

test('sessionOpen wraps midnight and treats an empty window as all day', () => {
  const london = { enabled: true, startHour: 22, endHour: 6, days: [1, 2, 3, 4, 5, 6, 7] };
  assert.equal(sessionOpen(london, at('2026-01-05T23:30:00Z')), true);
  assert.equal(sessionOpen(london, at('2026-01-06T05:59:00Z')), true);
  assert.equal(sessionOpen(london, at('2026-01-06T07:00:00Z')), false);
  assert.equal(sessionOpen(london, at('2026-01-06T12:00:00Z')), false);

  const allDay = { enabled: true, startHour: 0, endHour: 24, days: [1, 2, 3, 4, 5, 6, 7] };
  assert.equal(sessionOpen(allDay, at('2026-01-06T00:00:00Z')), true);
  assert.equal(sessionOpen(allDay, at('2026-01-06T23:59:00Z')), true);
  assert.equal(sessionOpen({ ...allDay, startHour: 5, endHour: 5 }), true);

  assert.equal(sessionLabel(london), '22:00–06:00 UTC · Mon Tue Wed Thu Fri Sat Sun');
  assert.equal(sessionLabel({ enabled: false }), 'any hour');
});

test('manageStop moves a long to break-even, then trails and never loosens', () => {
  const risk = RISK_DEFAULTS;
  const base = { side: 'long', entry: 1.1, sl: 1.0985, atrValue: 0.001, risk };

  const underwater = manageStop({ ...base, price: 1.0997 });
  assert.equal(underwater.moved, false);
  assert.equal(underwater.beMoved, false);
  assert.equal(underwater.sl, 1.0985);

  const atOneAtr = manageStop({ ...base, price: 1.1012 });
  assert.equal(atOneAtr.beMoved, true);
  assert.equal(atOneAtr.moved, true);
  assert.equal(atOneAtr.reason, 'break-even');
  assert.equal(atOneAtr.sl, 1.1);

  const running = manageStop({ ...base, sl: 1.1, beMoved: true, price: 1.103 });
  assert.equal(running.trailActive, true);
  assert.equal(running.moved, true);
  assert.equal(running.reason, 'trailing stop');
  assert.ok(Math.abs(running.sl - 1.1018) < 1e-12);

  const pullback = manageStop({ ...base, sl: 1.1018, beMoved: true, extreme: 1.103, price: 1.102 });
  assert.equal(pullback.moved, false, 'a trailing stop never loosens');
  assert.equal(pullback.sl, 1.1018);
  assert.equal(pullback.extreme, 1.103, 'the best price is remembered');
});

test('manageStop mirrors the rules for shorts', () => {
  const base = { side: 'short', entry: 1.1, sl: 1.1015, atrValue: 0.001, risk: RISK_DEFAULTS };
  const atOneAtr = manageStop({ ...base, price: 1.099 });
  assert.equal(atOneAtr.beMoved, true);
  assert.equal(atOneAtr.sl, 1.1);

  const running = manageStop({ ...base, sl: 1.1, beMoved: true, price: 1.098 });
  assert.equal(running.trailActive, true);
  assert.ok(Math.abs(running.sl - 1.0992) < 1e-12);

  const pullback = manageStop({ ...base, sl: 1.0992, beMoved: true, price: 1.0998 });
  assert.equal(pullback.moved, false);
  assert.equal(pullback.sl, 1.0992);
});

test('manageStop respects disabled stops, a missing ATR and a stop that would cross price', () => {
  const off = normalizeRisk({ breakEven: { enabled: false }, trailing: { enabled: false } });
  const held = manageStop({ side: 'long', entry: 1.1, sl: 1.0985, atrValue: 0.001, price: 1.12, risk: off });
  assert.equal(held.moved, false);
  assert.equal(held.sl, 1.0985);
  assert.equal(held.beMoved, false);

  const noAtr = manageStop({ side: 'long', entry: 1.1, sl: 1.0985, atrValue: 0, price: 1.12, risk: RISK_DEFAULTS });
  assert.equal(noAtr.moved, false);

  // half an ATR of profit is not break-even yet
  const halfAtr = manageStop({ side: 'long', entry: 1.1, sl: 1.0985, atrValue: 0.001, price: 1.1005, risk: RISK_DEFAULTS });
  assert.equal(halfAtr.beMoved, false);
  assert.equal(halfAtr.moved, false);

  // corrupt state: a stop already above the price may only stay put or tighten
  const crossed = manageStop({ side: 'long', entry: 1.1, sl: 1.1, atrValue: 0.001, price: 1.0999, risk: RISK_DEFAULTS });
  assert.equal(crossed.moved, false);
  assert.equal(crossed.sl, 1.1);
});

test('dailyLossHit triggers exactly at the limit and includes floating P/L', () => {
  const limit = { startOfDayBalance: 10_000, dailyLossPct: 2 };
  assert.equal(dailyLossHit({ ...limit, realizedToday: -199.99 }).hit, false);
  assert.equal(dailyLossHit({ ...limit, realizedToday: -200 }).hit, true);
  assert.equal(dailyLossHit({ ...limit, realizedToday: -150, unrealized: -50.01 }).hit, true);
  assert.equal(dailyLossHit({ ...limit, realizedToday: -100, unrealized: 500 }).hit, false);

  const half = dailyLossHit({ ...limit, realizedToday: -100 });
  assert.equal(half.limit, 200);
  assert.equal(half.usedPct, 50);
  assert.equal(half.pct, 2);

  assert.equal(dailyLossHit({ startOfDayBalance: 10_000, dailyLossPct: 0, realizedToday: -9_000 }).hit, false);
  assert.equal(dailyLossHit({ startOfDayBalance: 0, dailyLossPct: 5, realizedToday: -10 }).hit, false);
});

test('dayKey is the UTC calendar day', () => {
  assert.equal(dayKey(at('2026-01-05T23:59:59Z')), '2026-01-05');
  assert.equal(dayKey(at('2026-01-06T00:00:00Z')), '2026-01-06');
});
