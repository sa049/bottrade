import { openPositions, patternIndexSize, readPatternDocs, refreshPatternIndex } from '../db.js';

/** Closed trades a group needs before its numbers count as a pattern, not noise. */
export const MIN_SAMPLE = 5;

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const one = (n) => Math.round((Number(n) || 0) * 10) / 10;
const signed = (n) => `${n >= 0 ? '+' : ''}${money(n).toFixed(2)}`;
const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

export const SESSIONS = [
  { key: 'asia', label: 'Asia session (00-08 UTC)', from: 0, to: 8 },
  { key: 'london', label: 'London session (08-13 UTC)', from: 8, to: 13 },
  { key: 'newyork', label: 'New York session (13-21 UTC)', from: 13, to: 21 },
  { key: 'late', label: 'Late session (21-24 UTC)', from: 21, to: 24 },
];

const EXIT_LABELS = {
  'stop loss': 'Stop loss',
  'take profit': 'Take profit',
  'trailing stop': 'Trailing stop',
  'break-even stop': 'Break-even stop',
  'strategy exit': 'Strategy exit',
  'bot stopped': 'Bot stopped',
  'closed for a new run': 'Closed for a new run',
  'daily loss limit': 'Daily loss limit',
};

export function sessionOf(ts) {
  const hour = new Date(Number(ts) || 0).getUTCHours();
  return SESSIONS.find((s) => hour >= s.from && hour < s.to) ?? SESSIONS[0];
}

/** Win rate, expectancy and profit factor for one bucket of closed trades. */
export function summarise(rows) {
  const trades = rows.length;
  const wins = rows.filter((r) => (r.pnl ?? 0) > 0);
  const losses = rows.filter((r) => (r.pnl ?? 0) <= 0);
  const grossWin = wins.reduce((a, r) => a + r.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((a, r) => a + r.pnl, 0));
  const net = grossWin - grossLoss;
  const holds = rows.filter((r) => r.closed_at && r.opened_at).map((r) => r.closed_at - r.opened_at);
  return {
    trades,
    wins: wins.length,
    losses: losses.length,
    winRate: trades ? one((wins.length / trades) * 100) : 0,
    grossWin: money(grossWin),
    grossLoss: money(grossLoss),
    net: money(net),
    avgPnl: money(trades ? net / trades : 0),
    avgWin: wins.length ? money(grossWin / wins.length) : 0,
    avgLoss: losses.length ? money(grossLoss / losses.length) : 0,
    profitFactor: grossLoss > 0 ? Math.round((grossWin / grossLoss) * 100) / 100 : grossWin > 0 ? 99 : 0,
    avgHoldMinutes: one(mean(holds) / 60_000),
  };
}

function bucket(rows, keyOf, labelOf) {
  const map = new Map();
  for (const row of rows) {
    const key = String(keyOf(row));
    if (!map.has(key)) map.set(key, { key, label: labelOf(row), rows: [] });
    map.get(key).rows.push(row);
  }
  return [...map.values()]
    .map(({ key, label, rows: group }) => ({
      key, label, symbols: new Set(group.map((row) => row.symbol)).size, ...summarise(group),
    }))
    .sort((a, b) => b.trades - a.trades);
}

function conclusion(group, scope) {
  const verdict = group.avgPnl > 0 && group.net > 0 ? 'edge' : 'leak';
  const text = verdict === 'edge'
    ? `${group.label}: ${group.wins} of ${group.trades} wins (${group.winRate}%), ${signed(group.avgPnl)} USD per trade. The stored trades support this side.`
    : `${group.label}: ${group.wins} of ${group.trades} wins (${group.winRate}%), ${signed(group.avgPnl)} USD per trade. This one loses money — size it down or skip it.`;
  return {
    id: `${scope}:${group.key}`,
    scope,
    key: group.key,
    label: group.label,
    verdict,
    text,
    n: group.trades,
    trades: group.trades,
    wins: group.wins,
    winRate: group.winRate,
    net: group.net,
    avgPnl: group.avgPnl,
    profitFactor: group.profitFactor,
  };
}

function adviceFor({ overall, edges, leaks, recent }) {
  if (!overall.trades) {
    return `No closed trades are stored yet — the desk needs at least ${MIN_SAMPLE} before a pattern means anything.`;
  }
  if (!edges.length) {
    if (leaks.length) {
      const worst = leaks[0];
      return `Nothing in the stored trades is profitable yet, and ${worst.label} loses ${signed(worst.avgPnl)} USD per trade over ${worst.n} trades. Trade smaller or stand aside.`;
    }
    return `Only ${overall.trades} closed trade${overall.trades === 1 ? '' : 's'} — under the ${MIN_SAMPLE}-trade bar, so there is no pattern to act on yet. Keep size small.`;
  }
  const best = edges[0];
  let out = `Lean on ${best.label}: ${best.winRate}% wins, ${signed(best.avgPnl)} USD per trade over ${best.n} trades.`;
  if (leaks.length) out += ` Avoid ${leaks[0].label} (${signed(leaks[0].avgPnl)} USD per trade over ${leaks[0].n} trades).`;
  if (recent && recent.trades >= MIN_SAMPLE && recent.winRate < 40) {
    out += ` Recent form is weak: the last ${recent.trades} trades won only ${recent.winRate}%.`;
  }
  return out;
}

