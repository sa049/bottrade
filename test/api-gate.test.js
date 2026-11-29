import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';

async function withApp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-api-gate-'));
  const app = await createApp({ dbPath: path.join(dir, 'desk.db'), autoResume: false, dailyBrief: false });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (route, body) => {
    const res = body === undefined
      ? await fetch(base + route)
      : await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  try {
    await fn({ call, dir });
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the gate, venue and target APIs answer over HTTP and persist to the database', { timeout: 60_000 }, async () => {
  await withApp(async ({ call, dir }) => {
    const started = await call('/api/bot/start', {
      symbol: 'BTCUSDT', timeframe: '1m', strategy: 'breakout', speed: 60, riskPct: 1, leverage: 2, mode: 'paper',
      risk: { maxPositions: 3 },
    });
    assert.equal(started.status, 200);

    const venues = await call('/api/platforms');
    assert.equal(venues.status, 200);
    assert.ok(Array.isArray(venues.data.platforms) && venues.data.platforms.length >= 4);
    assert.equal(venues.data.defaultVenues.crypto, 'binance');
    for (const venue of venues.data.platforms) {
      assert.ok('connected' in venue && 'missing' in venue, `${venue.id} reports its keys and what is missing`);
    }

    const configured = await call('/api/gate', { threshold: 70, maxPerScan: 2 });
    assert.equal(configured.status, 200);
    assert.equal(configured.data.config.threshold, 70);
    assert.equal(configured.data.config.maxPerScan, 2);

    const scan = await call('/api/gate/run', {});
    assert.equal(scan.status, 200);
    assert.ok(scan.data.scanned > 0, 'the gate scans the desk markets');
    assert.ok(scan.data.accepted <= 2, 'the per-scan cap is enforced');

    const after = await call('/api/gate');
    assert.equal(after.status, 200);
    assert.equal(after.data.decisions.length, scan.data.scanned, 'every idea is stored, taken or not');
    assert.equal(after.data.stats.checks, scan.data.scanned);
    for (const row of after.data.decisions) {
      assert.ok(row.symbol && row.reason, 'each decision keeps its symbol and reason');
      assert.equal(row.threshold, 70);
    }

    const target = await call('/api/target');
    assert.equal(target.status, 200);
    assert.equal(target.data.dailyPct, 75);
    assert.ok(Number.isFinite(target.data.needed) && target.data.needed > 0);

    const aimed = await call('/api/target', { dailyPct: 12, stopAtTarget: false });
    assert.equal(aimed.status, 200);
    const reread = await call('/api/target');
    assert.equal(reread.data.dailyPct, 12, 'the aim survives the request that set it');
    assert.equal(reread.data.stopAtTarget, false);

    assert.ok(fs.existsSync(path.join(dir, 'desk.db')), 'the desk keeps its state on disk');
  });
});
