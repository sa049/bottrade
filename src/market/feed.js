import { EventEmitter } from 'node:events';
import { HISTORY_BARS, TIMEFRAMES, getSymbol } from '../config.js';
import { candleCount, firstCandle, getCandles, lastCandle, saveCandles } from '../db.js';
import * as binance from './binance.js';
import * as oanda from '../platforms/oanda.js';
import * as finnhub from '../platforms/finnhub.js';
import { dataSourceFor, providerCandles } from '../platforms/index.js';
import { backfillBefore, backfillCandles, candleFromPath, simulatePath, startPrice } from './simulator.js';

const MAX_CATCHUP = 120;
/** Consecutive failed polls before a symbol falls back to the local simulator. */
const LIVE_FAILURE_LIMIT = 3;
/** Providers that can serve an instrument, probed once each. */
const DATA_ADAPTERS = { binance, oanda, finnhub };

/**
 * The feed owns time. For simulated symbols it advances a virtual clock at
 * `speed`x and builds candles from a deterministic path, so a restart replays
 * the same market. For crypto with a reachable Binance it polls real klines
 * instead and the simulated clock has no effect on that symbol.
 */
export class Feed extends EventEmitter {
  constructor({ db, log = () => {} }) {
    super();
    this.db = db;
    this.log = log;
    this.speed = 10;
    this.subs = new Map();
    this.simNow = Date.now();
    this.lastReal = Date.now();
    this.timer = null;
    this.busy = false;
    this.binanceUp = null;
    /** provider id -> boolean, probed lazily once per desk start. */
    this.providerUp = new Map();
    this.providerErrors = new Map();
    this.probePromises = new Map();
    this.tickSeq = 0;
  }

  async probeProvider(id) {
    if (this.probePromises.has(id)) return this.probePromises.get(id);
    const adapter = DATA_ADAPTERS[id];
    const run = (async () => {
      try {
        const res = await adapter.probe();
        const up = res === true || res?.ok === true;
        this.providerUp.set(id, up);
        if (id === 'binance') this.binanceUp = up;
        if (!up) this.log(`${id} answered but looks down — using the simulator for its symbols`, 'warn');
        return up;
      } catch (err) {
        this.providerUp.set(id, false);
        this.providerErrors.set(id, err.message);
        if (id === 'binance') this.binanceUp = false;
        this.log(`${id} unreachable (${err.message}) — using the simulator for its symbols`, 'warn');
        return false;
      } finally {
        this.probePromises.delete(id);
      }
    })();
    this.probePromises.set(id, run);
    return run;
  }

  async sourceFor(symbol) {
    const provider = dataSourceFor(symbol);
    if (!provider) return 'sim';
    if (!this.providerUp.has(provider)) await this.probeProvider(provider);
    return this.providerUp.get(provider) ? provider : 'sim';
  }

  /** Provider health for the dashboard: configured, probed and reachable. */
  providers() {
    return Object.keys(DATA_ADAPTERS).map((id) => ({
      id,
      up: this.providerUp.get(id) ?? null,
      error: this.providerErrors.get(id) ?? null,
    }));
  }

  withCloseTime(rows, tfMs) {
    return rows.map((r) => (r.closeTime ? r : { ...r, closeTime: r.openTime + tfMs }));
  }

