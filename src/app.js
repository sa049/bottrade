import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { AUTO_RESUME, DB_PATH, HEADLESS, HISTORY_BARS, PUBLIC_DIR, ROOT, SYMBOLS, TIMEFRAMES, TOKEN, getSymbol, marketVenue } from './config.js';
import { authCookie, isSecure, loginPage, requestToken, tokenMatches } from './auth.js';
import * as db from './db.js';
import { BotManager } from './engine/bot.js';
import { historyBias, patternReport } from './engine/patterns.js';
import { searchTrades } from './engine/search.js';
import { recommendFutures } from './engine/recommend.js';
import { runBacktest } from './engine/backtest.js';
import { compareStrategies, runWalkForward, toCsv } from './engine/analysis.js';
import { Feed } from './market/feed.js';
import { strategyMeta } from './strategies.js';
import { ensureDailyNews, utcDay } from './news.js';
import { platformStatus, testPlatform } from './platforms/index.js';
import { initSettings, keyStatus, saveKey, saveVenues, venueSettings } from './settings.js';
import { marketsForPlatform, platformKeyValues, profileReport, validatePlatformKeys } from './engine/profiles.js';
import { utcDayStart } from './engine/target.js';

const CRYPTO_SYMBOLS = SYMBOLS.filter((s) => s.market === 'crypto').map((s) => s.symbol);
const ALL_SYMBOLS = SYMBOLS.map((s) => s.symbol);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.zip': 'application/zip',
};

function riskPctFrom(raw, fallback = 1) {
  return Math.max(0.1, Math.min(Number(raw) || fallback, 10));
}

function loadEnvFile(file = path.join(ROOT, '..', '.env')) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBody(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1_000_000) throw new Error('Request body too large');
  }
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('Invalid JSON body');
  }
}

async function readRawBody(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 10_000) throw new Error('Request body too large');
  }
  return body;
}

function serveStatic(publicDir, pathname, res) {
  const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(publicDir, relative);
  const inside = path.relative(path.resolve(publicDir), file);
  if (inside.startsWith('..') || path.isAbsolute(inside)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-TickDeck-Desk': '1' });
    fs.createReadStream(file).pipe(res);
  });
}

function toFlag(raw) {
  if (typeof raw === 'string') return !['0', 'false', 'off', 'no', ''].includes(raw.trim().toLowerCase());
  return Boolean(raw);
}

