import { DATA_PROVIDER, SYMBOLS, getSymbol, marketVenue } from '../config.js';
import * as binance from '../market/binance.js';
import * as exness from './exness.js';
import * as bybit from './bybit.js';
import * as oanda from './oanda.js';
import * as finnhub from './finnhub.js';

/**
 * Every place the desk can trade or take prices from. Exness is a broker on
 * MetaTrader 5, so its rows describe the bridge requirement instead of
 * pretending a REST key is enough.
 */
export const PLATFORMS = [
  {
    id: 'paper',
    name: 'Paper desk',
    kind: 'paper',
    markets: ['crypto', 'forex', 'stock'],
    env: [],
    blurb: 'Internal fills at desk prices. Always available, no keys, no counterparty.',
  },
  {
    id: 'binance',
    name: 'Binance',
    kind: 'exchange',
    markets: ['crypto'],
    env: ['BINANCE_TESTNET_API_KEY', 'BINANCE_TESTNET_API_SECRET'],
    blurb: 'Spot crypto. Market data needs no key; orders go to the Binance testnet when these keys are set.',
  },
  {
    id: 'bybit',
    name: 'Bybit',
    kind: 'exchange',
    markets: ['crypto'],
    env: bybit.BYBIT_ENV,
    blurb: 'USDT perpetuals. Orders use the demo book when BYBIT_TESTNET=1.',
  },
  {
    id: 'exness',
    name: 'Exness (MT5)',
    kind: 'broker',
    markets: ['forex', 'stock'],
    env: exness.EXNESS_ENV,
    blurb: 'MT5 has no public REST API: run the MT5 bridge next to the terminal and point EXNESS_BRIDGE_URL at it.',
  },
  {
    id: 'oanda',
    name: 'OANDA',
    kind: 'broker',
    markets: ['forex'],
    env: oanda.OANDA_ENV,
    blurb: 'Forex and metals on the practice account by default. Also supplies real forex candles.',
  },
  {
    id: 'finnhub',
    name: 'Finnhub',
    kind: 'data',
    markets: ['stock'],
    env: finnhub.FINNHUB_ENV,
    blurb: 'US share quotes and candles. Data only — orders for shares still go to the broker.',
  },
];

const BY_ID = new Map(PLATFORMS.map((p) => [p.id, p]));

export const VENUE_IDS = PLATFORMS.filter((p) => p.kind !== 'data').map((p) => p.id);

export function platformInfo(id) {
  return BY_ID.get(id) ?? null;
}

function configured(platform, env) {
  if (!platform || platform.kind === 'paper') return true;
  return platform.env.every((key) => Boolean(env[key]));
}

function missing(platform, env) {
  if (!platform || platform.kind === 'paper') return [];
  return platform.env.filter((key) => !env[key]);
}

/**
 * Status per platform as this desk can use it right now: ready (paper), live
 * (keys present), data (prices only) or unconfigured, with the exact env names
 * still missing so the dashboard can say what to add.
 */
export function platformStatus(env = process.env) {
  return PLATFORMS.map((platform) => {
    const missingKeys = missing(platform, env);
    const isConfigured = configured(platform, env);
    let mode = 'unconfigured';
    if (platform.kind === 'paper') mode = 'paper';
    else if (platform.kind === 'data') mode = isConfigured ? 'data' : 'unconfigured';
    else if (isConfigured) mode = 'live';
    return {
      id: platform.id,
      name: platform.name,
      kind: platform.kind,
      markets: platform.markets,
      env: platform.env,
      missing: missingKeys,
      connected: isConfigured,
      mode,
      blurb: platform.blurb,
      venue: platform.kind !== 'data',
      testnet: platform.id === 'binance' || (platform.id === 'bybit' && env.BYBIT_TESTNET === '1'),
      symbols: SYMBOLS.filter((s) => platform.markets.includes(s.market)).map((s) => s.symbol),
    };
  });
}

/** Which venue takes orders for this symbol (paper when nothing else is chosen). */
export function venueFor(symbol, env = process.env) {
  const meta = getSymbol(symbol);
  return marketVenue(meta.market, env);
}

/** Which provider supplies candles for this symbol, or null for the simulator. */
export function dataSourceFor(symbol, env = process.env) {
  const meta = getSymbol(symbol);
  const provider = DATA_PROVIDER[meta.market];
  if (provider === 'binance') return meta.binance ? 'binance' : null;
  if (provider === 'oanda') return oanda.configured(env) ? 'oanda' : null;
  if (provider === 'finnhub') return finnhub.configured(env) ? 'finnhub' : null;
  return null;
}

/** Fetch candles for a symbol from its market data provider. */
export async function providerCandles(symbol, timeframe, limit, { env = process.env, now = Date.now(), fetchImpl } = {}) {
  const source = dataSourceFor(symbol, env);
  const meta = getSymbol(symbol);
  if (source === 'binance') return binance.klines(meta.binance, timeframe, limit);
  if (source === 'oanda') return oanda.candles(symbol, timeframe, limit, { env, fetchImpl });
  if (source === 'finnhub') return finnhub.candles(symbol, timeframe, limit, { env, fetchImpl, now });
  throw new Error(`${symbol} has no market data provider`);
}

function adapterFor(id) {
  if (id === 'exness') return exness;
  if (id === 'bybit') return bybit;
  if (id === 'oanda') return oanda;
  if (id === 'finnhub') return finnhub;
  return null;
}

/** One live probe per platform, used by the dashboard and `cli platforms`. */
export async function testPlatform(id, { env = process.env, fetchImpl } = {}) {
  const platform = platformInfo(id);
  if (!platform) throw new Error(`Unknown platform ${id}`);
  if (platform.kind === 'paper') return { id, ok: true, note: 'Paper desk is always available' };
  const adapter = adapterFor(id);
  const needsKeys = platform.kind === 'data' && id === 'finnhub';
  if (!configured(platform, env) && !needsKeys) {
    return { id, ok: false, note: `Not configured — set ${missing(platform, env).join(', ')}`, missing: missing(platform, env) };
  }
  try {
    const res = await adapter.probe(env);
    return { id, ok: res?.ok !== false, note: res?.ok === false ? 'Reachable but not answering as expected' : 'Reachable' };
  } catch (err) {
    return { id, ok: false, note: err.message };
  }
}

/** Symbols the desk can place through this venue. */
export function symbolsForVenue(id, env = process.env) {
  const platform = platformInfo(id);
  if (!platform) return [];
  return SYMBOLS.filter((s) => platform.markets.includes(s.market)).map((s) => s.symbol);
}

export { exness, bybit, oanda, finnhub };
