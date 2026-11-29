import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { platformKeyValues } from '../src/engine/profiles.js';

async function withApp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-scan-'));
  const app = await createApp({ dbPath: path.join(dir, 'desk.db'), autoResume: false, dailyBrief: false });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    await fn(base);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a symbols filter narrows the scan to exactly those instruments', async () => {
  await withApp(async (base) => {
    const data = await fetch(`${base}/api/recommend?universe=crypto&symbols=ETHUSDT`).then((res) => res.json());
    const symbols = new Set((data.items ?? []).map((item) => item.symbol));
    assert.deepEqual([...symbols], ['ETHUSDT']);
    assert.ok((data.items ?? []).length > 0);
  });
});

test('an unknown symbol in the filter leaves nothing to scan', async () => {
  await withApp(async (base) => {
    const data = await fetch(`${base}/api/recommend?universe=all&symbols=NOTACOIN`).then((res) => res.json());
    assert.equal((data.items ?? []).length, 0);
  });
});

test('only keys that belong to the venue are accepted from a key form', () => {
  assert.deepEqual(
    platformKeyValues('binance', {
      BINANCE_TESTNET_API_KEY: ' key ',
      BINANCE_TESTNET_API_SECRET: 'secret',
      OANDA_API_TOKEN: 'not-binance',
    }),
    { BINANCE_TESTNET_API_KEY: 'key', BINANCE_TESTNET_API_SECRET: 'secret' },
  );
  assert.deepEqual(platformKeyValues('oanda', { BINANCE_TESTNET_API_KEY: 'x' }), {});
  assert.deepEqual(platformKeyValues('paper', { ANY: 'x' }), {});
  assert.deepEqual(platformKeyValues('nope', { ANY: 'x' }), {});
});
