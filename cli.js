#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import { DB_PATH, PORT, HOST, SYMBOL_MAP, SYMBOLS, TIMEFRAMES } from './src/config.js';
import { openDb, getCandles, getAccount, activeRun, listSymbols, getSetting, recentGateDecisions } from './src/db.js';
import { runBacktest } from './src/engine/backtest.js';
import { compareStrategies, runWalkForward, toCsv } from './src/engine/analysis.js';
import { patternReport } from './src/engine/patterns.js';
import { searchTrades } from './src/engine/search.js';
import { targetState, utcDayStart } from './src/engine/target.js';
import { normalizeGate } from './src/engine/gate.js';
import { platformStatus } from './src/platforms/index.js';
import { Feed } from './src/market/feed.js';
import { STRATEGIES, strategyMeta } from './src/strategies.js';

const argv = process.argv.slice(2);
const command = argv[0] ?? 'help';
const flags = parseFlags(argv.slice(1));
const base = flags.url ?? `http://127.0.0.1:${flags.port ?? PORT}`;

const color = process.env.NO_COLOR ? (s) => s : (s) => s;
const bold = process.env.NO_COLOR ? (s) => s : (s) => `\x1b[1m${s}\x1b[0m`;
const dim = process.env.NO_COLOR ? (s) => s : (s) => `\x1b[2m${s}\x1b[0m`;
const green = process.env.NO_COLOR ? (s) => s : (s) => `\x1b[32m${s}\x1b[0m`;
const red = process.env.NO_COLOR ? (s) => s : (s) => `\x1b[31m${s}\x1b[0m`;

function parseFlags(args) {
  const out = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) continue;
    const [key, inline] = arg.slice(2).split('=');
    if (inline !== undefined) out[key] = inline;
    else if (args[i + 1] && !args[i + 1].startsWith('--')) {
      out[key] = args[i + 1];
      i += 1;
    } else out[key] = true;
  }
  return out;
}

const TOKEN = flags.token ?? process.env.TICKDECK_TOKEN ?? '';

async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(base + path, {
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
        ...(options.headers ?? {}),
      },
    });
  } catch {
    const err = new Error(`Cannot reach the desk at ${base}. Start it with: node cli.js start (or pass --url)`);
    err.offline = true;
    throw err;
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data;
}

const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body ?? {}) });

/** GET that returns the raw body (JSON parses, text passes through). */
async function get(path, type = 'application/json') {
  const res = await fetch(base + path, {
    headers: { Accept: type, ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}) },
  });
  const text = await res.text();
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      message = JSON.parse(text)?.error ?? message;
    } catch {
      // a non-JSON error body (CSV, HTML) keeps the status line
    }
    throw new Error(message);
  }
  return type === 'application/json' && text ? JSON.parse(text) : text;
}

/** --session 08-17 or 08-17,1-5 (UTC hours, optional ISO weekdays). */
function parseSession(spec) {
  const [hours, days] = String(spec).split(',');
  const [start, end] = String(hours ?? '').split('-').map(Number);
  const out = {
    startHour: Number.isFinite(start) ? start : 0,
    endHour: Number.isFinite(end) ? end : 24,
  };
  if (days) {
    out.days = days.split('-').map(Number).filter((d) => d >= 1 && d <= 7);
    if (out.days.length === 2 && out.days[0] < out.days[1]) {
      out.days = Array.from({ length: out.days[1] - out.days[0] + 1 }, (_, i) => out.days[0] + i);
    }
  }
  return out;
}

const money = (n) => `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signedMoney = (n) => (n >= 0 ? green(`+${money(n)}`) : red(money(n)));

function showStatus(bot) {
  const run = bot.run;
  const account = bot.account;
  const line = (label, value) => console.log(`  ${dim(label.padEnd(11))}${value}`);
  console.log(`\n${bold('TickDeck')} ${run ? `· ${run.status}` : '· idle'}`);
  if (run) {
    line('run', `#${run.id}  ${run.symbol} ${run.timeframe}  ${run.strategy}  ${Math.round(run.speed)}x  risk ${run.risk_pct}%  ${run.leverage ?? 1}x lev`);
    line('venue', bot.executor ? `${bot.executor.name}${bot.executor.live ? '' : ' (no live fills)'}` : (run.mode === 'testnet' ? 'Binance testnet' : 'paper account'));
    if (bot.executor?.note) line('note', dim(bot.executor.note));
    if (run.note) line('note', run.note);
  }
  line('equity', `${money(account.equity)}  (${signedMoney(account.equity - account.initialBalance)})`);
  line('balance', money(account.balance));
  const wallet = bot.wallet;
  if (wallet) {
    line('free margin', `${money(wallet.freeMargin)}  (${money(wallet.usedMargin)} used, ${wallet.marginLevel == null ? 'no margin level' : `${wallet.marginLevel}x`})`);
  }
  if (bot.openPositions.length) {
    for (const p of bot.openPositions) {
      line('open', `${p.side} ${p.qty} ${p.symbol} @ ${p.entry_price}  SL ${p.sl}  TP ${p.tp}  ${signedMoney(p.unrealized)}`);
    }
  } else {
    line('open', 'flat');
  }
  const stats = bot.stats ?? { trades: 0, wins: 0, net: 0 };
  const wr = stats.trades ? `${Math.round((stats.wins / stats.trades) * 100)}% wins` : 'no closed trades';
  line('trades', `${stats.trades}  (${wr}, net ${signedMoney(stats.net)})`);
  if (bot.risk) {
    line('risk', `max ${bot.risk.maxPositions} pos · daily stop ${bot.risk.dailyLossPct}% · ${bot.session?.enabled ? `session ${bot.session.open ? 'open' : 'closed'} (${bot.session.label})` : 'no session filter'}`);
  }
  if (bot.daily && bot.daily.limit > 0) {
    line('today', `${signedMoney(bot.daily.pnl)}  of ${money(-bot.daily.limit)} daily limit (${bot.daily.usedPct}% used)`);
  }
  if (bot.halted) line('halted', red(bot.halted.reason ?? 'daily loss limit hit'));
  if (bot.gate) line('gate', `${bot.gate.enabled ? `on at ${bot.gate.threshold}% (max ${bot.gate.maxPerScan}/scan)` : 'off'}${bot.gate.last ? dim(` · last scan: ${bot.gate.last.accepted} at/above, ${bot.gate.last.executed} executed`) : ''}`);
  if (bot.target?.enabled) line('target', `${bot.target.dailyPct}% today · ${signedMoney(bot.target.gained)} of ${money(bot.target.needed)} · ${bot.target.projection.verdict}${bot.target.reached ? ' · reached' : ''}`);
  console.log('');
}

