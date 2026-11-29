import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { GATE_DEFAULTS, TARGET_DEFAULTS } from '../src/config.js';
import { evaluateGate, normalizeGate } from '../src/engine/gate.js';
import { normalizeTarget } from '../src/engine/target.js';
import { OandaExecutor } from '../src/engine/executor.js';
import * as oanda from '../src/platforms/oanda.js';
import { createApp } from '../src/app.js';

test('a malformed gate threshold falls back to the default instead of accepting every signal', () => {
  for (const bad of ['70%', 'abc', '', null, undefined, NaN, {}]) {
    const gate = normalizeGate({ threshold: bad, maxPerScan: bad });
    assert.equal(gate.threshold, GATE_DEFAULTS.threshold, `threshold ${String(bad)} falls back`);
    assert.equal(gate.maxPerScan, GATE_DEFAULTS.maxPerScan, `maxPerScan ${String(bad)} falls back`);
  }

  const weak = evaluateGate(
    [{ symbol: 'BTCUSDT', side: 'long', direction: 'LONG', confidence: 12, tradeable: true }],
    { threshold: '70%' },
  );
  assert.equal(weak.decisions[0].accepted, false, 'a 12% idea is not taken on a garbage threshold');
  assert.match(weak.decisions[0].reason, /below the 70% threshold/);

  assert.equal(normalizeGate({ enabled: 'false' }).enabled, false);
  assert.equal(normalizeGate({ enabled: 'true' }).enabled, true);
});

test('a malformed daily target falls back to the default instead of becoming NaN', () => {
  const broken = normalizeTarget({ dailyPct: 'abc', stopAtTarget: 'false' });
  assert.equal(broken.dailyPct, TARGET_DEFAULTS.dailyPct);
  assert.equal(broken.stopAtTarget, false);
  assert.equal(normalizeTarget({ dailyPct: 0 }).dailyPct, 1, 'a target under 1% is clamped up');
  assert.equal(normalizeTarget({ dailyPct: 500 }).dailyPct, 100, 'a target over 100% is clamped down');
});

function oandaEnv() {
  return { OANDA_API_TOKEN: 'test-token', OANDA_ACCOUNT_ID: '101-001-0000000-001' };
}

function capturingFetch(calls) {
  return async (url, init) => {
    calls.push(JSON.parse(init.body || '{}'));
    return new Response(JSON.stringify({ orderFillTransaction: { id: 'fill-1', price: '1.08500', units: '1000' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

test('an OANDA close is the opposite side, so a short can be closed', async () => {
  const calls = [];
  const env = { ...process.env, ...oandaEnv() };

  const opened = await oanda.order({ symbol: 'EURUSD', side: 'long', qty: 1000 }, { env, fetchImpl: capturingFetch(calls) });
  assert.ok(opened, 'the fill is returned');
  assert.equal(calls[0].order.units, '1000', 'a long opens by buying');
  assert.equal(calls[0].order.positionFill, 'DEFAULT');

  const short = await oanda.order({ symbol: 'EURUSD', side: 'short', qty: 1000 }, { env, fetchImpl: capturingFetch(calls) });
  assert.ok(short);
  assert.equal(calls[1].order.units, '-1000', 'a short opens by selling');

  const realFetch = globalThis.fetch;
  globalThis.fetch = capturingFetch(calls);
  try {
    const closedShort = await new OandaExecutor({ env }).close({
      symbol: 'EURUSD',
      side: 'short',
      qty: 1000,
      brokerOrderId: 'fill-1',
    });
    assert.ok(closedShort);
    assert.equal(calls[2].order.units, '1000', 'closing a short buys it back');
    assert.equal(calls[2].order.positionFill, 'REDUCE_ONLY', 'a close can never open a new position');

    const closedLong = await new OandaExecutor({ env }).close({
      symbol: 'EURUSD',
      side: 'long',
      qty: 1000,
      brokerOrderId: 'fill-1',
    });
    assert.ok(closedLong);
    assert.equal(calls[3].order.units, '-1000', 'closing a long sells it');
    assert.equal(calls[3].order.positionFill, 'REDUCE_ONLY');
  } finally {
    globalThis.fetch = realFetch;
  }
});

function rawGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('a sibling directory that merely starts with the public path is not served', { timeout: 30_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-static-'));
  const publicDir = path.join(dir, 'public');
  fs.mkdirSync(publicDir);
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>desk</title>');
  fs.mkdirSync(path.join(dir, 'public-backup'));
  fs.writeFileSync(path.join(dir, 'public-backup', 'secret.txt'), 'do-not-serve-this');

  const app = await createApp({ dbPath: path.join(dir, 'desk.db'), publicDir, autoResume: false, dailyBrief: false });
  try {
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const port = app.server.address().port;

    const inside = await rawGet(port, '/index.html');
    assert.equal(inside.status, 200, 'a real file is served');

    const escaped = await rawGet(port, '/%2e%2e%2fpublic-backup%2fsecret.txt');
    assert.equal(escaped.status, 403, 'the sibling directory is refused');
    assert.equal(escaped.body.includes('do-not-serve-this'), false);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
