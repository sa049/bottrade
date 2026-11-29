import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { START_BALANCE, SYMBOLS } from './config.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS symbols (
  symbol TEXT PRIMARY KEY,
  market TEXT NOT NULL,
  base TEXT NOT NULL,
  quote TEXT NOT NULL,
  decimals INTEGER NOT NULL,
  pip REAL NOT NULL,
  spread REAL NOT NULL,
  min_qty REAL NOT NULL,
  qty_step REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS candles (
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  open_time INTEGER NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'sim',
  PRIMARY KEY (symbol, timeframe, open_time)
);
CREATE INDEX IF NOT EXISTS candles_lookup ON candles (symbol, timeframe, open_time DESC);

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  currency TEXT NOT NULL DEFAULT 'USD',
  balance REAL NOT NULL,
  initial_balance REAL NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  strategy TEXT NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  mode TEXT NOT NULL DEFAULT 'paper',
  requested_mode TEXT NOT NULL DEFAULT 'paper',
  venue TEXT,
  status TEXT NOT NULL,
  speed REAL NOT NULL DEFAULT 10,
  risk_pct REAL NOT NULL DEFAULT 1,
  leverage REAL NOT NULL DEFAULT 1,
  risk TEXT NOT NULL DEFAULT '{}',
  note TEXT,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  stopped_at INTEGER
);

CREATE TABLE IF NOT EXISTS positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  qty REAL NOT NULL,
  entry_price REAL NOT NULL,
  sl REAL,
  tp REAL,
  status TEXT NOT NULL DEFAULT 'open',
  exit_price REAL,
  pnl REAL,
  fee REAL NOT NULL DEFAULT 0,
  leverage REAL NOT NULL DEFAULT 1,
  extreme REAL,
  be_moved INTEGER NOT NULL DEFAULT 0,
  trail_active INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'paper',
  broker_order_id TEXT,
  platform TEXT NOT NULL DEFAULT 'paper',
  close_reason TEXT,
  opened_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS positions_status ON positions (status, opened_at DESC);
CREATE INDEX IF NOT EXISTS positions_closed ON positions (status, closed_at DESC);

-- One document per closed trade, so the pattern report reads a local index
-- instead of re-joining positions to runs on every scan. doc_id is the
-- position id, which makes the refresh idempotent: running it again only adds
-- the trades that are missing, and newly closed trades appear on the next run.
CREATE TABLE IF NOT EXISTS pattern_docs (
  doc_id INTEGER PRIMARY KEY,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  strategy TEXT,
  close_reason TEXT,
  pnl REAL NOT NULL,
  opened_at INTEGER NOT NULL,
  closed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pattern_docs_closed ON pattern_docs (closed_at DESC);

-- Every query and how many trades it matched, so a search that finds nothing
-- is visible instead of silently useless.
CREATE TABLE IF NOT EXISTS search_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  query TEXT NOT NULL,
  hits INTEGER NOT NULL,
  at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER,
  ts INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  action TEXT NOT NULL,
  reason TEXT,
  price REAL,
  meta TEXT
);