  start() {
    if (this.timer) return;
    this.lastReal = Date.now();
    this.timer = setInterval(() => this.tick().catch((err) => this.log(`feed tick: ${err.message}`, 'error')), 200);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  setSpeed(speed) {
    this.speed = Math.max(0.25, Math.min(speed || 1, 240));
  }

  subKey(symbol, timeframe) {
    return `${symbol}|${timeframe}`;
  }

  async subscribe(symbol, timeframe) {
    const key = this.subKey(symbol, timeframe);
    if (this.subs.has(key)) return this.subs.get(key);
    const tfMs = TIMEFRAMES[timeframe];
    if (!tfMs) throw new Error(`Unknown timeframe: ${timeframe}`);
    const sub = { key, symbol, timeframe, tfMs, source: 'sim', forming: null, price: null, lastPoll: 0, liveFails: 0 };
    this.subs.set(key, sub);
    await this.ensureHistory(sub);
    this.seedForming(sub);
    return sub;
  }

  unsubscribe(symbol, timeframe) {
    this.subs.delete(this.subKey(symbol, timeframe));
  }

  unsubscribeAll() {
    this.subs.clear();
  }

  async ensureHistory(sub) {
    const source = await this.sourceFor(sub.symbol);
    sub.source = source;
    const have = candleCount(this.db, sub.symbol, sub.timeframe);
    if (source !== 'sim') {
      try {
        const rows = this.withCloseTime(await providerCandles(sub.symbol, sub.timeframe, 500), sub.tfMs);
        const closed = rows.filter((r) => r.closeTime < Date.now());
        saveCandles(this.db, sub.symbol, sub.timeframe, closed);
        const lastClosed = closed.at(-1);
        if (lastClosed) sub.price = lastClosed.close;
        return;
      } catch (err) {
        this.log(`${source} candles failed for ${sub.symbol}: ${err.message} — using simulator`, 'warn');
        sub.source = 'sim';
      }
    }
    if (have >= 60) return;
    const now = Date.now();
    const endBucket = Math.floor(now / sub.tfMs) * sub.tfMs;
    const candles = backfillCandles(sub.symbol, sub.tfMs, HISTORY_BARS, endBucket, startPrice(sub.symbol));
    saveCandles(this.db, sub.symbol, sub.timeframe, candles);
    sub.price = candles.at(-1).close;
  }

  /** Grow stored history backwards so backtests have enough bars to chew on. */
  async ensureDepth(symbol, timeframe, bars) {
    const tfMs = TIMEFRAMES[timeframe];
    const target = Math.max(1, Math.min(Number(bars) || 0, 5000));
    let have = candleCount(this.db, symbol, timeframe);
    if (have >= target) return have;
    let first = firstCandle(this.db, symbol, timeframe);
    if (!first) {
      await this.subscribe(symbol, timeframe);
      have = candleCount(this.db, symbol, timeframe);
      first = firstCandle(this.db, symbol, timeframe);
      if (!first || have >= target) return have;
    }
    const extra = backfillBefore(symbol, tfMs, target - have, first.openTime, first.open);
    saveCandles(this.db, symbol, timeframe, extra);
    return candleCount(this.db, symbol, timeframe);
  }

  /** Establish the currently forming candle, filling any gap since the last close. */
  seedForming(sub) {
    const last = lastCandle(this.db, sub.symbol, sub.timeframe);
    if (sub.source !== 'sim') {
      sub.price = sub.price ?? last?.close ?? startPrice(sub.symbol);
      sub.liveFails = 0;
      return;
    }
    let close = last?.close ?? sub.price ?? startPrice(sub.symbol);
    let next = last ? last.openTime + sub.tfMs : Math.floor(this.simNow / sub.tfMs) * sub.tfMs;
    const currentBucket = Math.floor(this.simNow / sub.tfMs) * sub.tfMs;
    let guard = 0;
    while (next + sub.tfMs <= currentBucket && guard < MAX_CATCHUP) {
      const { path, volume } = simulatePath(sub.symbol, next, sub.tfMs, close);
      const ohlc = candleFromPath(path, path.length - 1);
      const candle = { openTime: next, ...ohlc, volume, source: 'sim' };
      saveCandles(this.db, sub.symbol, sub.timeframe, [candle]);
      close = candle.close;
      next += sub.tfMs;
      guard += 1;
    }
    if (next + sub.tfMs <= currentBucket) next = currentBucket; // gap too large: skip ahead
    this.startForming(sub, next, close);
  }

  startForming(sub, bucket, prevClose) {
    const { path, volume } = simulatePath(sub.symbol, bucket, sub.tfMs, prevClose);
    sub.forming = { bucket, path, volume, k: 1 };
    sub.price = path[1];
  }

  formingCandle(sub) {
    if (!sub.forming) return null;
    const { path, k, bucket, volume } = sub.forming;
    return { openTime: bucket, ...candleFromPath(path, k), volume, source: 'sim', forming: true };
  }

  async tick() {
    if (this.busy || this.subs.size === 0) return;
    this.busy = true;
    try {
      const now = Date.now();
      const elapsed = Math.min(now - this.lastReal, 2000);
      this.lastReal = now;
      this.simNow += elapsed * this.speed;
      this.tickSeq += 1;
      for (const sub of this.subs.values()) {
        if (sub.source !== 'sim') await this.pollLive(sub, now);
        else this.stepSim(sub);
      }
      this.emit('frame', { simNow: this.simNow });
    } finally {
      this.busy = false;
    }
  }

  stepSim(sub) {
    const bucket = Math.floor(this.simNow / sub.tfMs) * sub.tfMs;
    if (!sub.forming) {
      this.startForming(sub, bucket, sub.price ?? startPrice(sub.symbol));
    }
    let guard = 0;
    while (sub.forming && sub.forming.bucket + sub.tfMs <= bucket && guard < 30) {
      const { path, volume, bucket: openTime } = sub.forming;
      const ohlc = candleFromPath(path, path.length - 1);
      const candle = { openTime, ...ohlc, volume, source: 'sim' };
      saveCandles(this.db, sub.symbol, sub.timeframe, [candle]);
      const closedBucket = openTime;
      sub.forming = null;
      this.emit('candle', { symbol: sub.symbol, timeframe: sub.timeframe, candle, source: 'sim' });
      this.startForming(sub, closedBucket + sub.tfMs, candle.close);
      guard += 1;
    }
    if (!sub.forming) return;
    const progress = Math.min(1, Math.max(0, (this.simNow - sub.forming.bucket) / sub.tfMs));
    const lastIndex = sub.forming.path.length - 1;
    const k = Math.max(1, Math.min(lastIndex, Math.round(progress * lastIndex)));
    sub.forming.k = k;
    sub.price = sub.forming.path[k];
    this.emit('tick', {
      symbol: sub.symbol,
      timeframe: sub.timeframe,
      price: sub.price,
      simNow: this.simNow,
      forming: this.formingCandle(sub),
      source: 'sim',
    });
  }

  async pollLive(sub, now) {
    if (now - sub.lastPoll < 5000) return;
    sub.lastPoll = now;
    try {
      const rows = this.withCloseTime(await providerCandles(sub.symbol, sub.timeframe, 4), sub.tfMs);
      const closed = rows.filter((r) => r.closeTime < now);
      const last = lastCandle(this.db, sub.symbol, sub.timeframe);
      for (const candle of closed) {
        if (!last || candle.openTime > last.openTime) {
          saveCandles(this.db, sub.symbol, sub.timeframe, [candle]);
          this.emit('candle', { symbol: sub.symbol, timeframe: sub.timeframe, candle, source: sub.source });
        }
      }
      const live = rows.find((r) => r.closeTime >= now);
      if (live) {
        sub.price = live.close;
        sub.forming = null;
        this.emit('tick', {
          symbol: sub.symbol,
          timeframe: sub.timeframe,
          price: live.close,
          forming: { ...live, forming: true },
          source: sub.source,
          ts: now,
        });
      }
      sub.liveFails = 0;
    } catch (err) {
      sub.liveFails += 1;
      if (sub.liveFails >= LIVE_FAILURE_LIMIT) {
        this.log(`Live feed dropped for ${sub.symbol} (${err.message}) — switched to simulator`, 'warn');
        sub.source = 'sim';
        this.seedForming(sub);
      }
    }
  }

  snapshot(symbol, timeframe, limit = 320) {
    const candles = getCandles(this.db, symbol, timeframe, limit);
    const sub = this.subs.get(this.subKey(symbol, timeframe));
    const forming = sub && sub.forming ? this.formingCandle(sub) : null;
    if (forming) {
      const lastClosed = candles.at(-1);
      if (!lastClosed || forming.openTime > lastClosed.openTime) candles.push(forming);
    }
    return {
      symbol,
      timeframe,
      source: sub?.source ?? 'sim',
      price: sub?.price ?? candles.at(-1)?.close ?? null,
      candles,
    };
  }

  sourceOf(symbol) {
    for (const sub of this.subs.values()) {
      if (sub.symbol === symbol) return sub.source;
    }
    return 'sim';
  }
}
