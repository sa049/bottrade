import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';

async function startApp(dbPath) {
  const app = await createApp({ dbPath, dailyBrief: false });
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
    return { status: res.status, data: await res.json() };
  };
  return { app, get, post };
}

test('wallet, futures ideas, auto-resume setting and resume-last endpoints', { timeout: 90_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-desk-'));
  const dbPath = path.join(dir, 'desk.db');
  let running = await startApp(dbPath);

  try {
    const wallet = await running.get('/api/wallet');
    assert.equal(wallet.currency, 'USD');
    assert.equal(wallet.balance, 10_000);
    assert.equal(wallet.freeMargin, 10_000);
    assert.equal(wallet.marginLevel, null);
    assert.equal(wallet.maxLeverage, 5);

    const settings = await running.get('/api/settings');
    assert.equal(settings.autoResume, true);

    const off = await running.post('/api/settings', { autoResume: false });
    assert.equal(off.status, 200);
    assert.equal(off.data.autoResume, false);

    const ideas = await running.get('/api/recommend');
    assert.equal(ideas.timeframe, '5m');
    assert.ok(ideas.items.length >= 1);
    for (const idea of ideas.items.filter((it) => !it.error)) {
      assert.ok(['LONG', 'SHORT', 'WAIT'].includes(idea.direction));
      const expected = idea.market === 'crypto' ? `${idea.symbol} PERP` : idea.market === 'stock' ? `${idea.symbol} shares` : `${idea.symbol.slice(0, 3)}/${idea.symbol.slice(3)}`;
      assert.equal(idea.contract, expected);
      assert.ok(['crypto', 'forex', 'stock'].includes(idea.market));
      if (idea.direction !== 'WAIT') {
        assert.ok(idea.leverage >= 1 && idea.leverage <= 5);
        assert.ok(idea.entry > 0);
      }
    }

    const emptyResume = await running.post('/api/bot/restart', {});
    assert.equal(emptyResume.status, 400);
    assert.match(emptyResume.data.error, /previous run is required/);

    const started = await running.post('/api/bot/start', {
      symbol: 'EURUSD',
      timeframe: '1m',
      strategy: 'ema_cross',
      leverage: 3,
      speed: 240,
    });
    assert.equal(started.status, 200);
    assert.equal(started.data.run.leverage, 3);

    await running.post('/api/bot/stop', {});

    const resumed = await running.post('/api/bot/restart', {});
    assert.equal(resumed.status, 200);
    assert.ok(resumed.data.run.id > started.data.run.id);
    assert.equal(resumed.data.run.leverage, 3);
    assert.equal(resumed.data.run.symbol, 'EURUSD');

    await running.post('/api/bot/stop', {});
    await running.app.close();
    running = null;

    const second = await startApp(dbPath);
    try {
      const persisted = await second.get('/api/settings');
      assert.equal(persisted.autoResume, false);
    } finally {
      await second.app.close();
    }
  } finally {
    if (running) await running.app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pattern conclusions and submitting every scan signal over the API', { timeout: 90_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-submit-api-'));
  const running = await startApp(path.join(dir, 'desk.db'));
  try {
    const patterns = await running.get('/api/patterns');
    assert.equal(patterns.overall.trades, 0);
    assert.deepEqual(patterns.conclusions, []);
    assert.equal(typeof patterns.advice, 'string');
    assert.equal(patterns.minSample, 5);

    const ideas = await running.get('/api/recommend');
    assert.ok(ideas.learning, 'the scan carries the stored-trade lessons');
    assert.equal(ideas.learning.overall.trades, 0);
    assert.equal(ideas.learning.advice, patterns.advice);

    const tooEarly = await running.post('/api/recommend/submit', {});
    assert.equal(tooEarly.status, 400);
    assert.match(tooEarly.data.error, /Start the EA first/);

    const started = await running.post('/api/bot/start', {
      symbol: 'BTCUSDT',
      timeframe: '5m',
      strategy: 'breakout',
      leverage: 2,
      speed: 240,
      risk: { maxPositions: 2 },
    });
    assert.equal(started.status, 200);

    const submitted = await running.post('/api/recommend/submit', {});
    assert.equal(submitted.status, 200);
    assert.ok(Array.isArray(submitted.data.submitted));
    assert.ok(Array.isArray(submitted.data.skipped));
    assert.equal(typeof submitted.data.open, 'number');
    assert.equal(typeof submitted.data.advice, 'string');
    for (const fill of submitted.data.submitted) {
      assert.ok(fill.symbol && fill.qty > 0 && fill.entry > 0);
      assert.ok(['long', 'short'].includes(fill.side));
    }

    await running.post('/api/bot/stop', {});
  } finally {
    await running.app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
