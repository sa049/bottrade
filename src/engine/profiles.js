import { SYMBOLS } from '../config.js';
import { PLATFORMS } from '../platforms/index.js';
import * as binance from '../market/binance.js';
import * as bybit from '../platforms/bybit.js';
import * as exness from '../platforms/exness.js';
import * as oanda from '../platforms/oanda.js';
import * as db from '../db.js';

/**
 * One profile per place the desk can hold money. Each profile reports the
 * balance the venue itself states (or the paper account), the closed trades
 * recorded for that platform, and the last seven UTC days as percentages of
 * the balance the day started with.
 */
const DAYS = 7;
const PROBE_TIMEOUT_MS = 5_000;
const DAY_MS = 86_400_000;

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pct = (part, base) => (base > 0 ? round2((part / base) * 100) : null);

function withTimeout(promise, ms, message) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

export function marketLabel(meta) {
  if (meta.market === 'stock') return meta.base;
  return `${meta.base}/${meta.quote}`;
}

/** The instruments one platform can quote or trade, in desk symbol ids. */
export function marketsForPlatform(platformId) {
  const platform = PLATFORMS.find((p) => p.id === platformId);
  if (!platform) return [];
  return SYMBOLS.filter((s) => platform.markets.includes(s.market)).map((s) => ({
    id: s.symbol,
    label: marketLabel(s),
    market: s.market,
  }));
}

function hint(value) {
  if (!value) return '';
  return value.length <= 8 ? '••••••' : `••••${value.slice(-4)}`;
}

function keyRows(platform, env) {
  return platform.env.map((name) => {
    const value = env[name] || '';
    return { name, set: Boolean(value), hint: hint(value) };
  });
}

/** Only the key names that belong to this venue; anything else is ignored. */
export function platformKeyValues(platformId, values = {}) {
  const platform = PLATFORMS.find((p) => p.id === platformId);
  if (!platform || !values || typeof values !== 'object') return {};
  const out = {};
  for (const name of platform.env) {
    const clean = String(values[name] ?? '').trim();
    if (clean) out[name] = clean;
  }
  return out;
}

/** Venues send numbers as strings, sometimes with the thousand separators they prefer. */
function amount(value) {
  if (value == null || value === '') return Number.NaN;
  return Number(String(value).replace(/[,\s]/g, ''));
}

