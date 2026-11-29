import { TIMEFRAMES } from '../config.js';
import { atr } from '../indicators.js';
import { getStrategy } from '../strategies.js';
import {
  exitFillPrice, feeUsd, fillPrice, grossPnlUsd, roundPrice, sizePosition, stopAndTarget, unrealizedPnl,
} from './broker.js';

const money = (n) => Math.round(n * 100) / 100;

/**
 * Replay a strategy over stored candles. Fills, fees and sizing come from the
 * same broker functions the live bot uses, so paper and backtest agree.
 */
export function runBacktest({
  symbol,
  timeframe,
  candles,
  strategy: strategyId,
  params = {},
  balance = 10_000,
  riskPct = 1,
  window = 320,
}) {
  const strategy = getStrategy(strategyId);
  const warmup = Math.min(80, Math.max(30, candles.length - 10));
  if (candles.length <= warmup) throw new Error('Not enough candles to backtest');
  let cash = balance;
  let position = null;
  const trades = [];
  const curve = [];
  let peak = balance;
  let maxDrawdown = 0;

  const closeAt = (pos, rawExit, ts, reason) => {
    const exit = exitFillPrice(pos.symbol, pos.side, rawExit, () => 0);
    const gross = grossPnlUsd({ symbol: pos.symbol, side: pos.side, qty: pos.qty, entry: pos.entry, exit });
    const fees = pos.feeOpen + feeUsd({ symbol: pos.symbol, qty: pos.qty, price: exit });
    const pnl = money(gross - fees);
    cash = money(cash + pnl);
    trades.push({ ...pos, exit, exitTs: ts, pnl, fee: money(fees), reason });
    position = null;
  };

  for (let i = warmup; i < candles.length; i += 1) {
    const bar = candles[i];
    if (position) {
      const stopHit = position.side === 'long' ? bar.low <= position.sl : bar.high >= position.sl;
      const targetHit = position.side === 'long' ? bar.high >= position.tp : bar.low <= position.tp;
      if (stopHit) closeAt(position, position.sl, bar.openTime, 'stop loss');
      else if (targetHit) closeAt(position, position.tp, bar.openTime, 'take profit');
    }
    const view = candles.slice(Math.max(0, i - window + 1), i + 1);
    let decision = { action: null };
    try {
      decision = strategy.evaluate({ candles: view, position, params });
    } catch {
      decision = { action: null };
    }
    if (decision.action === 'close' && position) {
      closeAt(position, bar.close, bar.openTime, decision.reason ?? 'strategy exit');
    } else if ((decision.action === 'long' || decision.action === 'short') && !position) {
      const atrValue = atr(view, 14).at(-1) ?? bar.close * 0.002;
      const { sl, tp } = stopAndTarget(symbol, decision.action, bar.close, atrValue, decision.slAtr ?? 1.5, decision.tpAtr ?? 3);
      const entry = fillPrice(symbol, decision.action, bar.close, () => 0);
      const qty = sizePosition({ symbol, balance: cash, riskPct, entry, stop: sl });
      if (qty) {
        position = {
          symbol,
          side: decision.action,
          qty,
          entry: roundPrice(symbol, entry),
          sl,
          tp,
          feeOpen: feeUsd({ symbol, qty, price: entry }),
          entryTs: bar.openTime,
          reason: decision.reason ?? null,
        };
      }
    }
    const mark = position ? unrealizedPnl({ ...position, entry_price: position.entry }, bar.close) : 0;
    const equity = money(cash + mark);
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, (peak - equity) / peak);
    curve.push({ ts: bar.openTime, equity });
  }
  if (position) closeAt(position, candles.at(-1).close, candles.at(-1).openTime, 'end of data');

  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
  const returns = [];
  for (let i = 1; i < curve.length; i += 1) {
    if (curve[i - 1].equity > 0) returns.push(curve[i].equity / curve[i - 1].equity - 1);
  }
  const mean = returns.reduce((a, b) => a + b, 0) / (returns.length || 1);
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, returns.length - 1);
  const barsPerYear = (365 * 24 * 60 * 60 * 1000) / TIMEFRAMES[timeframe];
  const sharpe = variance > 0 ? (mean / Math.sqrt(variance)) * Math.sqrt(barsPerYear) : 0;
  const net = money(cash - balance);

  return {
    symbol,
    timeframe,
    strategy: strategyId,
    bars: candles.length - warmup,
    startBalance: balance,
    endBalance: cash,
    metrics: {
      trades: trades.length,
      wins: wins.length,
      losses: losses.length,
      winRate: trades.length ? money((wins.length / trades.length) * 100) : 0,
      net,
      netPct: money((net / balance) * 100),
      profitFactor: grossLoss > 0 ? money(grossWin / grossLoss) : grossWin > 0 ? 99 : 0,
      avgTrade: trades.length ? money(net / trades.length) : 0,
      maxDrawdownPct: money(maxDrawdown * 100),
      sharpe: money(sharpe),
      best: trades.length ? money(Math.max(...trades.map((t) => t.pnl))) : 0,
      worst: trades.length ? money(Math.min(...trades.map((t) => t.pnl))) : 0,
    },
    trades: trades.map((t) => ({
      side: t.side,
      qty: t.qty,
      entry: t.entry,
      exit: t.exit,
      sl: t.sl,
      tp: t.tp,
      pnl: t.pnl,
      reason: t.reason,
      entryTs: t.entryTs,
      exitTs: t.exitTs,
    })),
    curve,
  };
}

export function backtestDefaults() {
  return { bars: 2000, riskPct: 1, balance: 10_000 };
}
