/** Shared JSON request helper: timeouts, readable errors and test injectable fetch. */
export async function requestJson(url, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = 8_000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const host = new URL(url).host;
  let res;
  try {
    res = await fetchImpl(url, {
      method,
      headers: body == null ? headers : { 'Content-Type': 'application/json', ...headers },
      body: body == null ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      throw new Error(`${host}: timed out after ${timeoutMs} ms`);
    }
    const code = err?.cause?.code || err?.code;
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') throw new Error(`${host}: host unreachable from this machine`);
    if (code === 'ECONNREFUSED') throw new Error(`${host}: connection refused`);
    throw new Error(`${host}: ${err.message}`);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const raw = json?.error?.message ?? json?.message ?? json?.error ?? json?.retMsg ?? text;
    const detail = typeof raw === 'string' ? raw.slice(0, 200) : JSON.stringify(raw).slice(0, 200);
    const err = new Error(`${host}: ${detail || `HTTP ${res.status}`}`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

export function assertConfigured(platform, env, keys) {
  const missing = keys.filter((key) => !env[key]);
  if (missing.length) {
    const err = new Error(`${platform} is not configured — set ${missing.join(', ')}`);
    err.missing = missing;
    throw err;
  }
}

/** Normalise provider candle arrays into { openTime, open, high, low, close, volume }. */
export function normalizeCandles(rows) {
  return rows
    .map((r) => ({
      openTime: Number(r.openTime),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume ?? 0),
    }))
    .filter((c) => Number.isFinite(c.openTime) && [c.open, c.high, c.low, c.close].every(Number.isFinite))
    .sort((a, b) => a.openTime - b.openTime);
}
