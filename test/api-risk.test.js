import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { setSetting } from '../src/db.js';
import { dayKey } from '../src/engine/risk.js';

async function startApp(dbPath) {
  const app = await createApp({ dbPath, autoResume: false, dailyBrief: false });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const get = async (route) => {
    const res = await fetch(base + route);
    return { status: res.status, data: await res.json() };
  };
  const post = async (route, body) => {
    const res = await fetch(base + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    return { status: res.status, data: await res.json() };
  };
  return { app, get, post };
}

async function withApp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-api-risk-'));
  const desk = await startApp(path.join(dir, 'desk.db'));
  try {
    await fn(desk);
  } finally {
    await desk.app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const run = (risk) => ({
  symbol: 'EURUSD',
  timeframe: '1m',
  strategy: 'breakout',
  speed: 1,
  riskPct: 1,
  risk,
});

test('the API stores the risk policy and reports today against the limit', { timeout: 30_000 }, async () => {
  await withApp(async ({ app, get, post }) => {
    const started = await post('/api/bot/start', run({
      maxPositions: 2,
      dailyLossPct: 1,
      breakEven: { enabled: false },
      trailing: { enabled: true, startAtr: 2, atr: 1 },
      sessions: { enabled: true, startHour: 9, endHour: 17, days: [1, 2, 3, 4, 5] },
    }));
    assert.equal(started.status, 200);
    assert.equal(started.data.risk.maxPositions, 2);
    assert.equal(started.data.risk.breakEven.enabled, false);
    assert.equal(started.data.risk.trailing.startAtr, 2);
    assert.deepEqual(started.data.risk.sessions.days, [1, 2, 3, 4, 5]);

    const bot = await get('/api/bot');
    assert.equal(bot.status, 200);
    assert.equal(bot.data.risk.maxPositions, 2);
    assert.equal(bot.data.daily.limit, 100, 'a 1% stop on a 10,000 balance is 100 USD');
    assert.equal(bot.data.daily.pnl, 0);
    assert.equal(bot.data.daily.usedPct, 0);
    assert.equal(bot.data.session.enabled, true);
    assert.equal(bot.data.halted, null);

    const settings = await get('/api/settings');
    assert.equal(settings.data.risk.maxPositions, 2);
    assert.equal(settings.data.halted, null);

    await post('/api/bot/stop', { reason: 'test done' });
  });
});

test('a wild risk policy is clamped by the API, not rejected', { timeout: 30_000 }, async () => {
  await withApp(async ({ get, post }) => {
    const started = await post('/api/bot/start', run({ maxPositions: 9, dailyLossPct: 99 }));
    assert.equal(started.status, 200);
    assert.equal(started.data.risk.maxPositions, 4);
    assert.equal(started.data.risk.dailyLossPct, 20);
    const bot = await get('/api/bot');
    assert.equal(bot.data.daily.limit, 2000);
    await post('/api/bot/stop', { reason: 'test done' });
  });
});

test('a recorded daily halt blocks resume and start until it is cleared', { timeout: 30_000 }, async () => {
  await withApp(async ({ app, get, post }) => {
    const started = await post('/api/bot/start', run({ dailyLossPct: 1 }));
    assert.equal(started.status, 200);
    assert.equal((await post('/api/bot/pause')).status, 200);

    setSetting(app.db, 'daily_halt', JSON.stringify({
      day: dayKey(new Date()),
      runId: 1,
      pnl: -120,
      limit: 100,
      pct: 1,
      at: Date.now(),
      reason: 'Daily loss limit hit: today -120 USD of the 100 USD limit (1% of 10000). Trading stopped for the rest of the UTC day.',
    }));

    const blocked = await post('/api/bot/resume');
    assert.equal(blocked.status, 400);
    assert.match(blocked.data.error, /daily loss limit/i);

    const blockedStart = await post('/api/bot/start', run({ dailyLossPct: 1 }));
    assert.equal(blockedStart.status, 400);
    assert.match(blockedStart.data.error, /overrideHalt/i);

    const bot = await get('/api/bot');
    assert.equal(bot.data.halted.pnl, -120);
    assert.match(bot.data.halted.reason, /Daily loss limit hit/);

    const cleared = await post('/api/bot/clear-halt');
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.halted, null);

    const resumed = await post('/api/bot/resume');
    assert.equal(resumed.status, 200);
    assert.equal(resumed.data.run.status, 'running');

    await post('/api/bot/stop', { reason: 'test done' });
  });
});
