import { TIMEFRAMES } from '../config.js';
import { STRATEGIES, getStrategy } from '../strategies.js';
import { feeUsd } from './broker.js';
import { runBacktest } from './backtest.js';

const money = (n) => Math.round(n * 100) / 100;

/**
 * Buy and hold over the same candles: the benchmark every EA has to beat.
 * Uses the same warmup and fee model as runBacktest so the comparison is fair.
 */
export function buyAndHold({ symbol, timeframe, candles, balance = 10_000 }) {
  if (candles.length < 30) throw new Error('Not enough candles for buy and hold');
  const entryIdx = Math.min(80, Math.max(1, candles.length - 10));
  const entry = candles[entryIdx].close;
  const exit = candles.at(-1).close;
  const feeEach = feeUsd({ symbol, qty: 1, price: (entry + exit) / 2 });
  const units = balance / (entry + feeEach);
  const fees = feeEach * units;
  const equityAt = (price) => money(units * price - fees);
  const startEquity = equityAt(entry);
  const curve = [];
  let peak = startEquity;
  let maxDrawdown = 0;
  for (let i = entryIdx; i < candles.length; i += 1) {
    const equity = equityAt(candles[i].close);
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, (peak - equity) / peak);
    curve.push({ ts: candles[i].openTime, equity });
  }
  const endBalance = curve.at(-1).equity;
  const returns = [];
  for (let i = 1; i < curve.length; i += 1) {
    if (curve[i - 1].equity > 0) returns.push(curve[i].equity / curve[i - 1].equity - 1);
  }
  const mean = returns.reduce((a, b) => a + b, 0) / (returns.length || 1);
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, returns.length - 1);
  const barsPerYear = (365 * 24 * 60 * 60 * 1000) / TIMEFRAMES[timeframe];
  const net = money(endBalance - balance);
  return {
    strategy: 'buy_hold',
    name: 'Buy & hold',
    bars: candles.length - entryIdx,
    startBalance: balance,
    endBalance,
    metrics: {
      trades: 1,
      winRate: net > 0 ? 100 : 0,
      net,
      netPct: money((net / balance) * 100),
      profitFactor: net > 0 ? 99 : 0,
      avgTrade: net,
      maxDrawdownPct: money(maxDrawdown * 100),
      sharpe: money(variance > 0 ? (mean / Math.sqrt(variance)) * Math.sqrt(barsPerYear) : 0),
    },
    curve,
  };
}

/**
 * Run every EA over the same candles and put buy-and-hold next to them,
 * so one screen answers "which strategy, and does it beat doing nothing".
 */
export function compareStrategies({ symbol, timeframe, candles, balance = 10_000, riskPct = 1, strategies }) {
  const ids = strategies ?? Object.keys(STRATEGIES);
  const rows = ids.map((id) => {
    const strategy = getStrategy(id);
    const result = runBacktest({ symbol, timeframe, candles, strategy: id, balance, riskPct });
    return { strategy: id, name: strategy.name, ...result };
  });
  return {
    symbol,
    timeframe,
    bars: candles.length,
    startBalance: balance,
    riskPct,
    rows,
    buyHold: buyAndHold({ symbol, timeframe, candles, balance }),
  };
}

/**
 * Candidate parameter sets for walk-forward: the defaults plus every schema
 * field pushed to its low and high bound (one-at-a-time, so the grid stays small).
 */
export function paramCandidates(strategy, overrides = {}) {
  const base = { ...strategy.defaults, ...overrides };
  const out = [base];
  for (const field of strategy.schema ?? []) {
    for (const bound of [field.min, field.max]) {
      const value = field.step >= 1 ? Math.round(bound) : bound;
      const variant = { ...base, [field.key]: value };
      const key = JSON.stringify(variant);
      if (!out.some((c) => JSON.stringify(c) === key)) out.push(variant);
    }
  }
  return out;
}

const summarise = (result) => ({
  net: result.metrics.net,
  netPct: result.metrics.netPct,
  trades: result.metrics.trades,
  winRate: result.metrics.winRate,
  profitFactor: result.metrics.profitFactor,
  maxDrawdownPct: result.metrics.maxDrawdownPct,
  sharpe: result.metrics.sharpe,
});

