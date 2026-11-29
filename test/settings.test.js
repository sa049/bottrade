import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../src/db.js';
import { initSettings, keyStatus, saveKey, saveVenues, venueSettings, KEY_DEFS } from '../src/settings.js';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-settings-'));
  return { db: openDb(path.join(dir, 'settings.db')), dir };
}

test('keyStatus never returns a stored value, only a masked hint', () => {
  const { db } = tempDb();
  const name = 'BYBIT_API_SECRET';
  saveKey(db, name, 'super-secret-value-1234');
  const row = keyStatus(db).find((key) => key.name === name);
  assert.equal(row.set, true);
  assert.equal(row.source, 'saved');
  assert.equal(row.hint, '••••1234');
  assert.equal(JSON.stringify(row).includes('super-secret-value'), false);
  assert.equal('value' in row, false);
});

test('only platform key names can be written from the dashboard', () => {
  const { db } = tempDb();
  assert.ok(KEY_DEFS.length >= 4);
  assert.throws(() => saveKey(db, 'TICKDECK_TOKEN', 'hunter2'), /Unknown key/);
  assert.throws(() => saveKey(db, '', 'x'), /Unknown key/);
  assert.equal(keyStatus(db).every((key) => key.platform), true);
});

test('a saved key applies immediately and again after a restart, and clearing falls back to the environment', () => {
  const name = 'FINNHUB_API_KEY';
  const before = process.env[name];
  delete process.env[name];
  try {
    const { db } = tempDb();
    initSettings(db);
    assert.equal(keyStatus(db).find((key) => key.name === name).source, 'missing');

    saveKey(db, name, '  abc12345  ');
    assert.equal(process.env[name], 'abc12345', 'saved value is applied without a restart');

    delete process.env[name];
    const applied = initSettings(db);
    assert.ok(applied >= 1);
    assert.equal(process.env[name], 'abc12345', 'saved value is applied at start-up');

    saveKey(db, name, '');
    assert.equal(process.env[name], undefined, 'clearing removes a value that only the desk set');
    assert.equal(keyStatus(db).find((key) => key.name === name).source, 'missing');
  } finally {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  }
});

test('venue defaults are validated and reach the environment the executor reads', () => {
  const { db } = tempDb();
  assert.deepEqual(venueSettings(db).crypto.options.includes('paper'), true);
  assert.throws(() => saveVenues(db, { crypto: 'not-a-venue' }), /Unknown venue/);

  const venues = saveVenues(db, { crypto: 'bybit' });
  assert.equal(venues.crypto.value, 'bybit');
  assert.equal(venues.crypto.saved, true);
  assert.equal(process.env.TICKDECK_VENUE_CRYPTO, 'bybit');

  const reopened = initSettings(db);
  assert.ok(reopened >= 0);
  assert.equal(venueSettings(db).crypto.value, 'bybit', 'the choice survives a restart');
});