export async function createApp({ dbPath = DB_PATH, publicDir = PUBLIC_DIR, feedSpeed = 1, autoResume = AUTO_RESUME, dailyBrief = true, token = TOKEN, headless = HEADLESS } = {}) {
  loadEnvFile();
  const database = db.openDb(dbPath);
  initSettings(database);
  const bus = new EventEmitter();
  const log = (message, level = 'info') => {
    const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${message}`;
    if (level === 'error') console.error(line);
    else console.log(line);
  };
  const feed = new Feed({ db: database, log });
  feed.setSpeed(feedSpeed);
  feed.start();
  const manager = new BotManager({ db: database, feed, log });
  manager.on('log', (e) => log(e.message, e.level));

  const clients = new Set();
  const pendingTicks = new Map();

  const broadcast = (event, data) => {
    if (!clients.size) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(payload);
  };

  feed.on('candle', (evt) => {
    broadcast('candle', evt);
    bus.emit('candle', evt);
  });
  feed.on('tick', (evt) => {
    pendingTicks.set(`${evt.symbol}|${evt.timeframe}`, evt);
  });
  const tickFlusher = setInterval(() => {
    if (!pendingTicks.size) return;
    for (const evt of pendingTicks.values()) broadcast('tick', evt);
    pendingTicks.clear();
  }, 300);
  tickFlusher.unref?.();
  manager.on('status', (state) => broadcast('status', state));
  manager.on('trade', (trade) => broadcast('trade', trade));
  manager.on('position', (position) => broadcast('open', position));
  manager.on('equity', (point) => broadcast('equity', point));

  const views = new Map();
  const keepView = async (symbol, timeframe) => {
    const key = `${symbol}|${timeframe}`;
    views.set(key, Date.now());
    await feed.subscribe(symbol, timeframe);
    const botKey = manager.run ? `${manager.run.symbol}|${manager.run.timeframe}` : null;
    if (views.size > 4) {
      const oldest = [...views.entries()].sort((a, b) => a[1] - b[1])[0];
      if (oldest[0] !== botKey) {
        views.delete(oldest[0]);
        feed.unsubscribe(...oldest[0].split('|'));
      }
    }
  };

  const autoResumeEnabled = () => db.getSetting(database, 'auto_resume', autoResume ? '1' : '0') === '1';

  const universeSymbols = (universe, only = null) => {
    const narrow = Array.isArray(only) && only.length > 0
      ? new Set(only.map((s) => String(s).trim().toUpperCase()).filter(Boolean))
      : null;
    // ALL_SYMBOLS and CRYPTO_SYMBOLS are symbol ids; the mixed baskets are meta rows.
    const keep = (symbol) => !narrow || narrow.has(String(symbol).toUpperCase());
    if (!universe || universe === 'all') return ALL_SYMBOLS.filter(keep);
    if (universe === 'crypto') return CRYPTO_SYMBOLS.filter(keep);
    return SYMBOLS.filter((s) => s.market === universe && keep(s.symbol)).map((s) => s.symbol);
  };

  /**
   * One scan across crypto, forex, metals and shares. The confidence gate and
   * the "suggest trades" panel both read from here.
   */
  const scanUniverse = async ({ timeframe = null, universe = 'all', riskPct = null, symbols = null } = {}) => {
    const state = manager.state();
    const pattern = patternReport(database);
    return recommendFutures({
      feed,
      symbols: universeSymbols(universe, symbols),
      equity: state.account.equity,
      riskPct: riskPctFrom(riskPct, manager.run?.risk_pct ?? 1),
      timeframe: timeframe || undefined,
      history: historyBias(pattern),
      pattern,
    });
  };
  manager.scan = (opts) => scanUniverse(opts);
  const settingsState = () => ({
    autoResume: autoResumeEnabled(),
    dailyBrief,
    risk: manager.state().risk,
    halted: manager.dailyHalt(),
  });
  let lastNewsDay = db.latestNews(database)?.day ?? null;

  const runDailyBrief = async (refresh = false) => {
    const day = utcDay();
    if (!refresh && lastNewsDay === day) return null;
    const result = await ensureDailyNews({
      database,
      feed,
      day,
      refresh,
      symbols: CRYPTO_SYMBOLS,
      equity: manager.state().account.equity,
      riskPct: manager.run?.risk_pct ?? 1,
    });
    lastNewsDay = day;
    log(`Daily briefing for ${day} ready${result.cached ? ' (cached)' : ''}`);
    broadcast('news', result.news);
    return result;
  };

  async function analysisInput(body, fixed) {
    const symbol = String(body.symbol || 'BTCUSDT').toUpperCase();
    const timeframe = String(body.timeframe || '5m');
    getSymbol(symbol);
    if (!TIMEFRAMES[timeframe]) throw new Error(`Unknown timeframe ${timeframe}`);
    const bars = Math.max(200, Math.min(Number(body.bars) || 2000, 5000));
    await feed.ensureDepth(symbol, timeframe, bars);
    const account = db.getAccount(database);
    return {
      symbol,
      timeframe,
      candles: db.getCandles(database, symbol, timeframe, bars),
      strategy: fixed.strategy,
      params: body.params ?? {},
      balance: Number(body.balance) || account.initial_balance || 10_000,
      riskPct: Number(body.riskPct) || 1,
    };
  }

  const routes = {
    'GET /api/health': () => ({
      ok: true,
      node: process.version,
      uptime: Math.round(process.uptime()),
      db: path.basename(dbPath),
      binanceUp: feed.binanceUp,
      providers: feed.providers(),
      time: Date.now(),
    }),

    'GET /api/symbols': () => db.listSymbols(database).map((s) => ({ ...s })),

    'GET /api/strategies': () => strategyMeta(),

    'GET /api/bot': () => manager.state(),

    'GET /api/wallet': () => manager.wallet(),

    'GET /api/feed': () => ({
      binanceUp: feed.binanceUp,
      providers: feed.providers(),
      sources: Object.fromEntries(ALL_SYMBOLS.map((s) => [s, feed.sourceOf(s)])),
    }),

    'GET /api/platforms': () => ({
      platforms: platformStatus(),
      providers: feed.providers(),
      defaultVenues: {
        crypto: marketVenue('crypto'),
        forex: marketVenue('forex'),
        stock: marketVenue('stock'),
      },
    }),

    'POST /api/platforms/test': async (_url, body) => testPlatform(String(body?.id ?? '').trim()),

    'GET /api/gate': () => ({
      config: manager.gateConfig(),
      last: manager.lastGate,
      decisions: db.recentGateDecisions(database, 25),
      stats: db.gateStatsSince(database, utcDayStart()),
    }),

    'POST /api/gate': (_url, body) => {
      const config = manager.setGate(body ?? {});
      return { config, last: manager.lastGate };
    },

    'POST /api/gate/run': () => manager.runGate({ action: 'manual' }),

    'GET /api/target': () => manager.state().target,

    'POST /api/target': (_url, body) => {
      manager.setTarget(body ?? {});
      return manager.state().target;
    },

    'GET /api/recommend': async (url) => {
      const only = url.searchParams.get('symbols');
      return scanUniverse({
        universe: url.searchParams.get('universe') ?? 'all',
        symbols: only ? only.split(',') : null,
      });
    },

    'POST /api/recommend/apply': (_url, body) => {
      const result = manager.applyScanPlans(body?.items ?? []);
      return result;
    },

    'GET /api/profiles': () => profileReport({ manager, database }),

    'GET /api/markets': (url) => ({
      platform: url.searchParams.get('platform') ?? 'binance',
      markets: marketsForPlatform(url.searchParams.get('platform') ?? 'binance'),
    }),

    /**
     * Validate a venue's keys against the exchange first, save only when the
     * exchange accepts them, and answer with the refreshed profiles.
     */
    'POST /api/profiles/keys': async (_url, body) => {
      const platform = String(body?.platform ?? '').trim();
      const accepted = platformKeyValues(platform, body?.values && typeof body.values === 'object' ? body.values : {});
      const check = await validatePlatformKeys(platform, accepted);
      if (!check.ok) return { ok: false, platform, error: check.error };
      for (const [name, value] of Object.entries(accepted)) saveKey(database, name, value);
      const profiles = await profileReport({ manager, database });
      const mine = profiles.profiles.find((p) => p.id === platform) ?? null;
      return {
        ok: true,
        platform,
        account: check.account,
        profile: mine,
        keys: keyStatus(database),
        profiles,
      };
    },

    'GET /api/search': (url) => searchTrades(database, url.searchParams.get('q') ?? '', {
      limit: Number(url.searchParams.get('limit')) || 20,
    }),

    'GET /api/patterns': (url) => {
      const limit = Math.max(20, Math.min(Number(url.searchParams.get('limit')) || 2000, 5000));
      return patternReport(database, { limit });
    },

    'POST /api/recommend/submit': async (url, body) => {
      const riskPct = riskPctFrom(body?.riskPct ?? url.searchParams.get('riskPct'), manager.run?.risk_pct ?? 1);
      const pattern = patternReport(database);
      const scan = await scanUniverse({ universe: body?.universe ?? url.searchParams.get('universe') ?? 'all', riskPct });
      const result = await manager.submitSignals(scan.items, { riskPct });
      return { ...result, advice: pattern.advice, timeframe: scan.timeframe };
    },

    'GET /api/news': async (url) => {
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 7, 30));
      const fresh = await runDailyBrief();
      return {
        today: fresh?.news ?? db.latestNews(database),
        history: db.listNews(database, limit),
        generated: Boolean(fresh && !fresh.cached),
      };
    },

    'POST /api/news/refresh': async () => {
      const result = await runDailyBrief(true);
      return { news: result?.news ?? null };
    },

    'GET /api/settings': () => ({
      ...settingsState(),
      keys: keyStatus(database),
      venues: venueSettings(database),
    }),

    'POST /api/settings': (_url, body) => {
      if ('autoResume' in body) {
        const wanted = toFlag(body.autoResume);
        db.setSetting(database, 'auto_resume', wanted ? '1' : '0');
        manager.note(`Auto-resume on restart ${wanted ? 'enabled' : 'disabled'}`);
      }
      return { ...settingsState(), keys: keyStatus(database), venues: venueSettings(database) };
    },

    'POST /api/settings/keys': (_url, body) => {
      const result = saveKey(database, body?.name, body?.value);
      manager.note(result.action === 'saved'
        ? `Saved ${result.name} from the dashboard — the venue picks it up now`
        : `Cleared ${result.name}${result.set ? ' (falls back to .env)' : ''}`);
      return { ...result, keys: keyStatus(database), platforms: platformStatus() };
    },

    'POST /api/settings/venues': (_url, body) => {
      const venues = saveVenues(database, body ?? {});
      manager.note(`Default venues saved: ${Object.entries(venues).map(([m, v]) => `${m} → ${v.value}`).join(', ')}`);
      return { venues };
    },

    'POST /api/bot/restart': () => manager.restartLast(),

    'GET /api/candles': async (url) => {
      const symbol = String(url.searchParams.get('symbol') || 'BTCUSDT').toUpperCase();
      const timeframe = String(url.searchParams.get('timeframe') || '1m');
      getSymbol(symbol);
      if (!TIMEFRAMES[timeframe]) throw new Error(`Unknown timeframe ${timeframe}`);
      await keepView(symbol, timeframe);
      const limit = Math.max(20, Math.min(Number(url.searchParams.get('limit')) || 320, 1000));
      return feed.snapshot(symbol, timeframe, limit);
    },

    'GET /api/positions': (url) => {
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 50, 200));
      return { open: manager.state().openPositions, closed: db.closedPositions(database, limit) };
    },

    'GET /api/trades': (url) => {
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 50, 200));
      return db.closedPositions(database, limit);
    },

    'GET /api/equity': (url) => {
      const limit = Math.max(10, Math.min(Number(url.searchParams.get('limit')) || 240, 1000));
      return db.equitySeries(database, limit);
    },

    'GET /api/events': (url) => {
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 30, 200));
      return db.recentEvents(database, limit);
    },

    'POST /api/bot/start': async (_url, body) => manager.start(body),

    'POST /api/bot/pause': () => manager.pause(),

    'POST /api/bot/resume': (_url, body) => manager.resume({ overrideHalt: Boolean(body?.overrideHalt) }),

    'POST /api/bot/clear-halt': () => manager.clearHalt(),

    'POST /api/bot/stop': (_url, body) => manager.stop(body.reason ?? 'stopped by user'),

    'POST /api/bot/speed': (_url, body) => manager.setSpeed(body.speed),

    'POST /api/bot/close': async (_url, body) => {
      const id = Number(body.id);
      if (!id) throw new Error('Position id is required');
      const closed = await manager.closePosition(id, 'closed by hand');
      if (!closed) throw new Error('Position is not open');
      return manager.state();
    },

    'POST /api/account/reset': (_url, body) => {
      const balance = Number(body.balance) || 10_000;
      db.resetAccount(database, balance);
      manager.note(`Account reset to ${balance} USD`);
      return manager.state();
    },

    'POST /api/backtest': async (_url, body) => runBacktest(await analysisInput(body, { strategy: body.strategy || 'ema_cross' })),

    'POST /api/compare': async (_url, body) => {
      const input = await analysisInput(body, {});
      return compareStrategies({ ...input, strategies: Array.isArray(body.strategies) ? body.strategies : undefined });
    },

    'POST /api/walkforward': async (_url, body) => {
      const input = await analysisInput(body, { strategy: body.strategy || 'ema_cross' });
      return runWalkForward({
        ...input,
        folds: Number(body.folds) || 3,
        lead: Number(body.lead) || 90,
      });
    },
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    try {
      if (token) {
        if (req.method === 'POST' && url.pathname === '/login') {
          const raw = await readRawBody(req);
          const provided = String(new URLSearchParams(raw).get('token') ?? '').trim();
          if (!tokenMatches(provided, token)) {
            res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(loginPage({ error: 'That token is not right.' }));
            return;
          }
          res.writeHead(303, { Location: '/', 'Set-Cookie': authCookie(token, { secure: isSecure(req) }) });
          res.end();
          return;
        }
        if (!tokenMatches(requestToken(req, url), token)) {
          if (url.pathname.startsWith('/api/')) {
            sendJson(res, 401, { error: 'Unauthorized: this desk needs its access token' });
          } else {
            res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(loginPage());
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('token')) {
          res.writeHead(303, { Location: '/', 'Set-Cookie': authCookie(token, { secure: isSecure(req) }) });
          res.end();
          return;
        }
      }
      if (url.pathname === '/api/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write('retry: 2000\n\n');
        res.write(`event: hello\ndata: ${JSON.stringify({ ts: Date.now(), state: manager.state() })}\n\n`);
        clients.add(res);
        const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 20_000);
        heartbeat.unref?.();
        req.on('close', () => {
          clearInterval(heartbeat);
          clients.delete(res);
        });
        return;
      }
      if (url.pathname === '/api/trades.csv') {
        const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 1000, 5000));
        const rows = db.closedPositions(database, limit).map((t) => ({
          id: t.id, symbol: t.symbol, side: t.side, strategy: t.strategy,
          opened: t.opened_at ?? t.openedAt, closed: t.closed_at ?? t.closedAt,
          qty: t.qty, entry: t.entry, exit: t.exit, pnl: t.pnl, reason: t.reason,
        }));
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="tickdeck-trades-${new Date().toISOString().slice(0, 10)}.csv"`,
          'Cache-Control': 'no-store',
        });
        res.end(toCsv(rows, ['id', 'symbol', 'side', 'strategy', 'opened', 'closed', 'qty', 'entry', 'exit', 'pnl', 'reason']));
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        const key = `${req.method} ${url.pathname}`;
        const handler = routes[key];
        if (!handler) {
          sendJson(res, 404, { error: `No route ${key}` });
          return;
        }
        const body = req.method === 'POST' ? await readBody(req) : {};
        const result = await handler(url, body);
        sendJson(res, 200, result ?? { ok: true });
        return;
      }
      if (headless) {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-TickDeck-Desk': '1',
        });
        res.end('TickDeck is running headless: the API is live, the dashboard is not served.\nTry /api/bot, /api/candles, /api/compare over HTTP.\n');
        return;
      }
      serveStatic(publicDir, url.pathname, res);
    } catch (err) {
      const status = err.status ?? (/unknown|required|invalid|not open|enough|daily loss|already met|start the ea|scan is already|threshold|venue/i.test(err.message) ? 400 : 500);
      log(`${req.method} ${url.pathname}: ${err.stack ?? err.message}`, 'error');
      if (!res.headersSent) sendJson(res, status, { error: err.message });
      else res.end();
    }
  });

  manager.resumeFromDb({ autoResume: autoResumeEnabled() }).catch((err) => log(`resume failed: ${err.message}`, 'error'));

  let newsTimer = null;
  if (dailyBrief) {
    newsTimer = setInterval(() => {
      runDailyBrief().catch((err) => log(`daily briefing: ${err.message}`, 'error'));
    }, 60_000);
    newsTimer.unref?.();
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(tickFlusher);
    if (newsTimer) clearInterval(newsTimer);
    feed.stop();
    for (const res of clients) res.end();
    clients.clear();
    await new Promise((resolve) => server.close(resolve));
    database.close();
  };

  return { server, db: database, feed, manager, close, historyBars: HISTORY_BARS };
}
