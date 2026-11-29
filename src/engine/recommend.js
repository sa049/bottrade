import { MAX_LEVERAGE, RECOMMEND_TIMEFRAME, getSymbol } from '../config.js';
import { atr, ema, highest, lowest, rsi } from '../indicators.js';
import { roundPrice, roundToStep, sizePosition, stopAndTarget } from './broker.js';
import { venueFor } from '../platforms/index.js';

const clamp = (value, lo, hi) => Math.max(lo, Math.min(value, hi));
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const last = (values) => values[values.length - 1];
/** Margin may not eat more than this share of equity, however tight the stop. */
export const MARGIN_BUDGET = 0.3;

/**
 * Futures idea per symbol, built only from the candles on this desk. The score
 * is -100..100: trend and momentum dominate, RSI and the Donchian position add
 * the mean-reversion and breakout tilt.
 */
export function scoreSeries(candles) {
  if (!Array.isArray(candles) || candles.length < 55) return null;
  const closes = candles.map((c) => c.close);
  const n = closes.length;
  const price = closes[n - 1];
  const atrValue = last(atr(candles, 14));
  const fast = last(ema(closes, 20));
  const slow = last(ema(closes, 50));
  const rsiValue = last(rsi(closes, 14));
  if (!(atrValue > 0) || price == null || rsiValue == null) return null;

  const high = highest(candles.map((c) => c.high), 20, n - 1);
  const low = lowest(candles.map((c) => c.low), 20, n - 1);
  const mid = (high + low) / 2;
  const half = Math.max((high - low) / 2, atrValue * 0.5);
  const donchian = (price - mid) / half;

  const trend = clamp(((fast - slow) / atrValue) * 40, -35, 35);
  const bias = clamp(((price - slow) / atrValue) * 6, -15, 15);
  const momentumBars = Math.min(10, n - 1);
  const momentum = clamp(((price - closes[n - 1 - momentumBars]) / atrValue) * 5, -25, 25);
  const rsiScore = clamp((50 - rsiValue) / 4, -12, 12);
  const breakout = clamp(donchian * 12, -18, 18);

  const score = Math.round(trend + bias + momentum + rsiScore + breakout);
  const atrPct = atrValue / price;
  const changePct = ((price - closes[n - 1 - momentumBars]) / closes[n - 1 - momentumBars]) * 100;
  const volatilityFactor = atrPct > 0.02 ? 0.8 : atrPct > 0.01 ? 0.92 : 1;
  const confidence = Math.round(clamp(Math.abs(score) * 1.15 + 8, 10, 92) * volatilityFactor);
  const direction = score >= 20 ? 'LONG' : score <= -20 ? 'SHORT' : 'WAIT';

  const reasons = [
    `EMA20 ${fast >= slow ? 'above' : 'below'} EMA50 — ${fast >= slow ? 'trend up' : 'trend down'}`,
    `10-bar momentum ${changePct >= 0 ? '+' : ''}${changePct.toFixed(2)}%`,
    `RSI ${rsiValue.toFixed(0)}${rsiValue >= 70 ? ' (overbought)' : rsiValue <= 30 ? ' (oversold)' : ''}`,
    `Price ${donchian >= 0 ? 'above' : 'below'} the 20-bar midpoint`,
    `ATR ${(atrPct * 100).toFixed(2)}% of price`,
  ];

  return {
    score,
    direction,
    confidence,
    reasons,
    metrics: {
      rsi: money(rsiValue),
      emaFast: fast,
      emaSlow: slow,
      atr: atrValue,
      atrPct: Math.round(atrPct * 10_000) / 100,
      changePct: money(changePct),
      high: money(high),
      low: money(low),
      donchian: money(donchian),
    },
  };
}