/**
 * Conclusions from the trades this desk has actually stored. Every group is
 * scored on wins, net and expectancy; only groups with MIN_SAMPLE closed
 * trades are allowed to become an edge or a leak, so a lucky pair of trades
 * never turns into advice.
 */
export function patternReport(database, { limit = 2000, now = Date.now() } = {}) {
  // Keep the local index current, then read it: the scan adds only missing
  // documents, so calling this on every request stays cheap.
  const indexed = refreshPatternIndex(database);
  const rows = readPatternDocs(database, limit).map((row) => ({
    ...row,
    strategy: row.strategy || 'unrecorded',
  }));
  const overall = { ...summarise(rows), openNow: openPositions(database).length };
  const groups = {
    symbol: bucket(rows, (r) => r.symbol, (r) => r.symbol),
    side: bucket(rows, (r) => r.side, (r) => (r.side === 'long' ? 'LONG' : 'SHORT')),
    symbolSide: bucket(rows, (r) => `${r.symbol}|${r.side}`.toUpperCase(), (r) => `${r.symbol} ${r.side === 'long' ? 'LONG' : 'SHORT'}`),
    strategy: bucket(rows, (r) => r.strategy ?? 'unrecorded', (r) => r.strategy ?? 'Unrecorded'),
    exit: bucket(rows, (r) => r.close_reason ?? 'unrecorded', (r) => EXIT_LABELS[r.close_reason] ?? r.close_reason ?? 'Unrecorded'),
    session: bucket(rows, (r) => sessionOf(r.opened_at).key, (r) => sessionOf(r.opened_at).label),
  };

  const enough = (list) => list.filter((group) => group.trades >= MIN_SAMPLE);
  // A strategy comparison only says something once two of them have a record.
  const strategies = enough(groups.strategy).length > 1 ? enough(groups.strategy) : [];
  // A session only counts once it holds trades from more than one symbol,
  // otherwise it is just the symbol conclusion said twice.
  const sessions = enough(groups.session).filter((group) => group.symbols > 1);
  const judged = [
    ...enough(groups.symbolSide).map((group) => ['symbol', group]),
    ...strategies.map((group) => ['strategy', group]),
    ...sessions.map((group) => ['session', group]),
  ].map(([scope, group]) => conclusion(group, scope));
  const edges = judged.filter((c) => c.verdict === 'edge').sort((a, b) => b.net - a.net).slice(0, 3);
  const leaks = judged.filter((c) => c.verdict === 'leak').sort((a, b) => a.net - b.net).slice(0, 3);

  const thin = groups.symbolSide
    .filter((g) => g.trades > 0 && g.trades < MIN_SAMPLE)
    .slice(0, 2)
    .map((g) => ({
      id: `thin:${g.key}`,
      scope: 'thin',
      key: g.key,
      label: g.label,
      verdict: 'thin',
      text: `${g.label}: only ${g.trades} closed trade${g.trades === 1 ? '' : 's'} (${signed(g.net)} USD) — too few to judge yet.`,
      n: g.trades,
      trades: g.trades,
      wins: g.wins,
      winRate: g.winRate,
      net: g.net,
      avgPnl: g.avgPnl,
      profitFactor: g.profitFactor,
    }));

  const recent = summarise(rows.slice(0, 20));
  const conclusions = [...edges, ...leaks, ...(edges.length + leaks.length ? [] : thin)];

  return {
    asOf: now,
    window: { limit, stored: rows.length, docs: patternIndexSize(database), added: indexed },
    minSample: MIN_SAMPLE,
    overall,
    recent,
    groups,
    edges,
    leaks,
    conclusions,
    advice: adviceFor({ overall, edges, leaks, recent }),
  };
}

/**
 * Per symbol+side confidence tilt from the same report, applied after the
 * technical score so live signals keep their ranking basis. Empty until a
 * pair has MIN_SAMPLE closed trades.
 */
export function historyBias(report) {
  const table = {};
  for (const group of report.groups.symbolSide) {
    if (group.trades < MIN_SAMPLE) continue;
    const tilt = Math.round((group.winRate - 50) / 8) + (group.avgPnl > 0 ? 2 : -2);
    table[group.key] = {
      n: group.trades,
      wins: group.wins,
      winRate: group.winRate,
      avgPnl: group.avgPnl,
      adj: Math.max(-8, Math.min(8, tilt)),
    };
  }
  return table;
}