async function cmdStatus() {
  showStatus(await api('/api/bot'));
}

async function cmdBot() {
  const action = flags.action ?? argv[1] ?? 'status';
  if (action === 'status') return cmdStatus();
  if (action === 'start') {
    const body = {
      symbol: (flags.symbol ?? 'EURUSD').toUpperCase(),
      timeframe: flags.tf ?? '1m',
      strategy: flags.strategy ?? 'ema_cross',
      mode: flags.mode ?? 'paper',
      venue: flags.venue ?? null,
      speed: Number(flags.speed ?? 10),
      riskPct: Number(flags.risk ?? 1),
      leverage: Number(flags.leverage ?? 2),
      risk: {
        maxPositions: Number(flags.positions ?? 1),
        dailyLossPct: Number(flags['daily-loss'] ?? 3),
        breakEven: { enabled: flags['break-even'] !== 'off', atr: 1 },
        trailing: { enabled: flags.trailing !== 'off', startAtr: 1.5, atr: 1.2 },
        sessions: flags.session
          ? { enabled: true, ...parseSession(flags.session) }
          : { enabled: false },
      },
      overrideHalt: flags.override === true || flags.override === 'true',
    };
    if (!SYMBOL_MAP.has(body.symbol)) throw new Error(`Unknown symbol ${body.symbol}. Try one of: ${[...SYMBOL_MAP.keys()].join(', ')}`);
    if (!['paper', 'live', 'testnet'].includes(body.mode)) throw new Error(`Unknown mode ${body.mode}. Use paper, live (add --venue exness|bybit|oanda|binance) or testnet`);
    if (flags.venue && !['paper', 'binance', 'bybit', 'exness', 'oanda'].includes(String(flags.venue))) throw new Error(`Unknown venue ${flags.venue}. Use paper, binance, bybit, exness or oanda`);
    if (!TIMEFRAMES[body.timeframe]) throw new Error(`Unknown timeframe ${body.timeframe}. Try 1m, 5m, 15m or 1h`);
    if (!STRATEGIES[body.strategy]) throw new Error(`Unknown strategy: ${body.strategy}. Try one of: ${Object.keys(STRATEGIES).join(', ')}`);
    const bot = await post('/api/bot/start', body);
    showStatus(bot);
    return;
  }
  if (!['pause', 'resume', 'stop'].includes(action)) throw new Error(`Unknown bot action "${action}". Use start, pause, resume, stop or status`);
  showStatus(await post(`/api/bot/${action}`, {}));
}

const verdictTag = (verdict) => (verdict === 'edge' ? green('edge') : verdict === 'leak' ? red('leak') : dim('thin'));

/** One scan, laid out the way the dashboard shows it. */
function renderIdeas(data) {
  const pct = (n) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
  const stamp = new Date(data.asOf ?? Date.now()).toISOString().slice(11, 19);
  console.log(`\n${bold('Futures ideas')}  ${data.timeframe}  equity ${money(data.equity)}  risk ${data.riskPct}%  cap ${data.maxLeverage}x  ${dim(`${stamp} UTC`)}`);
  for (const it of data.items) {
    if (it.error) {
      console.log(`  ${it.symbol.padEnd(9)} ${red(it.error)}`);
      continue;
    }
    const direction = it.direction === 'LONG' ? green('LONG ') : it.direction === 'SHORT' ? red('SHORT') : dim('WAIT ');
    const plan = it.tradeable
      ? `entry ${it.entry}  stop ${it.stop}  target ${it.target}  ${it.leverage}x  margin ${money(it.margin)}`
      : 'no setup';
    console.log(`  ${it.symbol.padEnd(9)} ${direction} ${String(it.score).padStart(4)}  ${String(it.confidence).padStart(3)}%  ${pct(it.metrics.changePct).padStart(8)}  ${plan}`);
    const learn = it.history ? `  history ${it.history.wins}/${it.history.n} (${it.historyAdj > 0 ? '+' : ''}${it.historyAdj})` : '';
    console.log(`  ${''.padEnd(9)} ${dim(it.reasons.slice(0, 2).join(' · ') + learn)}`);
  }
  if (data.top) {
    console.log(`\n  ${bold('Top idea')}  ${data.top.direction} ${data.top.contract} ${data.top.leverage}x on ${data.top.strategyHint}`);
  } else {
    console.log(`\n  ${dim('No actionable setup right now.')}`);
  }
  renderLessons(data.learning);
  console.log(`  ${dim(data.note)}\n`);
}