CREATE TABLE IF NOT EXISTS equity (
  ts INTEGER NOT NULL,
  run_id INTEGER,
  equity REAL NOT NULL,
  balance REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS equity_lookup ON equity (ts DESC);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  run_id INTEGER,
  level TEXT NOT NULL DEFAULT 'info',
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_lookup ON events (id DESC);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS news (
  day TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  items TEXT NOT NULL DEFAULT '[]',
  generated_at INTEGER NOT NULL
);

-- Every confidence-gate look: what the scanner proposed, the confidence it
-- carried, the threshold in force and whether the desk executed or passed.
-- This is the audit trail behind "auto-executes at 70% or better".
CREATE TABLE IF NOT EXISTS gate_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER,
  ts INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT,
  confidence REAL,
  threshold REAL NOT NULL,
  accepted INTEGER NOT NULL,
  executed INTEGER,
  reason TEXT,
  venue TEXT,
  action TEXT NOT NULL DEFAULT 'auto'
);
CREATE INDEX IF NOT EXISTS gate_recent ON gate_decisions (ts DESC);
`;

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 3000');
  db.exec(SCHEMA);
  migrate(db);
  seed(db);
  return db;
}

/** Older desks predate the leverage and risk columns; add them without touching the data. */
function migrate(db) {
  const columns = [
    ['runs', 'leverage', 'REAL NOT NULL DEFAULT 1'],
    ['runs', 'risk', "TEXT NOT NULL DEFAULT '{}'"],
    ['positions', 'leverage', 'REAL NOT NULL DEFAULT 1'],
    ['positions', 'extreme', 'REAL'],
    ['positions', 'be_moved', 'INTEGER NOT NULL DEFAULT 0'],
    ['positions', 'trail_active', 'INTEGER NOT NULL DEFAULT 0'],
    ['positions', 'platform', "TEXT NOT NULL DEFAULT 'paper'"],
    ['runs', 'venue', 'TEXT'],
  ];
  for (const [table, column, ddl] of columns) {
    const present = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!present.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

function seed(db) {
  const upsert = db.prepare(`
    INSERT INTO symbols (symbol, market, base, quote, decimals, pip, spread, min_qty, qty_step)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol) DO UPDATE SET
      market = excluded.market, base = excluded.base, quote = excluded.quote,
      decimals = excluded.decimals, pip = excluded.pip, spread = excluded.spread,
      min_qty = excluded.min_qty, qty_step = excluded.qty_step
  `);
  for (const s of SYMBOLS) {
    upsert.run(s.symbol, s.market, s.base, s.quote, s.decimals, s.pip, s.spread, s.minQty, s.qtyStep);
  }
  db.prepare(`INSERT OR IGNORE INTO accounts (id, currency, balance, initial_balance, updated_at) VALUES (1, 'USD', ?, ?, ?)`)
    .run(START_BALANCE, START_BALANCE, Date.now());
}

/* ---------- candles ---------- */

const candleUpsert = (db) => db.prepare(`
  INSERT INTO candles (symbol, timeframe, open_time, open, high, low, close, volume, source)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(symbol, timeframe, open_time) DO UPDATE SET
    open = excluded.open, high = excluded.high, low = excluded.low,
    close = excluded.close, volume = excluded.volume, source = excluded.source
`);

export function saveCandles(db, symbol, timeframe, candles) {
  const stmt = candleUpsert(db);
  db.exec('BEGIN');
  try {
    for (const c of candles) {
      stmt.run(symbol, timeframe, c.openTime, c.open, c.high, c.low, c.close, c.volume ?? 0, c.source ?? 'sim');
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getCandles(db, symbol, timeframe, limit = 300) {
  const rows = db.prepare(`
    SELECT open_time AS openTime, open, high, low, close, volume, source
    FROM candles WHERE symbol = ? AND timeframe = ?
    ORDER BY open_time DESC LIMIT ?
  `).all(symbol, timeframe, limit);
  return rows.reverse();
}

export function lastCandle(db, symbol, timeframe) {
  const row = db.prepare(`
    SELECT open_time AS openTime, open, high, low, close, volume, source
    FROM candles WHERE symbol = ? AND timeframe = ?
    ORDER BY open_time DESC LIMIT 1
  `).get(symbol, timeframe);
  return row ?? null;
}

export function firstCandle(db, symbol, timeframe) {
  const row = db.prepare(`
    SELECT open_time AS openTime, open, high, low, close, volume, source
    FROM candles WHERE symbol = ? AND timeframe = ?
    ORDER BY open_time ASC LIMIT 1
  `).get(symbol, timeframe);
  return row ?? null;
}

export function candleCount(db, symbol, timeframe) {
  const row = db.prepare('SELECT COUNT(*) AS n FROM candles WHERE symbol = ? AND timeframe = ?').get(symbol, timeframe);
  return row.n;
}

/* ---------- account ---------- */

export function getAccount(db) {
  return db.prepare('SELECT * FROM accounts WHERE id = 1').get();
}

export function setBalance(db, balance) {
  db.prepare('UPDATE accounts SET balance = ?, updated_at = ? WHERE id = 1').run(balance, Date.now());
  return getAccount(db);
}

export function resetAccount(db, balance = START_BALANCE) {
  db.prepare('UPDATE accounts SET balance = ?, initial_balance = ?, updated_at = ? WHERE id = 1').run(balance, balance, Date.now());
  return getAccount(db);
}

/* ---------- runs ---------- */

function mapRun(row) {
  if (!row) return null;
  return { ...row, params: safeJson(row.params, {}), risk: safeJson(row.risk, {}) };
}

function safeJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function createRun(db, run) {
  const now = Date.now();
  const info = db.prepare(`
    INSERT INTO runs (symbol, timeframe, strategy, params, mode, requested_mode, venue, status, speed, risk_pct, leverage, risk, note, started_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    run.symbol, run.timeframe, run.strategy, JSON.stringify(run.params ?? {}),
    run.mode, run.requestedMode ?? run.mode, run.venue ?? null, run.status ?? 'running',
    run.speed ?? 10, run.riskPct ?? 1, run.leverage ?? 1, JSON.stringify(run.risk ?? {}),
    run.note ?? null, now, now,
  );
  return getRun(db, Number(info.lastInsertRowid));
}

