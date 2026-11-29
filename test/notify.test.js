import test from 'node:test';
import assert from 'node:assert/strict';
import { createNotifier, termuxNotifyAvailable } from '../src/notify.js';

test('a fill becomes a termux-notification with title, body and id', () => {
  const calls = [];
  const notify = createNotifier({
    enabled: true,
    exec: (cmd, args, cb) => {
      calls.push({ cmd, args });
      cb(null);
    },
  });
  const result = notify({ title: 'TickDeck: LONG EURUSD', body: '1000 @ 1.134', id: 'tickdeck-7' });
  assert.deepEqual(result, { sent: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'termux-notification');
  assert.deepEqual(calls[0].args, [
    '--title', 'TickDeck: LONG EURUSD',
    '--content', '1000 @ 1.134',
    '--id', 'tickdeck-7',
    '--priority', 'default',
  ]);
});

test('without Termux the notifier is a silent no-op', () => {
  const calls = [];
  const notify = createNotifier({ enabled: false, exec: (...args) => calls.push(args) });
  assert.deepEqual(notify({ title: 'x', body: 'y' }), { sent: false, reason: 'Termux notifications unavailable' });
  assert.equal(calls.length, 0);
});

test('a failing or missing termux-notification never throws', () => {
  const logs = [];
  const throwing = createNotifier({
    enabled: true,
    exec: () => {
      throw new Error('spawn termux-notification ENOENT');
    },
    log: (message) => logs.push(message),
  });
  assert.deepEqual(throwing({ title: 'x' }), { sent: false, reason: 'spawn termux-notification ENOENT' });
  assert.match(logs.join('\n'), /notification failed/);

  const asyncFailure = createNotifier({
    enabled: true,
    exec: (_cmd, _args, cb) => cb(new Error('not allowed')),
    log: (message) => logs.push(message),
  });
  assert.deepEqual(asyncFailure({ title: 'x' }), { sent: true });
  assert.match(logs.join('\n'), /not allowed/);
});

test('detection follows TICKDECK_NOTIFY, TERMUX_VERSION and PATH', () => {
  assert.equal(termuxNotifyAvailable({ TICKDECK_NOTIFY: '0', TERMUX_VERSION: '0.118' }), false);
  assert.equal(termuxNotifyAvailable({ TICKDECK_NOTIFY: '1' }), true);
  assert.equal(termuxNotifyAvailable({ TERMUX_VERSION: '0.118' }), true);
  assert.equal(termuxNotifyAvailable({ PATH: '/usr/bin:/bin' }), false);
  assert.equal(termuxNotifyAvailable({ PATH: '/data/data/com.termux/files/usr/bin' }), false);
});
