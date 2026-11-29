import { DEFAULT_VENUE, marketVenue } from './config.js';
import { PLATFORMS, VENUE_IDS } from './platforms/index.js';
import * as db from './db.js';

/**
 * Settings the dashboard can write, kept in the desk database next to the
 * trading state so a phone on the LAN can set a key without editing .env.
 *
 * Two kinds:
 *   env.<NAME>          a credential or endpoint for one platform adapter
 *   venue.<market>      the default execution venue for that market
 *
 * Saved values are pushed into process.env, which is what every adapter and
 * market-data provider already reads, so a saved key works immediately.
 */
export const MARKETS = ['crypto', 'forex', 'stock'];

const ENV_PREFIX = 'env.';
const VENUE_PREFIX = 'venue.';
const MAX_VALUE = 512;

/** The only environment names the dashboard may write. */
export const KEY_DEFS = PLATFORMS.flatMap((platform) =>
  platform.env.map((name) => ({ name, platform: platform.id, platformName: platform.name })));

const BASE_ENV = new Map();
let baseCaptured = false;

/** Remember what the real environment held before this desk applied saved values. */
function captureBase() {
  if (baseCaptured) return;
  for (const { name } of KEY_DEFS) BASE_ENV.set(name, process.env[name]);
  baseCaptured = true;
}

function venueEnvName(market) {
  return `TICKDECK_VENUE_${market.toUpperCase()}`;
}

function hint(value) {
  if (!value) return '';
  return value.length <= 8 ? '••••••' : `••••${value.slice(-4)}`;
}

function validVenue(id) {
  return VENUE_IDS.includes(id);
}

/**
 * Load saved settings into the environment. Call once after the .env file is
 * read and again after nothing else; a saved key always wins over the file.
 */
export function initSettings(database) {
  captureBase();
  let applied = 0;
  for (const { name } of KEY_DEFS) {
    const saved = db.getSetting(database, ENV_PREFIX + name, '');
    if (saved) {
      process.env[name] = saved;
      applied += 1;
    }
  }
  for (const market of MARKETS) {
    const saved = db.getSetting(database, VENUE_PREFIX + market, '');
    if (validVenue(saved)) process.env[venueEnvName(market)] = saved;
  }
  return applied;
}

/** Every writable key, whether it is set, and where its value comes from. */
export function keyStatus(database) {
  return KEY_DEFS.map(({ name, platform, platformName }) => {
    const saved = db.getSetting(database, ENV_PREFIX + name, '');
    const fromEnv = process.env[name] || '';
    const value = saved || fromEnv;
    return {
      name,
      platform,
      platformName,
      set: Boolean(value),
      source: saved ? 'saved' : fromEnv ? 'env' : 'missing',
      hint: saved ? hint(saved) : fromEnv ? hint(fromEnv) : '',
    };
  });
}

/** Save one key, or clear it when the value is empty. */
export function saveKey(database, name, value) {
  captureBase();
  const clean = String(name ?? '').trim();
  if (!KEY_DEFS.some((def) => def.name === clean)) {
    throw new Error(`Unknown key ${clean || '(empty)'} — only a platform key like ${KEY_DEFS[0].name} can be set here`);
  }
  const raw = value === null || value === undefined ? '' : String(value).trim();
  if (raw.length > MAX_VALUE) throw new Error(`${clean} is too long (max ${MAX_VALUE} characters)`);
  if (/[\r\n]/.test(raw)) throw new Error(`${clean} must be one line`);
  if (raw) {
    db.setSetting(database, ENV_PREFIX + clean, raw);
    process.env[clean] = raw;
    return { name: clean, action: 'saved', set: true };
  }
  db.deleteSetting(database, ENV_PREFIX + clean);
  const base = BASE_ENV.get(clean);
  if (base === undefined || base === '') delete process.env[clean];
  else process.env[clean] = base;
  return { name: clean, action: 'cleared', set: Boolean(base) };
}

/** Default venue per market, with the venue list the dashboard offers. */
export function venueSettings(database) {
  const out = {};
  for (const market of MARKETS) {
    const saved = db.getSetting(database, VENUE_PREFIX + market, '');
    out[market] = {
      value: validVenue(saved) ? saved : marketVenue(market),
      saved: Boolean(validVenue(saved)),
      fallback: DEFAULT_VENUE[market] ?? 'paper',
      options: VENUE_IDS,
    };
  }
  return out;
}

/** Store the venue defaults named in the body; returns the whole set back. */
export function saveVenues(database, body = {}) {
  for (const market of MARKETS) {
    if (!(market in body)) continue;
    const id = String(body[market] ?? '').trim();
    if (!validVenue(id)) throw new Error(`Unknown venue ${id || '(empty)'} for ${market}`);
    db.setSetting(database, VENUE_PREFIX + market, id);
    process.env[venueEnvName(market)] = id;
  }
  return venueSettings(database);
}
