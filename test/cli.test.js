import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../cli.js', import.meta.url));

function run(args, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: { ...process.env, NO_COLOR: '1', ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
}

test('--help exits 0 and documents every command and risk flag', async () => {
  const { code, stdout } = await run(['--help']);
  assert.equal(code, 0);
  for (const word of ['start', 'status', 'bot', 'backtest', 'candles', 'strategies', '--help']) {
    assert.match(stdout, new RegExp(word), `help is missing ${word}`);
  }
  for (const flag of ['--positions', '--daily-loss', '--session', '--break-even', '--trailing', '--override']) {
    assert.ok(stdout.includes(flag), `help is missing ${flag}`);
  }
  assert.match(stdout, /node cli\.js bot start --symbol/, 'help has no start example');
});

test('an unknown command exits 1 and says so', async () => {
  const { code, stderr } = await run(['frobnicate']);
  assert.equal(code, 1);
  assert.match(stderr, /Unknown command "frobnicate"/);
});

test('a command that cannot reach the desk exits 1 with the next step', async () => {
  const { code, stderr } = await run(['status', '--url', 'http://127.0.0.1:9']);
  assert.equal(code, 1);
  assert.match(stderr, /Cannot reach the desk at http:\/\/127\.0\.0\.1:9/);
  assert.match(stderr, /node cli\.js start/);
});

test('bot start rejects an unknown strategy before touching the network', async () => {
  const { code, stderr } = await run(['bot', 'start', '--strategy', 'nope', '--url', 'http://127.0.0.1:9']);
  assert.equal(code, 1);
  assert.match(stderr, /Unknown strategy: nope/);
});

test('NO_COLOR output carries no ANSI escapes', async () => {
  const { stdout } = await run(['--help']);
  assert.ok(!stdout.includes('\u001b['), 'help printed ANSI colours with NO_COLOR set');
});