/** Conclusions drawn from the trades this desk has stored. */
function renderLessons(learning) {
  if (!learning) return;
  console.log(`\n  ${bold('What your stored trades say')}`);
  console.log(`  ${learning.advice}`);
  for (const c of learning.conclusions ?? []) {
    console.log(`  ${verdictTag(c.verdict)}  ${c.text}`);
  }
  const o = learning.overall;
  console.log(`  ${dim(`${o.trades} closed trade${o.trades === 1 ? '' : 's'} · ${o.winRate}% wins · ${signedMoney(o.net)} net · expectancy ${signedMoney(o.avgPnl)}/trade · profit factor ${o.profitFactor} · an edge needs ${learning.minSample}`)}`);
}

async function submitAll(riskPct) {
  const res = await post('/api/recommend/submit', { riskPct });
  console.log(`\n  ${bold('Submit all signals')}  ${res.submitted.length} filled · ${res.skipped.length} skipped · ${res.open} open`);
  for (const s of res.submitted) {
    console.log(`  ${green('FILL')} ${s.side.toUpperCase().padEnd(5)} ${String(s.qty).padEnd(10)} ${s.symbol.padEnd(9)} @ ${s.entry}  SL ${s.stop}  TP ${s.target}  ${s.leverage}x  ${s.confidence}%`);
  }
  for (const s of res.skipped) {
    console.log(`  ${dim('SKIP')} ${(s.side ?? '').toUpperCase().padEnd(5)} ${s.symbol.padEnd(9)} ${s.reason}`);
  }
  console.log('');
}

