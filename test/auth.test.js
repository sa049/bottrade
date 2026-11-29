import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { authCookie, parseCookies, requestToken, tokenMatches } from '../src/auth.js';

const TOKEN = 'test-token-1234567890';

async function withApp(opts, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickdeck-auth-'));
  const app = await createApp({ dbPath: path.join(dir, 'desk.db'), dailyBrief: false, ...opts });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    await fn(base);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('token comparison is exact and constant-time safe', () => {
  assert.equal(tokenMatches(TOKEN, TOKEN), true);
  assert.equal(tokenMatches('wrong', TOKEN), false);
  assert.equal(tokenMatches('', TOKEN), false);
  assert.equal(tokenMatches(TOKEN, ''), false);
  assert.equal(tokenMatches(`${TOKEN}x`, TOKEN), false);
});

test('tokens are read from bearer, header, query and cookie', () => {
  const url = new URL('http://x/api/bot?token=fromquery');
  assert.equal(requestToken({ headers: { authorization: `Bearer ${TOKEN}` } }, url), TOKEN);
  assert.equal(requestToken({ headers: { 'x-tickdeck-token': TOKEN } }, url), TOKEN);
  assert.equal(requestToken({ headers: {} }, url), 'fromquery');
  assert.equal(requestToken({ headers: { cookie: `a=1; tickdeck_token=${TOKEN}` } }, new URL('http://x/')), TOKEN);
  assert.deepEqual(parseCookies('a=1; tickdeck_token=t%20ok'), { a: '1', tickdeck_token: 't ok' });
  assert.match(authCookie(TOKEN), /HttpOnly/);
  assert.match(authCookie(TOKEN, { secure: true }), /Secure/);
});

test('a locked desk refuses pages and API, then accepts the token every way', async () => {
  await withApp({ token: TOKEN }, async (base) => {
    const page = await fetch(base + '/');
    assert.equal(page.status, 401);
    assert.match(await page.text(), /Enter the access token/);

    const api = await fetch(base + '/api/bot');
    assert.equal(api.status, 401);
    assert.deepEqual(await api.json(), { error: 'Unauthorized: this desk needs its access token' });

    const csv = await fetch(base + '/api/trades.csv');
    assert.equal(csv.status, 401, 'the CSV download is gated too');

    const bearer = await fetch(base + '/api/bot', { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(bearer.status, 200);

    const query = await fetch(base + `/api/bot?token=${TOKEN}`);
    assert.equal(query.status, 200);

    const wrong = await fetch(base + '/api/bot', { headers: { authorization: 'Bearer nope' } });
    assert.equal(wrong.status, 401);
  });
});

test('the login form and the ?token= link both set a working cookie', async () => {
  await withApp({ token: TOKEN }, async (base) => {
    const bad = await fetch(base + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'token=wrong',
      redirect: 'manual',
    });
    assert.equal(bad.status, 401);
    assert.match(await bad.text(), /That token is not right/);

    const login = await fetch(base + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `token=${TOKEN}`,
      redirect: 'manual',
    });
    assert.equal(login.status, 303);
    assert.equal(login.headers.get('location'), '/');
    const cookie = login.headers.get('set-cookie');
    assert.match(cookie, /tickdeck_token=/);
    assert.match(cookie, /HttpOnly/);

    const page = await fetch(base + '/', { headers: { cookie: cookie.split(';')[0] } });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('x-tickdeck-desk'), '1');

    const link = await fetch(base + `/?token=${TOKEN}`, { redirect: 'manual' });
    assert.equal(link.status, 303);
    assert.equal(link.headers.get('location'), '/');

    const spoof = await fetch(base + '/', {
      headers: { cookie: 'tickdeck_token=wrong', 'x-forwarded-proto': 'http' },
    });
    assert.equal(spoof.status, 401);
  });
});

test('headless mode serves the API but not the dashboard', async () => {
  await withApp({ headless: true, token: TOKEN }, async (base) => {
    const root = await fetch(base + `/?token=${TOKEN}`, { redirect: 'manual' });
    assert.equal(root.status, 303);

    const page = await fetch(base + '/', { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /running headless/);

    const asset = await fetch(base + '/styles.css', { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(asset.status, 200);
    assert.match(await asset.text(), /running headless/);

    const api = await fetch(base + '/api/bot', { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(api.status, 200);
  });
});

test('without a token the desk stays open, as before', async () => {
  await withApp({}, async (base) => {
    const page = await fetch(base + '/');
    assert.equal(page.status, 200);
    const api = await fetch(base + '/api/bot');
    assert.equal(api.status, 200);
  });
});