export function getRun(db, id) {
  return mapRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(id));
}

export function activeRun(db) {
  return mapRun(db.prepare(`
    SELECT * FROM runs WHERE status IN ('running', 'paused') ORDER BY id DESC LIMIT 1
  `).get());
}

export function updateRun(db, id, patch) {
  const allowed = ['status', 'speed', 'risk_pct', 'leverage', 'risk', 'mode', 'venue', 'note', 'strategy', 'params', 'stopped_at'];
  const keys = Object.keys(patch).filter((k) => allowed.includes(k));
  if (!keys.length) return getRun(db, id);
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  const values = keys.map((k) => (k === 'params' || k === 'risk' ? JSON.stringify(patch[k]) : patch[k]));
  db.prepare(`UPDATE runs SET ${sets}, updated_at = ? WHERE id = ?`).run(...values, Date.now(), id);
  return getRun(db, id);
}

export function recentRuns(db, limit = 20) {
  return db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT ?').all(limit).map(mapRun);
}

/* ---------- positions ---------- */

export function insertPosition(db, pos) {
  const info = db.prepare(`
    INSERT INTO positions (run_id, symbol, side, qty, entry_price, sl, tp, status, fee, leverage, extreme, be_moved, trail_active, mode, platform, broker_order_id, opened_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    pos.runId ?? null, pos.symbol, pos.side, pos.qty, pos.entryPrice,
    pos.sl ?? null, pos.tp ?? null, pos.fee ?? 0, pos.leverage ?? 1,
    pos.extreme ?? pos.entryPrice, pos.beMoved ? 1 : 0, pos.trailActive ? 1 : 0,
    pos.mode ?? 'paper', pos.platform ?? 'paper', pos.brokerOrderId ?? null, pos.openedAt ?? Date.now(),
  );
  return getPosition(db, Number(info.lastInsertRowid));
}

/** Tighten a live position's stop; omitted fields are left alone. */
export function updatePositionStops(db, id, { sl, extreme, beMoved, trailActive } = {}) {
  db.prepare(`
    UPDATE positions SET
      sl = COALESCE(?, sl),
      extreme = COALESCE(?, extreme),
      be_moved = COALESCE(?, be_moved),
      trail_active = COALESCE(?, trail_active)
    WHERE id = ? AND status = 'open'
  `).run(
    sl ?? null, extreme ?? null,
    beMoved == null ? null : beMoved ? 1 : 0,
    trailActive == null ? null : trailActive ? 1 : 0,
    id,
  );
  return getPosition(db, id);
}

export function getPosition(db, id) {
  return db.prepare('SELECT * FROM positions WHERE id = ?').get(id) ?? null;
}

export function closePositionRow(db, id, { exitPrice, pnl, fee, reason }) {
  db.prepare(`
    UPDATE positions SET status = 'closed', exit_price = ?, pnl = ?, fee = ?, close_reason = ?, closed_at = ?
    WHERE id = ? AND status = 'open'
  `).run(exitPrice, pnl, fee, reason ?? null, Date.now(), id);
  return getPosition(db, id);
}

export function openPositions(db, runId) {
  const rows = runId
    ? db.prepare(`SELECT * FROM positions WHERE status = 'open' AND run_id = ? ORDER BY id DESC`).all(runId)
    : db.prepare(`SELECT * FROM positions WHERE status = 'open' ORDER BY id DESC`).all();
  return rows;
}

export function closedPositions(db, limit = 50) {
  return db.prepare(`
    SELECT * FROM positions WHERE status = 'closed' ORDER BY closed_at DESC LIMIT ?
  `).all(limit);
}

/**
 * Bring the pattern index up to date: every closed position becomes one
 * document, keyed by its position id, so a repeat run inserts nothing twice
 * and trades that closed since the last run are added. Returns how many
 * documents this call added.
 */
export function refreshPatternIndex(db) {
  const info = db.prepare(`
    INSERT OR IGNORE INTO pattern_docs (doc_id, symbol, side, strategy, close_reason, pnl, opened_at, closed_at)
    SELECT p.id, p.symbol, p.side, r.strategy, p.close_reason, COALESCE(p.pnl, 0), p.opened_at, p.closed_at
    FROM positions p LEFT JOIN runs r ON r.id = p.run_id
    WHERE p.status = 'closed' AND p.closed_at IS NOT NULL
  `).run();
  return Number(info.changes ?? 0);
}

/** Indexed closed trades, newest first. */
export function readPatternDocs(db, limit = 2000) {
  return db.prepare('SELECT * FROM pattern_docs ORDER BY closed_at DESC LIMIT ?').all(limit);
}

export function patternIndexSize(db) {
  return db.prepare('SELECT COUNT(*) AS docs FROM pattern_docs').get().docs;
}

export function logSearch(db, { query, hits, at = Date.now() }) {
  db.prepare('INSERT INTO search_log (query, hits, at) VALUES (?, ?, ?)').run(String(query ?? ''), Number(hits) || 0, at);
}

export function recentSearches(db, limit = 20) {
  return db.prepare('SELECT * FROM search_log ORDER BY id DESC LIMIT ?').all(limit);
}

export function zeroResultCount(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM search_log WHERE hits = 0').get().n;
}

export function positionStats(db) {
  const row = db.prepare(`
    SELECT COUNT(*) AS trades,
           COALESCE(SUM(CASE WHEN pnl > 0 THEN 1 ELSE 0 END), 0) AS wins,
           COALESCE(SUM(pnl), 0) AS net,
           COALESCE(SUM(fee), 0) AS fees
    FROM positions WHERE status = 'closed'
  `).get();
  return { trades: row.trades, wins: row.wins, net: row.net, fees: row.fees };
}

/* ---------- signals, equity, events ---------- */

export function addSignal(db, s) {
  db.prepare('INSERT INTO signals (run_id, ts, symbol, action, reason, price, meta) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(s.runId ?? null, s.ts ?? Date.now(), s.symbol, s.action, s.reason ?? null, s.price ?? null, JSON.stringify(s.meta ?? {}));
}

export function addEquity(db, { ts = Date.now(), runId = null, equity, balance }) {
  db.prepare('INSERT INTO equity (ts, run_id, equity, balance) VALUES (?, ?, ?, ?)').run(ts, runId, equity, balance);
}

export function equitySeries(db, limit = 240) {
  return db.prepare('SELECT ts, equity, balance FROM equity ORDER BY ts DESC LIMIT ?').all(limit).reverse();
}

export function addEvent(db, { runId = null, level = 'info', message }) {
  db.prepare('INSERT INTO events (ts, run_id, level, message) VALUES (?, ?, ?, ?)').run(Date.now(), runId, level, message);
}

export function recentEvents(db, limit = 40) {
  return db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(limit);
}

export function listSymbols(db) {
  return db.prepare('SELECT * FROM symbols ORDER BY market DESC, symbol').all();
}

/* ---------- settings ---------- */

export function getSetting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(db, key, value) {
  db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, String(value), Date.now());
  return String(value);
}

export function deleteSetting(db, key) {
  db.prepare('DELETE FROM settings WHERE key = ?').run(key);
}

export function allSettings(db) {
  const out = {};
  for (const row of db.prepare('SELECT key, value FROM settings').all()) out[row.key] = row.value;
  return out;
}

/* ---------- news ---------- */

function mapNews(row) {
  if (!row) return null;
  return { ...row, items: safeJson(row.items, []) };
}

export function saveNews(db, { day, title, summary, items, generatedAt = Date.now() }) {
  db.prepare(`
    INSERT INTO news (day, title, summary, items, generated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(day) DO UPDATE SET
      title = excluded.title, summary = excluded.summary,
      items = excluded.items, generated_at = excluded.generated_at
  `).run(day, title, summary, JSON.stringify(items ?? []), generatedAt);
  return getNews(db, day);
}

export function getNews(db, day) {
  return mapNews(db.prepare('SELECT * FROM news WHERE day = ?').get(day));
}

export function latestNews(db) {
  return mapNews(db.prepare('SELECT * FROM news ORDER BY day DESC LIMIT 1').get());
}

export function listNews(db, limit = 7) {
  return db.prepare('SELECT * FROM news ORDER BY day DESC LIMIT ?').all(limit).map(mapNews);
}

/* ---------- daily desk stats ---------- */

export function statsSince(db, since) {
  const row = db.prepare(`
    SELECT COUNT(*) AS trades,
           COALESCE(SUM(CASE WHEN pnl > 0 THEN 1 ELSE 0 END), 0) AS wins,
           COALESCE(SUM(pnl), 0) AS net,
           COALESCE(SUM(fee), 0) AS fees
    FROM positions WHERE status = 'closed' AND closed_at >= ?
  `).get(since);
  return { trades: row.trades, wins: row.wins, net: row.net, fees: row.fees };
}

export function closedSince(db, since) {
  return db.prepare(`
    SELECT id, symbol, side, qty, pnl, fee, close_reason, platform, opened_at, closed_at
    FROM positions WHERE status = 'closed' AND closed_at >= ?
    ORDER BY closed_at ASC
  `).all(since);
}

export function lastRun(db) {
  return mapRun(db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT 1').get());
}

/* ---------- confidence gate ---------- */

export function addGateDecision(db, d) {
  const info = db.prepare(`
    INSERT INTO gate_decisions (run_id, ts, symbol, side, confidence, threshold, accepted, executed, reason, venue, action)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    d.runId ?? null, d.ts ?? Date.now(), d.symbol, d.side ?? null,
    d.confidence ?? null, d.threshold, d.accepted ? 1 : 0,
    d.executed == null ? null : d.executed ? 1 : 0, d.reason ?? null,
    d.venue ?? null, d.action ?? 'auto',
  );
  return Number(info.lastInsertRowid);
}

export function recentGateDecisions(db, limit = 30) {
  return db.prepare('SELECT * FROM gate_decisions ORDER BY id DESC LIMIT ?').all(limit);
}

/** Gate activity for a window, used by the dashboard counters. */
export function gateStatsSince(db, since) {
  const row = db.prepare(`
    SELECT COUNT(*) AS checks,
           COALESCE(SUM(accepted), 0) AS accepted,
           COALESCE(SUM(executed), 0) AS executed
    FROM gate_decisions WHERE ts >= ?
  `).get(since);
  return { checks: row.checks, accepted: row.accepted, executed: row.executed };
}

