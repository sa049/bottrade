import crypto from 'node:crypto';

export const AUTH_COOKIE = 'tickdeck_token';

/** Hash first so timingSafeEqual always gets equal-length buffers. */
const hash = (value) => crypto.createHash('sha256').update(String(value)).digest();

export function tokenMatches(provided, expected) {
  if (!provided || !expected) return false;
  return crypto.timingSafeEqual(hash(provided), hash(expected));
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

/** Token from any of the places a phone, curl or the CLI can supply it. */
export function requestToken(req, url) {
  const auth = String(req.headers.authorization ?? '');
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  return (
    bearer ||
    String(req.headers['x-tickdeck-token'] ?? '') ||
    url.searchParams.get('token') ||
    parseCookies(req.headers.cookie)[AUTH_COOKIE] ||
    ''
  );
}

export function authCookie(token, { secure = false } = {}) {
  const parts = [`${AUTH_COOKIE}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${60 * 60 * 24 * 30}`];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function isSecure(req) {
  return Boolean(req.socket?.encrypted) || String(req.headers['x-forwarded-proto'] ?? '').toLowerCase() === 'https';
}

/** Minimal standalone login form: no dashboard assets, so it works before auth. */
export function loginPage({ error = '' } = {}) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TickDeck — sign in</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0d10; color: #e8ecf1;
         font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  form { width: min(92vw, 340px); background: #14181d; border: 1px solid #262c34; border-radius: 14px; padding: 24px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  p { color: #93a1b1; margin: 0 0 16px; font-size: 14px; }
  input { width: 100%; box-sizing: border-box; padding: 12px; border-radius: 9px; border: 1px solid #2d3540;
          background: #0f1216; color: inherit; font: inherit; }
  button { width: 100%; margin-top: 12px; padding: 12px; border: 0; border-radius: 9px; background: #4f8cff;
           color: #06101f; font: inherit; font-weight: 600; }
  .err { color: #ff7b72; font-size: 14px; margin-top: 12px; }
</style></head>
<body>
  <form method="post" action="/login">
    <h1>TickDeck</h1>
    <p>This desk is locked. Enter the access token it was started with.</p>
    <input name="token" type="password" autocomplete="current-password" placeholder="Access token" autofocus required>
    <button type="submit">Unlock desk</button>
    ${error ? `<p class="err">${error}</p>` : ''}
  </form>
</body></html>`;
}
