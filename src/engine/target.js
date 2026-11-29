import { TARGET_DEFAULTS } from '../config.js';
import * as db from '../db.js';

/**
 * Daily profit target. The desk was asked for 70–80% a day "based on win
 * rate", so this module does the arithmetic that claim implies instead of
 * repeating it: today's actual win rate and R multiple, the per-trade return
 * those produce, the win rate that would be needed to compound to the target
 * by the end of the day, and a plain verdict. Nothing here promises a return.
 */
function finiteNumber(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function flag(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'string') return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
  return Boolean(raw);
}

export function normalizeTarget(input = {}) {
  return {
    enabled: flag(input.enabled, TARGET_DEFAULTS.enabled),
    dailyPct: Math.max(1, Math.min(finiteNumber(input.dailyPct, TARGET_DEFAULTS.dailyPct), 100)),
    stopAtTarget: flag(input.stopAtTarget, TARGET_DEFAULTS.stopAtTarget),
  };
}

export function utcDayKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

export function utcDayStart(now = Date.now()) {
  return Date.parse(`${utcDayKey(now)}T00:00:00.000Z`);
}

/** How many whole hours are left in the UTC day, at least 0. */
export function hoursLeft(now = Date.now()) {
  const end = utcDayStart(now) + 86_400_000;
  return Math.max(0, (end - now) / 3_600_000);
}

/** Remember the balance the day opened with, so progress survives a restart. */
export function ensureDayStart(database, { now = Date.now(), balance }) {
  const day = utcDayKey(now);
  if (db.getSetting(database, 'target_day', '') !== day) {
    db.setSetting(database, 'target_day', day);
    db.setSetting(database, 'target_start_balance', String(balance));
    return Number(balance);
  }
  const stored = Number(db.getSetting(database, 'target_start_balance', balance));
  return Number.isFinite(stored) ? stored : Number(balance);
}

export function dayStats(database, now = Date.now()) {
  const since = utcDayStart(now);
  const rows = db.closedSince(database, since);
  const wins = rows.filter((r) => Number(r.pnl) > 0);
  const losses = rows.filter((r) => Number(r.pnl) <= 0);
  const gross = (list) => list.reduce((sum, r) => sum + Number(r.pnl), 0);
  const avgWin = wins.length ? gross(wins) / wins.length : 0;
  const avgLoss = losses.length ? Math.abs(gross(losses) / losses.length) : 0;
  return {
    since,
    trades: rows.length,
    wins: wins.length,
    losses: losses.length,
    net: gross(rows),
    avgWin,
    avgLoss,
    winRate: rows.length ? wins.length / rows.length : null,
    rr: avgLoss > 0 && avgWin > 0 ? avgWin / avgLoss : null,
  };
}

/**
 * Pure projection math. `winRate` and `rr` come from the day's realised
 * trades; when they are missing the "needs" figures are returned as null.
 */
export function projectTarget({ winRate, rr, riskPct = 1, dailyPct = TARGET_DEFAULTS.dailyPct, tradesLeft = 20 }) {
  const target = dailyPct / 100;
  const factor = 1 + target;
  const risk = Math.max(Number(riskPct) || 1, 0.1) / 100;
  const reward = Number.isFinite(rr) && rr > 0 ? rr : null;
  const p = Number.isFinite(winRate) ? winRate : null;
  const trades = Math.max(Math.round(Number(tradesLeft) || 1), 1);

  const perTrade = p != null ? risk * (p * (reward ?? 2) - (1 - p)) : null;
  const tradesNeeded = perTrade != null && perTrade > 0
    ? Math.ceil(Math.log(factor) / Math.log(1 + perTrade))
    : null;
  const neededPerTrade = Math.pow(factor, 1 / trades) - 1;
  const neededWinRate = reward != null ? (neededPerTrade / risk + 1) / (reward + 1) : null;
  const neededWinRate80 = reward != null ? ((Math.pow(1.8, 1 / trades) - 1) / risk + 1) / (reward + 1) : null;

  let verdict = 'no-data';
  let verdictText = 'Close a few trades and this panel can compare the target with what the desk actually does.';
  if (p != null) {
    if (perTrade <= 0) {
      verdict = 'negative-edge';
      verdictText = `Today's trades average ${(perTrade * 100).toFixed(2)}% of equity per trade — a losing pace, so no win rate reaches ${dailyPct}% by compounding.`;
    } else if (neededWinRate == null) {
      verdict = 'short-of-target';
      verdictText = 'No losing trades yet, so there is no R multiple to measure; the target figure is not yet meaningful.';
    } else if (neededWinRate >= 1) {
      verdict = 'out-of-reach';
      verdictText = `Reaching ${dailyPct}% in ${trades} more trades needs a ${(neededWinRate * 100).toFixed(0)}% win rate at ${reward.toFixed(1)}:1 — above 100%, so it cannot happen at this pace.`;
    } else if (neededWinRate > 0.9) {
      verdict = 'near-impossible';
      verdictText = `Reaching ${dailyPct}% today needs a ${(neededWinRate * 100).toFixed(0)}% win rate for the rest of the day at ${reward.toFixed(1)}:1. Treat that as out of reach rather than a plan.`;
    } else if (neededWinRate <= p) {
      verdict = 'on-track';
      verdictText = `Today's ${(p * 100).toFixed(0)}% win rate at ${reward.toFixed(1)}:1 already supports the ${dailyPct}% target at ${trades} trades left — it still depends on the edge holding.`;
    } else {
      verdict = 'short-of-target';
      verdictText = `${dailyPct}% today needs ${(neededWinRate * 100).toFixed(0)}% wins at ${reward.toFixed(1)}:1 for the rest of the day; you are running ${(p * 100).toFixed(0)}%.`;
    }
  }

  return {
    dailyPct,
    riskPct: risk * 100,
    perTradePct: perTrade == null ? null : perTrade * 100,
    tradesNeeded,
    tradesLeft: trades,
    neededWinRate: neededWinRate == null ? null : Math.max(neededWinRate, 0),
    neededWinRate80: neededWinRate80 == null ? null : Math.max(neededWinRate80, 0),
    verdict,
    verdictText,
  };
}

/**
 * Full target panel: progress from the day's opening balance, today's stats
 * and the projection at the current trade pace.
 */
export function targetState(database, {
  now = Date.now(),
  equity,
  balance = equity,
  config = {},
  riskPct = 1,
} = {}) {
  const settings = normalizeTarget(config);
  const start = ensureDayStart(database, { now, balance });
  const current = Number(equity ?? start);
  const gained = current - start;
  const needed = start * (settings.dailyPct / 100);
  const stats = dayStats(database, now);
  const left = hoursLeft(now);
  const elapsed = Math.max(24 - left, 0.25);
  const projectedTradesLeft = stats.trades > 0
    ? Math.max(Math.round((stats.trades / elapsed) * left), 1)
    : 20;
  const projection = projectTarget({
    winRate: stats.winRate,
    rr: stats.rr,
    riskPct,
    dailyPct: settings.dailyPct,
    tradesLeft: projectedTradesLeft,
  });
  return {
    ...settings,
    day: utcDayKey(now),
    startBalance: start,
    equity: current,
    gained,
    needed,
    pctOfTarget: needed > 0 ? (gained / needed) * 100 : 0,
    reached: gained >= needed,
    progressPct: settings.dailyPct > 0 ? (gained / start) * 100 : 0,
    hoursLeft: left,
    stats,
    projection,
    honestNote: '70–80% a day is not a win-rate property: at 1% risk and 3:1 it would need dozens of perfect compounding trades. The desk tracks the target and shows the required win rate instead of promising the number.',
  };
}