async function cmdRecommend() {
  const riskPct = Number(flags.risk ?? 1);
  const universe = flags.universe ?? 'all';
  const once = async () => {
    const data = await api(`/api/recommend?riskPct=${riskPct}&universe=${encodeURIComponent(universe)}`);
    if (flags.watch !== undefined && process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[H');
    renderIdeas(data);
    if (flags.submit !== undefined) await submitAll(riskPct);
    return data;
  };
  const every = flags.watch === undefined ? 0 : Math.max(3, Number(flags.watch) || 0);
  if (!every) return once();
  for (;;) {
    await once();
    console.log(dim(`  live: refreshing every ${every}s — Ctrl-C to stop`));
    await new Promise((resolve) => setTimeout(resolve, every * 1000));
  }
}

async function cmdPlatforms() {
  let data = null;
  try {
    data = await api('/api/platforms');
  } catch (err) {
    if (!err.offline) throw err;
  }
  const platforms = data?.platforms ?? platformStatus();
  const up = new Map((data?.providers ?? []).map((p) => [p.id, p.up]));
  console.log(`\n${bold('Platforms')}  ${dim(data ? 'keys read by the running desk' : 'read from this machine (desk not running, so nothing was probed)')}`);
  for (const p of platforms) {
    const mode = p.mode === 'live' ? green('live') : p.mode === 'data' ? bold('data') : p.mode === 'paper' ? dim('paper') : red('not set up');
    const right = p.connected ? dim(`${p.symbols.length} symbols`) : red(`needs ${p.missing.join(', ')}`);
    console.log(`  ${bold(p.name.padEnd(16))} ${mode.padEnd(12)} ${p.markets.join('/').padEnd(20)} ${right}`);
    console.log(`  ${''.padEnd(16)} ${dim(p.blurb)}`);
  }
  if (data) {
    console.log(`\n  ${bold('Market data')}`);
    for (const [id, state] of up) {
      console.log(`  ${id.padEnd(9)} ${state === true ? green('reachable') : state === false ? red('down — simulator used') : dim('not probed')}`);
    }
  }
  console.log(`\n  ${dim('Exness trades through the MT5 bridge in scripts/mt5-bridge — see README "Platforms".')}\n`);
}

async function cmdGate() {
  if (flags.on !== undefined || flags.off !== undefined || flags.threshold !== undefined) {
    const body = {};
    if (flags.off !== undefined) body.enabled = false;
    if (flags.on !== undefined) body.enabled = true;
    if (flags.threshold !== undefined) body.threshold = Number(flags.threshold);
    if (flags.max !== undefined) body.maxPerScan = Number(flags.max);
    const res = await post('/api/gate', body);
    console.log(`\n  ${bold('Confidence gate')} ${res.config.enabled ? green(`on at ${res.config.threshold}%`) : red('off')} · up to ${res.config.maxPerScan} signals per scan\n`);
    return;
  }
  if (flags.run !== undefined) {
    const res = await post('/api/gate/run', {});
    console.log(`\n${bold('Gate run')}  ${res.scanned} scanned · ${res.accepted} at/above ${res.threshold}% · ${res.executed} executed${res.error ? red(` · ${res.error}`) : ''}`);
    for (const d of res.decisions) {
      const tag = d.executed ? green('FILL') : d.accepted ? bold('PASS') : dim('SKIP');
      console.log(`  ${tag} ${(d.side ?? '').toUpperCase().padEnd(5)} ${d.symbol.padEnd(9)} ${String(d.confidence ?? '–').padStart(3)}%  ${d.reason}`);
    }
    console.log('');
    return;
  }
  let data;
  try {
    data = await api('/api/gate');
  } catch (err) {
    if (!err.offline) throw err;
    const database = openDb(flags.db ?? DB_PATH);
    try {
      data = {
        config: normalizeGate(JSON.parse(getSetting(database, 'gate_config', '{}'))),
        last: null,
        stats: null,
        decisions: recentGateDecisions(database, 20),
      };
    } finally {
      database.close();
    }
    console.log(dim('  (desk not running — config and decisions read from the local store)'));
  }
  const c = data.config;
  console.log(`\n${bold('Confidence gate')}  ${c.enabled ? green(`on at ${c.threshold}%`) : red('off')} · max ${c.maxPerScan}/scan · ${c.timeframe} scan`);
  if (data.stats) console.log(`  ${dim(`${data.stats.checks} checks · ${data.stats.accepted} at/above threshold · ${data.stats.executed} executed since UTC midnight`)}`);
  if (!data.decisions.length) {
    console.log(`  ${dim('No decisions yet — start the EA, then node cli.js gate --run.')}\n`);
    return;
  }
  console.log('');
  for (const d of data.decisions) {
    const tag = d.executed ? green('FILL') : d.accepted ? bold('PASS') : dim('SKIP');
    const stamp = new Date(d.ts).toISOString().slice(11, 19);
    console.log(`  ${stamp} ${tag} ${(d.side ?? '').toUpperCase().padEnd(5)} ${d.symbol.padEnd(9)} ${String(d.confidence ?? '–').padStart(3)}%  ${dim(`${d.action} · ${d.reason}`)}`);
  }
  console.log('');
}

async function cmdTarget() {
  if (flags.set !== undefined || flags.off !== undefined || flags.on !== undefined || flags['stop-at'] !== undefined) {
    const body = {};
    if (flags.set !== undefined) body.dailyPct = Number(flags.set);
    if (flags.off !== undefined) body.enabled = false;
    if (flags.on !== undefined) body.enabled = true;
    if (flags['stop-at'] !== undefined) body.stopAtTarget = String(flags['stop-at']) !== 'off';
    await post('/api/target', body);
  }
  let target;
  try {
    target = await api('/api/target');
  } catch (err) {
    if (!err.offline) throw err;
    const database = openDb(flags.db ?? DB_PATH);
    try {
      const account = getAccount(database);
      target = targetState(database, { equity: account.equity, balance: account.balance, config: JSON.parse(getSetting(database, 'target_config', '{}')) });
    } finally {
      database.close();
    }
    console.log(dim('  (desk not running — target computed from the local store)'));
  }
  const p = target.projection;
  const sign = target.gained >= 0 ? green : red;
  console.log(`\n${bold('Daily target')}  ${target.dailyPct}% of ${money(target.startBalance)}  ${dim(`(${target.day} UTC)`)}`);
  console.log(`  ${sign(signedMoney(target.gained))}  of ${money(target.needed)} needed  · ${Math.max(0, target.pctOfTarget).toFixed(1)}% of target${target.reached ? green(' · reached') : ''}`);
  console.log(`  ${target.stats.trades} trades today · ${target.stats.winRate == null ? 'no win rate yet' : `${Math.round(target.stats.winRate * 100)}% wins`} · R ${target.stats.rr ? target.stats.rr.toFixed(2) : '–'} · net ${signedMoney(target.stats.net)}`);
  console.log(`\n  ${bold('What the target requires')}`);
  console.log(`  at ${target.stats.winRate == null ? 'current' : `${Math.round(target.stats.winRate * 100)}%`} win rate: ${p.perTradePct == null ? dim('not measurable yet') : `${p.perTradePct.toFixed(2)}%/trade, ${p.tradesNeeded == null ? 'never reaches the target' : `${p.tradesNeeded} trades to ${target.dailyPct}%`}`}`);
  console.log(`  for the rest of today (${p.tradesLeft} trades): ${p.neededWinRate == null ? '–' : `${Math.round(Math.min(p.neededWinRate, 1) * 100)}% wins needed`}  ${dim(`(80% band: ${p.neededWinRate80 == null ? '–' : `${Math.round(Math.min(p.neededWinRate80, 1) * 100)}%`})`)}`);
  console.log(`  ${p.verdict === 'on-track' ? green(p.verdict) : red(p.verdict)}  ${p.verdictText}`);
  console.log(`\n  ${dim(target.honestNote)}\n`);
}

async function cmdSearch() {
  const query = flags.q ?? (argv[1] && !argv[1].startsWith('--') ? argv[1] : '');
  if (!query.trim()) throw new Error('Say what to search: node cli.js search "btc long win"');
  let result;
  try {
    result = await api(`/api/search?q=${encodeURIComponent(query)}&limit=${Number(flags.limit ?? 20)}`);
  } catch (err) {
    if (!err.offline) throw err;
    const db = openDb(flags.db ?? DB_PATH);
    try {
      result = searchTrades(db, query, { limit: Number(flags.limit ?? 20) });
    } finally {
      db.close();
    }
    console.log(dim('  (desk not running — searched the local trade index)'));
  }
  console.log(`\n${bold('Search')} "${result.query}"  ${result.total} of ${result.indexed} indexed trades  ${dim(`${result.tookMs} ms`)}`);
  if (!result.hits.length) {
    console.log(`  ${dim('No stored trade matches. The miss is logged so you can see what you searched for.')}\n`);
    return;
  }
  for (const [i, hit] of result.hits.entries()) {
    const side = hit.side === 'long' ? green('LONG ') : red('SHORT');
    console.log(`  ${String(i + 1).padStart(2)}. ${hit.symbol.padEnd(9)} ${side} ${hit.outcome === 'win' ? green('win ') : red('loss')} ${signedMoney(hit.pnl).padStart(8)}  ${hit.sessionLabel.split(' (')[0].padEnd(9)} ${hit.reason.padEnd(16)} score ${hit.score}`);
    console.log(`      ${dim(`${hit.strategy} · matched ${hit.matched.join(', ') || 'filters'} · closed ${new Date(hit.closedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`)}`);
  }
  console.log('');
}

async function cmdPatterns() {
  let report;
  try {
    report = await api(`/api/patterns?limit=${Number(flags.limit ?? 2000)}`);
  } catch (err) {
    if (!err.offline) throw err;
    const db = openDb(flags.db ?? DB_PATH);
    try {
      report = patternReport(db);
    } finally {
      db.close();
    }
    console.log(dim('  (desk not running — read straight from the local trade store)'));
  }
  const o = report.overall;
  console.log(`\n${bold('Trade patterns')}  ${o.trades} closed · ${o.openNow} open · ${o.winRate}% wins · net ${signedMoney(o.net)}`);
  console.log(`  expectancy ${signedMoney(o.avgPnl)}/trade  avg win ${money(o.avgWin)}  avg loss ${money(-o.avgLoss)}  profit factor ${o.profitFactor}  hold ${o.avgHoldMinutes}m`);
  console.log(`\n  ${bold('Conclusion')}`);
  console.log(`  ${report.advice}`);
  for (const c of report.conclusions) console.log(`  ${verdictTag(c.verdict)}  ${c.text}`);

  const table = (title, rows) => {
    if (!rows.length) return;
    console.log(`\n  ${bold(title)}`);
    for (const g of rows.slice(0, 6)) {
      const pad = g.label.padEnd(28).slice(0, 28);
      console.log(`  ${pad} ${String(g.trades).padStart(3)} trades  ${String(g.winRate).padStart(5)}%  ${signedMoney(g.net).padStart(11)}  ${signedMoney(g.avgPnl)}/trade`);
    }
  };
  table('By symbol and side', report.groups.symbolSide);
  table('By strategy', report.groups.strategy);
  table('By session (UTC)', report.groups.session);
  table('By exit', report.groups.exit);
  console.log(`\n  ${dim(`${report.window.stored} stored trades judged; a pattern needs ${report.minSample} or it stays "thin".`)}\n`);
}

async function cmdBalance() {
  const w = await api('/api/wallet');
  const line = (label, value) => console.log(`  ${dim(label.padEnd(15))}${value}`);
  console.log(`\n${bold('Balance')}  ${w.currency}`);
  line('balance', money(w.balance));
  line('equity', `${money(w.equity)}  (unrealized ${signedMoney(w.unrealized)})`);
  line('day pnl', signedMoney(w.dayPnl));
  line('free margin', money(w.freeMargin));
  line('used margin', money(w.usedMargin));
  line('margin level', w.marginLevel == null ? dim('no open exposure') : `${w.marginLevel.toFixed(2)}  (${w.effectiveLeverage}x effective)`);
  line('buying power', `${money(w.buyingPower)}  at ${w.maxLeverage}x max`);
  if (w.positions.length) {
    for (const p of w.positions) {
      line('position', `${p.side} ${p.qty} ${p.symbol} @ ${p.entry_price}  ${p.leverage}x  margin ${money(p.margin)}  ${signedMoney(p.unrealized)}`);
    }
  } else {
    line('positions', 'flat');
  }
  console.log('');
}

async function cmdNews() {
  const data = flags.refresh ? { news: (await post('/api/news/refresh', {})).news } : await api(`/api/news?limit=${Number(flags.limit ?? 7)}`);
  const news = data.news ?? data.today;
  if (!news) {
    console.log(`\n  ${dim('No briefing yet — the desk writes one per UTC day.')}\n`);
    return;
  }
  console.log(`\n${bold(news.day)}  ${news.title}`);
  console.log(`\n${news.summary}\n`);
  for (const item of news.items) {
    const tone = item.tone === 'up' ? green : item.tone === 'down' ? red : (s) => s;
    console.log(`  ${tone('·')} ${bold(item.title)}`);
    console.log(`    ${dim(item.body)}`);
  }
  if (data.history?.length > 1) {
    console.log(`\n  ${dim(`Earlier: ${data.history.slice(1).map((n) => n.day).join(', ')}`)}`);
  }
  console.log('');
}

async function cmdResume() {
  const bot = await post('/api/bot/restart', {});
  console.log(`\n  ${dim('Resumed the last run.')}`);
  showStatus(bot);
}

async function cmdBacktest() {
  const body = {
    symbol: (flags.symbol ?? 'EURUSD').toUpperCase(),
    timeframe: flags.tf ?? '5m',
    strategy: flags.strategy ?? 'ema_cross',
    bars: Number(flags.bars ?? 2000),
    riskPct: Number(flags.risk ?? 1),
  };
  let result;
  try {
    result = await post('/api/backtest', body);
  } catch (err) {
    if (err.offline || /fetch failed|ECONNREFUSED|HTTP 404/i.test(err.message)) {
      result = await localBacktest(body);
    } else {
      throw err;
    }
  }
  const m = result.metrics;
  console.log(`\n${bold('Backtest')}  ${result.symbol} ${result.timeframe}  ${result.strategy}  ${result.bars} bars  fee 0.01%/side`);
  console.log(`  net            ${signedMoney(m.net)}  (${m.netPct}%)`);
  console.log(`  end balance    ${money(result.endBalance)} from ${money(result.startBalance)}`);
  console.log(`  trades         ${m.trades}  win rate ${m.winRate}%  (${m.wins}W / ${m.losses}L)`);
  console.log(`  profit factor  ${m.profitFactor}`);
  console.log(`  avg trade      ${signedMoney(m.avgTrade)}`);
  console.log(`  max drawdown   ${m.maxDrawdownPct}%`);
  console.log(`  sharpe         ${m.sharpe}`);
  console.log(`  best / worst   ${money(m.best)} / ${money(m.worst)}\n`);
}

async function localBacktest(body) {
  const db = openDb(flags.db ?? DB_PATH);
  const feed = new Feed({ db, log: () => {} });
  try {
    await feed.ensureDepth(body.symbol, body.timeframe, body.bars);
    const candles = getCandles(db, body.symbol, body.timeframe, body.bars);
    const account = getAccount(db);
    return runBacktest({
      ...body,
      candles,
      balance: account.initial_balance,
      params: {},
    });
  } finally {
    feed.stop();
    db.close();
  }
}

async function cmdCompare() {
  const body = {
    symbol: (flags.symbol ?? 'EURUSD').toUpperCase(),
    timeframe: flags.tf ?? '5m',
    bars: Number(flags.bars ?? 2000),
    riskPct: Number(flags.risk ?? 1),
  };
  const post2 = async (path, payload) => {
    try {
      return await post(path, payload);
    } catch (err) {
      if (err.offline || /fetch failed|ECONNREFUSED|HTTP 404/i.test(err.message)) return null;
      throw err;
    }
  };
  const api = await post2('/api/compare', body);
  let result = api;
  if (!result) {
    const db = openDb(flags.db ?? DB_PATH);
    const feed = new Feed({ db, log: () => {} });
    try {
      await feed.ensureDepth(body.symbol, body.timeframe, body.bars);
      result = compareStrategies({ ...body, candles: getCandles(db, body.symbol, body.timeframe, body.bars) });
    } finally {
      feed.stop();
      db.close();
    }
  }
  console.log(`\n${bold('Compare EAs')}  ${result.symbol} ${result.timeframe}  ${result.bars} bars`);
  console.log(dim('  EA                net          win %     PF    max DD   trades'));
  for (const row of [...result.rows, result.buyHold]) {
    const m = row.metrics;
    console.log(`  ${row.name.padEnd(18)}${signedMoney(m.net).padStart(12)}  ${String(m.winRate).padStart(6)}%  ${String(m.profitFactor).padStart(5)}  ${String(m.maxDrawdownPct).padStart(7)}%  ${String(m.trades).padStart(6)}`);
  }
  const best = [...result.rows].sort((a, b) => b.metrics.net - a.metrics.net)[0];
  const verdict = best.metrics.net >= result.buyHold.metrics.net
    ? `${best.name} beats buy & hold on this window`
    : 'Buy & hold beat every EA on this window — trade with care';
  console.log(`\n  ${verdict}\n`);
}

async function cmdWalkForward() {
  const strategy = flags.strategy ?? 'ema_cross';
  const body = {
    symbol: (flags.symbol ?? 'EURUSD').toUpperCase(),
    timeframe: flags.tf ?? '5m',
    strategy,
    bars: Number(flags.bars ?? 2000),
    riskPct: Number(flags.risk ?? 1),
    folds: Number(flags.folds ?? 3),
  };
  let result;
  try {
    result = await post('/api/walkforward', body);
  } catch (err) {
    if (!err.offline && !/fetch failed|ECONNREFUSED|HTTP 404/i.test(err.message)) throw err;
    const db = openDb(flags.db ?? DB_PATH);
    const feed = new Feed({ db, log: () => {} });
    try {
      await feed.ensureDepth(body.symbol, body.timeframe, body.bars);
      result = runWalkForward({ ...body, candles: getCandles(db, body.symbol, body.timeframe, body.bars) });
    } finally {
      feed.stop();
      db.close();
    }
  }
  console.log(`\n${bold('Walk-forward')}  ${result.symbol} ${result.timeframe}  ${result.strategy}  ${result.folds} folds  ${result.trainBars} train bars per fold`);
  for (const f of result.foldRows) {
    const o = f.outOfSample;
    console.log(`  fold ${f.index}  params ${JSON.stringify(f.params)}  in-sample ${signedMoney(f.inSample.net)}  out-of-sample ${signedMoney(o.net)}  (${o.trades} trades, win ${o.winRate}%)`);
  }
  const oos = result.outOfSample;
  console.log(`  total OOS     ${signedMoney(oos.net)}  (${oos.netPct}%)  end balance ${money(result.endBalance)}`);
  console.log(`  folds +       ${oos.profitableFolds}/${result.folds}  profit factor ${oos.profitFactor}  max DD ${oos.maxDrawdownPct}%`);
  console.log(`  efficiency    ${result.efficiency === null ? 'n/a' : `${result.efficiency}% of the in-sample result survived out-of-sample`}\n`);
}

async function cmdExport() {
  const rows = await get('/api/trades.csv', 'text/csv').catch(() => null);
  let csv = rows;
  if (!csv) {
    const db = openDb(flags.db ?? DB_PATH);
    try {
      const closed = db.prepare("SELECT * FROM positions WHERE status = 'closed' ORDER BY closed_at DESC LIMIT ?").all(Number(flags.limit ?? 1000));
      csv = toCsv(closed.map((t) => ({
        id: t.id, symbol: t.symbol, side: t.side, strategy: t.strategy,
        opened: t.opened_at, closed: t.closed_at,
        qty: t.qty, entry: t.entry, exit: t.exit, pnl: t.pnl, reason: t.reason,
      })), ['id', 'symbol', 'side', 'strategy', 'opened', 'closed', 'qty', 'entry', 'exit', 'pnl', 'reason']);
    } finally {
      db.close();
    }
  }
  const out = flags.out ?? `tickdeck-trades-${new Date().toISOString().slice(0, 10)}.csv`;
  fs.writeFileSync(out, csv);
  console.log(`\n  Wrote ${out}\n`);
}

function cmdRemote() {
  const token = crypto.randomBytes(16).toString('hex');
  console.log(`
${bold('Reach this desk from another device')}

  1. Lock the desk with a token (generate one, keep it secret):
       node cli.js start --token ${token}

  2. Expose it over HTTPS from a second terminal — pick one:

     ${bold('Cloudflare Tunnel')} (free, no account for a quick tunnel)
       cloudflared tunnel --url http://127.0.0.1:${PORT}

     ${bold('ngrok')}
       ngrok http ${PORT}

     ${bold('Tailscale')} (private network, no public URL)
       tailscale up && tailscale serve --bg ${PORT}

     ${bold('Termux + ssh')} (phone to phone, LAN only)
       ssh -R 80:127.0.0.1:${PORT} serveo.net

  3. Open the HTTPS URL it prints on the other device, add ?token=YOUR_TOKEN
     the first time — the desk sets a cookie, then the plain URL works:
       https://your-tunnel.example/?token=${token}

  CLI and scripts on the desk host:
       node cli.js status --token ${token}

  ${dim('Only the token holder can trade. Keep the desk on --mode paper until the')}
  ${dim('strategy has a walk-forward result you trust.')}
`);
}

async function cmdCandles() {
  const symbol = (flags.symbol ?? 'EURUSD').toUpperCase();
  const tf = flags.tf ?? '1m';
  const limit = Number(flags.limit ?? 12);
  const db = openDb(flags.db ?? DB_PATH);
  try {
    const rows = getCandles(db, symbol, tf, limit);
    console.log(`\n${bold(symbol)} ${tf} — last ${rows.length} candles  ${dim(`(${db.prepare('SELECT COUNT(*) AS n FROM candles WHERE symbol = ? AND timeframe = ?').get(symbol, tf).n} stored)`)}`);
    console.log(dim('  time              open        high        low         close       volume'));
    for (const c of rows) {
      console.log(`  ${new Date(c.openTime).toISOString().slice(5, 16).replace('T', ' ')}  ${c.open.toFixed(5)}  ${c.high.toFixed(5)}  ${c.low.toFixed(5)}  ${c.close.toFixed(5)}  ${String(c.volume).padStart(6)}`);
    }
    console.log('');
  } finally {
    db.close();
  }
}

async function cmdStart() {
  const { createApp } = await import('./src/app.js');
  const token = flags.token ?? process.env.TICKDECK_TOKEN ?? '';
  const headless = flags.headless !== undefined;
  const app = await createApp({ dbPath: flags.db ?? DB_PATH, token, headless });
  const port = Number(flags.port ?? PORT);
  const host = flags.host ?? HOST;
  app.server.listen(port, host, () => {
    console.log(`\n  ${bold('TickDeck')} desk running`);
    console.log(`  dashboard  ${headless ? '(headless — API only)' : `http://127.0.0.1:${port}`}`);
    console.log(`  database   ${flags.db ?? DB_PATH}`);
    if (token) {
      console.log(`  auth       token required — open http://127.0.0.1:${port}/?token=… on the other device`);
      console.log(`             CLI calls: node cli.js status --token …`);
    } else {
      console.log(dim('  auth       open — pass --token (or set TICKDECK_TOKEN) before a tunnel'));
    }
    console.log('');
  });
  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function cmdSymbols() {
  const db = openDb(DB_PATH);
  const rows = listSymbols(db);
  db.close();
  console.log('');
  for (const s of rows) {
    console.log(`  ${s.symbol.padEnd(9)} ${s.market.padEnd(7)} ${s.base}/${s.quote}`);
  }
  console.log('');
}

function cmdStrategies() {
  console.log('');
  for (const s of strategyMeta()) {
    console.log(`  ${bold(s.id.padEnd(14))} ${s.name}`);
    console.log(`  ${''.padEnd(14)} ${dim(s.summary)}`);
  }
  console.log('');
}

function help() {
  console.log(`
${bold('TickDeck')} — a trading desk for Termux

  node cli.js start [--port 8080] [--host 0.0.0.0] [--token …] [--headless]
                                                     run the desk (--token locks it)
  node cli.js remote                                   tunnel + token setup for a phone
  node cli.js status                                   account, run and positions
  node cli.js bot start [--symbol EURUSD] [--tf 1m] [--strategy ema_cross]
                        [--mode paper|live|testnet] [--venue exness|bybit|oanda|binance]
                        [--speed 10] [--risk 1] [--leverage 2]
                        [--positions 1-4] [--daily-loss 3] [--session 08-17[,1-5]]
                        [--break-even off] [--trailing off] [--override]
  node cli.js bot pause|resume|stop
  node cli.js resume                                   resume the last run
  node cli.js platforms                                venues, keys and data reachability
  node cli.js gate [--threshold 70] [--max 3] [--on|--off] [--run]
                                                     the 70% auto-execute gate and its log
  node cli.js target [--set 75] [--off] [--on] [--stop-at off]
                                                     daily aim vs what the win rate allows
  node cli.js recommend [--risk 1] [--universe all|stock|forex|crypto] [--submit] [--watch 10]
                                                     live ideas across markets + your trade history
  node cli.js patterns [--limit 2000]                  conclusions from the stored trades
  node cli.js search "btc long win" [--limit 20]       ranked search of your stored trades
  node cli.js balance                                  balance, equity, margins
  node cli.js news [--refresh] [--limit 7]             daily desk briefing
  node cli.js backtest [--symbol EURUSD] [--tf 5m] [--strategy breakout] [--bars 2000]
  node cli.js compare [--symbol EURUSD] [--tf 5m] [--bars 2000]   every EA vs buy & hold
  node cli.js walkforward [--strategy ema_cross] [--folds 3]      out-of-sample test
  node cli.js export [--limit 1000] [--out file.csv]              trade log as CSV
  node cli.js candles [--symbol EURUSD] [--tf 1m] [--limit 12]
  node cli.js symbols
  node cli.js strategies
  node cli.js --help                                   this text

${dim('Server commands use --url http://127.0.0.1:8080 when the desk runs elsewhere.')}
${dim('A desk started with --token needs --token (or TICKDECK_TOKEN) on every CLI call.')}
${dim('Risk: --positions caps concurrent trades, --daily-loss % halts trading for the UTC day,')}
${dim('--session 08-17,1-5 enters only in those UTC hours and days, --override clears a halt.')}
${dim('recommend --submit fills every LONG/SHORT idea on the running desk in one batch.')}

  node cli.js bot start --symbol BTCUSDT --tf 5m --daily-loss 2 --positions 2 --session 08-17
`);
}

try {
  switch (command) {
    case 'start': await cmdStart(); break;
    case 'remote': cmdRemote(); break;
    case 'status': await cmdStatus(); break;
    case 'bot': await cmdBot(); break;
    case 'resume': await cmdResume(); break;
    case 'recommend': await cmdRecommend(); break;
    case 'platforms': await cmdPlatforms(); break;
    case 'gate': await cmdGate(); break;
    case 'target': await cmdTarget(); break;
    case 'patterns': await cmdPatterns(); break;
    case 'search': await cmdSearch(); break;
    case 'balance': await cmdBalance(); break;
    case 'news': await cmdNews(); break;
    case 'backtest': await cmdBacktest(); break;
    case 'compare': await cmdCompare(); break;
    case 'walkforward': await cmdWalkForward(); break;
    case 'export': await cmdExport(); break;
    case 'candles': await cmdCandles(); break;
    case 'symbols': cmdSymbols(); break;
    case 'strategies': cmdStrategies(); break;
    case 'help': case '--help': case '-h': help(); break;
    default:
      console.error(`Unknown command "${command}"`);
      help();
      process.exitCode = 1;
  }
} catch (err) {
  console.error(red(`\n  ${err.message}\n`));
  process.exitCode = 1;
}