/** Ask the venue itself for the account balance. Throws when the keys are refused. */
export async function venueAccount(platformId, env = process.env, { fetchImpl, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const call = () => {
    switch (platformId) {
      case 'binance':
        return binance.testnetAccount({
          apiKey: env.BINANCE_TESTNET_API_KEY,
          apiSecret: env.BINANCE_TESTNET_API_SECRET,
          fetchImpl,
        }).then((account) => {
          const usdt = (account?.balances ?? []).find((b) => b.asset === 'USDT');
          const balance = Number(usdt?.free ?? 0) + Number(usdt?.locked ?? 0);
          return { balance, equity: balance, currency: 'USDT' };
        });
      case 'bybit':
        return bybit.account({ env, fetchImpl });
      case 'exness':
        return exness.account(env);
      case 'oanda':
        return oanda.account({ env, fetchImpl });
      default:
        throw new Error(`${platformId} has no account endpoint`);
    }
  };
  const account = await withTimeout(call(), timeoutMs, `${platformId} did not answer in ${timeoutMs} ms`);
  return {
    balance: amount(account.balance),
    equity: Number.isFinite(amount(account.equity)) ? amount(account.equity) : amount(account.balance),
    currency: account.currency ?? 'USD',
  };
}

/**
 * Validate a key pair against the exchange before it is saved, so a typo shows
 * up as a message instead of a broken profile.
 */
export async function validatePlatformKeys(platformId, values = {}, { env = process.env, fetchImpl, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const platform = PLATFORMS.find((p) => p.id === platformId);
  if (!platform) return { ok: false, error: `Unknown platform ${platformId || '(empty)'}` };
  if (platform.kind === 'paper' || platform.kind === 'data') {
    return { ok: false, error: `${platform.name} has no account keys to validate` };
  }
  const merged = { ...env, ...platformKeyValues(platform.id, values) };
  const missing = platform.env.filter((name) => !merged[name]);
  if (missing.length) return { ok: false, error: `Missing ${missing.join(', ')}`, missing };
  try {
    const account = await venueAccount(platform.id, merged, { fetchImpl, timeoutMs });
    if (!Number.isFinite(account.balance)) return { ok: false, error: `${platform.name} answered without a balance` };
    return { ok: true, account };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function dailySeries(rows, balance, now) {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const days = [];
  for (let i = DAYS - 1; i >= 0; i -= 1) {
    days.push({ day: new Date(today - i * DAY_MS).toISOString().slice(0, 10), pnl: 0, trades: 0, wins: 0 });
  }
  const index = new Map(days.map((d, i) => [d.day, i]));
  for (const row of rows) {
    if (row.closed_at == null) continue;
    const slot = index.get(new Date(Number(row.closed_at)).toISOString().slice(0, 10));
    if (slot == null) continue;
    days[slot].trades += 1;
    days[slot].pnl += Number(row.pnl) || 0;
    if (Number(row.pnl) > 0) days[slot].wins += 1;
  }
  // Walk backwards: the balance today minus every later day's P&L is the
  // balance that day started with, which is what the percentage divides by.
  const known = Number.isFinite(balance) && balance > 0;
  let running = known ? balance : null;
  for (let i = days.length - 1; i >= 0; i -= 1) {
    const day = days[i];
    day.pnl = round2(day.pnl);
    day.winRate = day.trades ? round2((day.wins / day.trades) * 100) : null;
    if (known) {
      const start = round2(running - day.pnl);
      day.startBalance = start;
      day.pct = pct(day.pnl, start);
      running = start;
    } else {
      day.startBalance = null;
      day.pct = null;
    }
  }
  return days;
}

function sumDays(days, from) {
  return round2(days.slice(from).reduce((total, day) => total + day.pnl, 0));
}

function profileFromRows({ platform, rows, balance, now, env = process.env, extra = {} }) {
  const mine = rows.filter((row) => row.platform === platform.id);
  const closed = mine.filter((row) => row.status === 'closed');
  const wins = closed.filter((row) => Number(row.pnl) > 0).length;
  const daily = dailySeries(closed, balance, now);
  const dayPnl = sumDays(daily, daily.length - 1);
  const weekPnl = round2(daily.reduce((total, day) => total + day.pnl, 0));
  const today = daily.at(-1);
  return {
    id: platform.id,
    name: platform.name,
    kind: platform.kind,
    blurb: platform.blurb,
    markets: marketsForPlatform(platform.id),
    keys: keyRows(platform, env),
    balance: Number.isFinite(balance) ? round2(balance) : null,
    dayPnl,
    dayPct: today?.pct ?? null,
    weekPnl,
    weekPct: pct(weekPnl, daily[0]?.startBalance ?? null),
    trades: {
      total: closed.length,
      wins,
      winRate: closed.length ? round2((wins / closed.length) * 100) : null,
      open: mine.filter((row) => row.status === 'open').length,
    },
    daily,
    ...extra,
  };
}

/**
 * Build every profile plus the combined balance across exchanges.
 * A venue that is not configured, or refuses the keys, reports an error and
 * a null balance instead of failing the whole panel.
 */
export async function profileReport({ manager = null, database, env = process.env, now = Date.now(), fetchImpl } = {}) {
  const account = db.getAccount(database);
  const rows = db.closedPositions(database, 2_000);
  const open = db.openPositions(database);
  const allRows = [...rows, ...open];
  const executor = manager?.state?.().executor ?? null;
  // Venues are asked in parallel: one slow bridge must not hold the panel.
  const profiles = await Promise.all(PLATFORMS.filter((platform) => platform.kind !== 'data').map(async (platform) => {
    if (platform.kind === 'paper') {
      const paperBalance = Number(account.balance);
      return profileFromRows({
        platform,
        rows: allRows,
        balance: paperBalance,
        now,
        env,
        extra: {
          mode: 'paper',
          currency: account.currency || 'USD',
          connected: true,
          configured: true,
          error: null,
        },
      });
    }
    const missing = platform.env.filter((name) => !env[name]);
    const base = {
      platform,
      rows: allRows,
      balance: null,
      now,
      env,
    };
    if (missing.length) {
      return profileFromRows({
        ...base,
        extra: {
          mode: 'unconfigured',
          currency: null,
          connected: false,
          configured: false,
          error: `Add ${missing.join(' and ')} to load this account`,
          missing,
        },
      });
    }
    try {
      const venue = await venueAccount(platform.id, env, { fetchImpl });
      return profileFromRows({
        ...base,
        balance: venue.balance,
        extra: {
          mode: 'live',
          currency: venue.currency,
          equity: round2(venue.equity),
          connected: true,
          configured: true,
          demo: platform.id === 'bybit' ? env.BYBIT_TESTNET === '1' : platform.id === 'binance',
          error: null,
        },
      });
    } catch (err) {
      return profileFromRows({
        ...base,
        extra: {
          mode: 'error',
          currency: null,
          connected: false,
          configured: true,
          error: err.message,
        },
      });
    }
  }));

  const withBalance = profiles.filter((p) => p.balance != null);
  const mixed = [...new Set(withBalance.map((p) => p.currency).filter((c) => c && c !== 'USD' && c !== 'USDT'))];
  const totalBalance = round2(withBalance.reduce((total, p) => total + p.balance, 0));
  const totalDayPnl = round2(withBalance.reduce((total, p) => total + p.dayPnl, 0));
  const totalWeekPnl = round2(withBalance.reduce((total, p) => total + p.weekPnl, 0));
  const startOfDay = round2(withBalance.reduce((total, p) => total + (p.balance - p.dayPnl), 0));

  return {
    totals: {
      currency: 'USD',
      balance: totalBalance,
      dayPnl: totalDayPnl,
      dayPct: pct(totalDayPnl, startOfDay),
      weekPnl: totalWeekPnl,
      weekPct: pct(totalWeekPnl, round2(totalBalance - totalWeekPnl)),
      accounts: withBalance.length,
      connected: profiles.filter((p) => p.connected).length,
      live: withBalance.filter((p) => p.mode === 'live').length,
      mixed: mixed.length > 0,
      mixedCurrencies: mixed,
    },
    profiles,
    mode: executor?.mode ?? 'paper',
    executor: executor && { id: executor.id, name: executor.name, mode: executor.mode, live: executor.live },
    updatedAt: now,
  };
}

/** Symbols the desk can quote for one platform, for the market select. */
export function platformSymbols(platformId) {
  return marketsForPlatform(platformId).map((m) => m.id);
}