export function recommendFor({
  symbol,
  candles,
  timeframe = RECOMMEND_TIMEFRAME,
  equity = 10_000,
  riskPct = 1,
  maxLeverage = MAX_LEVERAGE,
  source = 'sim',
  asOf = Date.now(),
  history = null,
  venue = null,
}) {
  const meta = getSymbol(symbol);
  const analysis = scoreSeries(candles);
  if (!analysis) return null;

  const price = candles[candles.length - 1].close;
  const side = analysis.direction === 'LONG' ? 'long' : analysis.direction === 'SHORT' ? 'short' : null;
  const contract = meta.market === 'crypto'
    ? `${symbol} PERP`
    : meta.market === 'stock'
      ? `${symbol} shares`
      : `${meta.base}/${meta.quote}`;
  const base = {
    symbol,
    contract,
    market: meta.market,
    venue: venue ?? venueFor(symbol),
    timeframe,
    source,
    asOf,
    price: roundPrice(symbol, price),
    ...analysis,
  };

  if (!side) {
    return { ...base, history: null, entry: null, stop: null, target: null, leverage: null, qty: 0, margin: 0, tradeable: false };
  }

  // Stored trades tilt the confidence only after the technical score exists,
  // never the score itself, so the reason for a signal stays readable.
  const known = history?.[`${symbol}|${side.toUpperCase()}`] ?? null;
  const adj = known?.adj ?? 0;
  const confidence = clamp(analysis.confidence + adj, 10, 95);
  if (known) {
    base.confidence = confidence;
    base.baseConfidence = analysis.confidence;
    base.historyAdj = adj;
    base.history = {
      n: known.n, wins: known.wins, winRate: known.winRate, avgPnl: known.avgPnl, adj,
    };
    base.reasons = [
      ...analysis.reasons,
      `History ${known.wins}/${known.n} wins (${known.winRate}%), ${known.avgPnl >= 0 ? '+' : ''}${known.avgPnl} USD avg — confidence ${adj >= 0 ? '+' : ''}${adj}`,
    ];
  }

  const { sl, tp } = stopAndTarget(symbol, side, price, analysis.metrics.atr, 1.5, 3);
  const stopPct = Math.abs(price - sl) / price;
  const leverage = clamp(Math.round(0.01 / Math.max(stopPct, 1e-5)), 1, Math.max(1, maxLeverage));
  const rawQty = sizePosition({ symbol, balance: equity, riskPct, entry: price, stop: sl, leverage });
  const budgetQty = roundToStep((equity * MARGIN_BUDGET * leverage) / price, meta.qtyStep);
  const qty = Math.min(rawQty, budgetQty);
  const marginCapped = rawQty > budgetQty;
  const notional = qty * price;
  const margin = notional / leverage;
  const riskUsd = qty * Math.abs(price - sl);
  const strategyHint = analysis.metrics.rsi >= 70 || analysis.metrics.rsi <= 30
    ? 'rsi_reversion'
    : analysis.metrics.donchian >= 0.6 || analysis.metrics.donchian <= -0.6
      ? 'donchian_break'
      : 'ema_cross';

  return {
    ...base,
    side,
    entry: roundPrice(symbol, price),
    stop: sl,
    target: tp,
    stopPct: Math.round(stopPct * 10_000) / 100,
    riskReward: Math.round(((Math.abs(tp - price) / Math.abs(price - sl)) * 10)) / 10,
    leverage,
    qty,
    notional: money(notional),
    margin: money(margin),
    marginCapped,
    riskUsd: money(riskUsd),
    strategyHint,
    tradeable: qty > 0,
  };
}

export async function recommendFutures({
  feed,
  symbols,
  equity = 10_000,
  riskPct = 1,
  maxLeverage = MAX_LEVERAGE,
  timeframe = RECOMMEND_TIMEFRAME,
  now = Date.now(),
  history = null,
  pattern = null,
}) {
  const items = [];
  for (const symbol of symbols) {
    try {
      await feed.subscribe(symbol, timeframe);
      const snapshot = feed.snapshot(symbol, timeframe, 240);
      const rec = recommendFor({
        symbol,
        candles: snapshot.candles,
        timeframe,
        equity,
        riskPct,
        maxLeverage,
        source: snapshot.source,
        asOf: now,
        history,
      });
      if (rec) items.push(rec);
    } catch (err) {
      items.push({ symbol, error: err.message });
    }
  }

  const ideas = items.filter((it) => it && !it.error && it.direction !== 'WAIT');
  ideas.sort((a, b) => b.confidence - a.confidence);
  for (const it of items) it.rank = ideas.indexOf(it) === -1 ? null : ideas.indexOf(it) + 1;

  return {
    timeframe,
    riskPct,
    equity: money(equity),
    maxLeverage,
    top: ideas[0] ?? null,
    items,
    learning: pattern
      ? {
        advice: pattern.advice,
        conclusions: pattern.conclusions,
        overall: pattern.overall,
        recent: pattern.recent,
        minSample: pattern.minSample,
      }
      : null,
    note: 'Ideas across crypto, forex, metals and shares, sized off your account equity and capped at the leverage shown; margin never takes more than 30% of equity. Signals are a technical score, not a guarantee. Not financial advice.',
  };
}