/**
 * Rolling walk-forward: split the candles into a training window and a test
 * region, re-pick the best parameters on the training window for each fold,
 * then trade the unseen fold with them. Out-of-sample folds compound: each
 * starts with the previous fold's closing balance.
 */
export function runWalkForward({
  symbol,
  timeframe,
  candles,
  strategy: strategyId,
  params = {},
  balance = 10_000,
  riskPct = 1,
  folds = 3,
  lead = 90,
}) {
  const strategy = getStrategy(strategyId);
  folds = Math.max(2, Math.min(6, Math.round(folds) || 3));
  const trainShare = 0.6;
  const trainBars = Math.max(200, Math.round(candles.length * trainShare));
  const testRegion = candles.length - trainBars;
  if (testRegion < folds * 60) throw new Error('Not enough candles for walk-forward: need room to trade out-of-sample');
  const segLen = Math.floor(testRegion / folds);
  const candidates = paramCandidates(strategy, params);

  const foldReports = [];
  const oosTrades = [];
  let carry = balance;
  let peak = balance;
  let maxDrawdown = 0;
  let isTotal = 0;

  for (let k = 0; k < folds; k += 1) {
    const trainStart = k * segLen;
    const trainEnd = trainStart + trainBars;
    const testEnd = k === folds - 1 ? candles.length : trainEnd + segLen;

    let best = null;
    for (const candidate of candidates) {
      let result;
      try {
        result = runBacktest({ symbol, timeframe, candles: candles.slice(trainStart, trainEnd), strategy: strategyId, params: candidate, balance: carry, riskPct });
      } catch {
        continue;
      }
      if (!best || result.metrics.net > best.result.metrics.net) best = { params: candidate, result };
    }
    if (!best) throw new Error('Walk-forward could not evaluate any parameter set');

    const oos = runBacktest({
      symbol,
      timeframe,
      candles: candles.slice(trainEnd - lead, testEnd),
      strategy: strategyId,
      params: best.params,
      balance: carry,
      riskPct,
    });
    isTotal += best.result.metrics.net;
    carry = oos.endBalance;
    peak = Math.max(peak, carry);
    maxDrawdown = Math.max(maxDrawdown, (peak - carry) / peak);
    oosTrades.push(...oos.trades);
    foldReports.push({
      index: k + 1,
      trainBars,
      testBars: testEnd - trainEnd,
      params: best.params,
      inSample: summarise(best.result),
      outOfSample: summarise(oos),
    });
  }

  const wins = oosTrades.filter((t) => t.pnl > 0);
  const losses = oosTrades.filter((t) => t.pnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
  const net = money(carry - balance);
  return {
    symbol,
    timeframe,
    strategy: strategyId,
    folds: foldReports.length,
    foldRows: foldReports,
    trainBars,
    startBalance: balance,
    endBalance: money(carry),
    inSample: { totalNet: money(isTotal), avgNet: money(isTotal / foldReports.length) },
    outOfSample: {
      trades: oosTrades.length,
      wins: wins.length,
      winRate: oosTrades.length ? money((wins.length / oosTrades.length) * 100) : 0,
      net,
      netPct: money((net / balance) * 100),
      profitFactor: grossLoss > 0 ? money(grossWin / grossLoss) : grossWin > 0 ? 99 : 0,
      maxDrawdownPct: money(maxDrawdown * 100),
      profitableFolds: foldReports.filter((f) => f.outOfSample.net > 0).length,
    },
    efficiency: isTotal !== 0 ? money((net / isTotal) * 100) : null,
  };
}

/** RFC 4180 CSV. Rows are objects; the header comes from the first row's keys, or `columns` when there are no rows. */
export function toCsv(rows, columns = Object.keys(rows[0] ?? {})) {
  if (!columns.length) return '';
  const escape = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = columns;
  const lines = [header.join(',')];
  for (const row of rows) lines.push(header.map((key) => escape(row[key])).join(','));
  return `${lines.join('\r\n')}\r\n`;
}
