import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';

test('the dashboard is told it came from the desk, and a file host is told apart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-serve-'));
  const app = await createApp({ dbPath: path.join(dir, 'desk.db'), dailyBrief: false });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  try {
    const page = await fetch(base + '/');
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('x-tickdeck-desk'), '1', 'index.html must carry the desk header');

    const head = await fetch(base + '/', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('x-tickdeck-desk'), '1');

    const missing = await fetch(base + '/nope.js');
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('x-tickdeck-desk'), null, '404s must not look like the desk');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
