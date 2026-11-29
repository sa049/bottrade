import { NEWS_TIMEFRAME } from './config.js';
import * as db from './db.js';
import { recommendFutures } from './engine/recommend.js';

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const usd = (n) => `$${Math.abs(Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (n) => `${n >= 0 ? '+' : ''}${(Number(n) || 0).toFixed(2)}%`;

export function utcDay(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function dayStart(ms = Date.now()) {
  const date = new Date(ms);
  date.setUTCHours(0, 0, 0, 0);
  return date.getTime();
}

export function describeMarket({ symbol, candles, source = 'sim' }) {
  if (!Array.isArray(candles) || candles.length < 2) return null;
  const window = candles.slice(-24);
  const first = window[0].open;
  const last = window[window.length - 1].close;
  const high = Math.max(...window.map((c) => c.high));
  const low = Math.min(...window.map((c) => c.low));
  const volume = window.reduce((sum, c) => sum + (c.volume || 0), 0);
  return {
    symbol,
    last: money(last),
    changePct: money(((last - first) / first) * 100),
    high: money(high),
    low: money(low),
    rangePct: money(((high - low) / last) * 100),
    volume: Math.round(volume),
    source,
    tone: last > first ? 'up' : last < first ? 'down' : 'flat',
  };
}

export function buildBriefing({ day, markets = [], stats = {}, account = {}, idea = null, generatedAt = Date.now() }) {
  const traded = markets.filter(Boolean);
  const movers = [...traded].sort((a, b) => Math.abs(b.changePct) - Math.abs(a.changePct));
  const topMover = movers[0] ?? null;
  const wins = stats.wins ?? 0;
  const trades = stats.trades ?? 0;
  const net = money(stats.net ?? 0);
  const winRate = trades ? Math.round((wins / trades) * 100) : null;
  const balance = money(account.balance ?? 0);

  const marketSentence = traded.length
    ? `Crypto over the last 24h: ${traded
      .map((m) => `${m.symbol.replace('USDT', '')} ${pct(m.changePct)}`)
      .join(', ')}.`
    : 'No market data was stored for this day yet.';
  const deskSentence = trades
    ? `The desk closed ${trades} trade${trades === 1 ? '' : 's'} for ${net >= 0 ? '+' : '-'}${usd(net)} net (${winRate}% wins), balance ${usd(balance)}.`
    : `The desk closed no trades today; balance ${usd(balance)}.`;
  const ideaSentence = idea && idea.direction !== 'WAIT'
    ? `Top futures idea: ${idea.direction} ${idea.contract} at ${idea.leverage}×, entry ${idea.entry}, stop ${idea.stop}, target ${idea.target} (${idea.confidence}% confidence).`
    : 'No futures setup is actionable right now; the desk waits for a fresh signal.';

  const items = [
    ...traded.map((m) => ({
      kind: 'market',
      symbol: m.symbol,
      title: `${m.symbol} ${pct(m.changePct)} over 24h`,
      body: `Close ${m.last} · range ${m.rangePct}% (${m.low}–${m.high}) · volume ${m.volume.toLocaleString('en-US')} ${m.source === 'sim' ? '(simulated feed)' : '(Binance)'}`,
      tone: m.tone,
    })),
    {
      kind: 'desk',
      title: trades ? `Desk ${net >= 0 ? 'up' : 'down'} ${usd(net)} today` : 'Desk took no trades today',
      body: `${trades} closed · ${wins} wins${winRate == null ? '' : ` · ${winRate}% win rate`} · fees ${usd(stats.fees ?? 0)} · balance ${usd(balance)}`,
      tone: net > 0 ? 'up' : net < 0 ? 'down' : 'flat',
    },
    {
      kind: 'idea',
      title: idea && idea.direction !== 'WAIT'
        ? `Idea: ${idea.direction} ${idea.symbol} ${idea.leverage}×`
        : 'Idea: stand aside',
      body: idea && idea.direction !== 'WAIT'
        ? `Entry ${idea.entry} · stop ${idea.stop} · target ${idea.target} · margin $${idea.margin.toFixed(2)} · risk $${idea.riskUsd.toFixed(2)}. ${idea.reasons[0]}.`
        : 'Score is inside the neutral band on every futures market.',
      tone: idea?.direction === 'LONG' ? 'up' : idea?.direction === 'SHORT' ? 'down' : 'flat',
    },
    {
      kind: 'note',
      title: 'How this briefing is made',
      body: 'Built every UTC day from this desk\'s own stored candles and trades — no external news wire. Paper account unless Binance testnet keys are set.',
      tone: 'flat',
    },
  ];

  const title = topMover
    ? `${day}: ${topMover.symbol.replace('USDT', '')} ${pct(topMover.changePct)} leads, desk ${net >= 0 ? '+' : '-'}${usd(net)}`
    : `${day}: daily desk briefing`;

  return { day, title, summary: `${marketSentence} ${deskSentence} ${ideaSentence}`, items, generatedAt };
}

/**
 * Return today's briefing, generating and storing it once per UTC day.
 * Pass `refresh` to rebuild today's entry.
 */
export async function ensureDailyNews({
  database,
  feed,
  day = utcDay(),
  refresh = false,
  symbols = [],
  equity = 0,
  riskPct = 1,
  generatedAt = Date.now(),
}) {
  const existing = db.getNews(database, day);
  if (existing && !refresh) return { news: existing, cached: true };

  const markets = [];
  for (const symbol of symbols) {
    try {
      await feed.subscribe(symbol, NEWS_TIMEFRAME);
      const snapshot = feed.snapshot(symbol, NEWS_TIMEFRAME, 48);
      const line = describeMarket({ symbol, candles: snapshot.candles, source: snapshot.source });
      if (line) markets.push(line);
    } catch {
      /* one missing market should not block the briefing */
    }
  }

  let idea = null;
  try {
    const picks = await recommendFutures({ feed, symbols, equity, riskPct, now: generatedAt });
    idea = picks.top;
  } catch {
    idea = null;
  }

  const stats = db.statsSince(database, dayStart(generatedAt));
  const account = db.getAccount(database);
  const briefing = buildBriefing({ day, markets, stats, account, idea, generatedAt });
  const news = db.saveNews(database, briefing);
  return { news, cached: false };
}
