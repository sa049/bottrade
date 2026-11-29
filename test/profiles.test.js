import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import * as db from '../src/db.js';
import { marketsForPlatform, profileReport, validatePlatformKeys } from '../src/engine/profiles.js';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-profiles-'));
  const database = db.openDb(path.join(dir, 'desk.db'));
  db.resetAccount(database, 10_000);
  return {
    database,
    cleanup: () => {
      database.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function closedTrade(database, { symbol = 'BTCUSDT', platform = 'paper', pnl, side = 'long' } = {}) {
  const row = db.insertPosition(database, {
    symbol,
    side,
    qty: 0.01,
    entryPrice: 100,
    platform,
    mode: platform === 'paper' ? 'paper' : 'live',
  });
  db.closePositionRow(database, row.id, { exitPrice: 101, pnl, fee: 0, reason: 'target' });
  return row;
}

test('profileReport builds one profile per venue with daily percentages', async () => {
  const { database, cleanup } = tempDb();
  try {
    closedTrade(database, { pnl: 100 });
    closedTrade(database, { pnl: -40, side: 'short' });
    closedTrade(database, { pnl: 50, platform: 'binance' });
    const report = await profileReport({ database, env: {}, now: Date.now() });

    const paper = report.profiles.find((p) => p.id === 'paper');
    assert.equal(paper.balance, 10_000);
    assert.equal(paper.mode, 'paper');
    assert.equal(paper.trades.total, 2);
    assert.equal(paper.trades.wins, 1);
    assert.equal(paper.dayPnl, 60);
    // 60 profit on the 9 940 the day started with
    assert.equal(paper.daily.at(-1).startBalance, 9_940);
    assert.equal(paper.daily.at(-1).pct, 0.6);
    assert.equal(paper.daily.length, 7);

    const binance = report.profiles.find((p) => p.id === 'binance');
    assert.equal(binance.mode, 'unconfigured');
    assert.equal(binance.balance, null);
    assert.match(binance.error, /BINANCE_TESTNET_API_KEY/);
    // its trade is still counted, even before keys exist
    assert.equal(binance.trades.total, 1);
    assert.ok(binance.markets.some((m) => m.id === 'BNBUSDT'));

    assert.equal(report.totals.balance, 10_000);
    assert.equal(report.totals.accounts, 1);
    assert.equal(report.totals.dayPnl, 60);
  } finally {
    cleanup();
  }
});

test('market catalog is per exchange', () => {
  const coins = marketsForPlatform('binance').map((m) => m.id);
  assert.ok(coins.includes('BTCUSDT'));
  assert.ok(coins.includes('BNBUSDT'));
  assert.equal(marketsForPlatform('binance').every((m) => m.market === 'crypto'), true);
  const pairs = marketsForPlatform('oanda').map((m) => m.id);
  assert.ok(pairs.includes('EURUSD'));
  assert.equal(marketsForPlatform('oanda').every((m) => m.market === 'forex'), true);
  assert.deepEqual(marketsForPlatform('nope'), []);
});

test('keys are checked with the exchange before they count', async () => {
  const missing = await validatePlatformKeys('binance', {}, { env: {} });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /BINANCE_TESTNET_API_KEY/);

  const refused = await validatePlatformKeys(
    'oanda',
    { OANDA_API_TOKEN: 'bad', OANDA_ACCOUNT_ID: '001' },
    {
      env: {},
      fetchImpl: async () => ({
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ errorMessage: 'Invalid token' }),
      }),
    },
  );
  assert.equal(refused.ok, false);

  const accepted = await validatePlatformKeys(
    'oanda',
    { OANDA_API_TOKEN: 'good', OANDA_ACCOUNT_ID: '001' },
    {
      env: {},
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ account: { balance: '2500.50', currency: 'USD', NAV: '2600.00' } }),
      }),
    },
  );
  assert.equal(accepted.ok, true);
  assert.equal(accepted.account.currency, 'USD');
  assert.equal(accepted.account.balance, 2_500.5);
});

test('applied scan results arm the next entry and refuse impossible levels', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-apply-'));
  const app = await createApp({ dbPath: path.join(dir, 'desk.db'), autoResume: false, dailyBrief: false });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (route, body) => fetch(base + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then((res) => res.json());
  try {
    const armed = await post('/api/recommend/apply', {
      items: [{ symbol: 'BTCUSDT', side: 'long', entry: 100, stop: 98, target: 106 }],
    });
    assert.equal(armed.applied.length, 1);
    assert.equal(armed.applied[0].symbol, 'BTCUSDT');

    const state = await fetch(`${base}/api/bot`).then((res) => res.json());
    assert.equal(state.scanPlans.length, 1);
    assert.equal(state.scanPlans[0].target, 106);

    const wrong = await post('/api/recommend/apply', {
      items: [{ symbol: 'ETHUSDT', side: 'long', entry: 100, stop: 104, target: 106 }],
    });
    assert.equal(wrong.applied.length, 0);
    assert.match(wrong.rejected[0].error, /wrong side/);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
