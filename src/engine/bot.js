import { EventEmitter } from 'node:events';
import { DEFAULT_LEVERAGE, GATE_INTERVAL_MS, MAX_LEVERAGE, SYMBOL_MAP, TIMEFRAMES, getSymbol } from '../config.js';
import * as db from '../db.js';
import { atr } from '../indicators.js';
import { walletSnapshot } from './wallet.js';
import { getStrategy } from '../strategies.js';
import {
  dailyLossHit, dayKey, manageStop, normalizeRisk, sessionLabel, sessionOpen,
} from './risk.js';
import { createNotifier } from '../notify.js';
import { venueFor } from '../platforms/index.js';
import {
  exitFillPrice, feeUsd, fillPrice, grossPnlUsd, roundPrice, sizePosition, stopAndTarget, unrealizedPnl,
} from './broker.js';
import { PaperExecutor, createExecutor } from './executor.js';
import { evaluateGate, gateSummary, normalizeGate } from './gate.js';
import { ensureDayStart, normalizeTarget, targetState } from './target.js';

const money = (n) => Math.round(n * 100) / 100;

function readJsonSetting(database, key) {
  try {
    return JSON.parse(db.getSetting(database, key, '{}')) ?? {};
  } catch {
    return {};
  }
}

export class BotManager extends EventEmitter {
  constructor({ db: database, feed, log = () => {}, now = () => Date.now(), notify = null, scan = null }) {
    super();
    this.db = database;
    this.feed = feed;
    this.log = log;
    this.now = now;
    this.run = null;
    this.executor = null;
    this.closing = new Set();
    this.lastEquityAt = 0;
    /** side → candle open time of the last entry, so one signal bar opens one position */
    this.lastEntry = new Map();
    this.sessionPaused = false;
    /** async () => scan ideas; wired by the desk process so the gate can execute them */
    this.scan = scan;
    this.gateBusy = false;
    this.lastGate = null;
    this.gateTimer = null;
    /** symbol → scan levels the trader applied, used as automatic SL/TP on the next entry */
    this.scanPlans = new Map();
    this.notify = notify ?? createNotifier({ log: (message) => this.note(message, 'warn') });
    feed.on('candle', (evt) => {
      this.handleCandle(evt).catch((err) => this.emit('log', { level: 'error', message: `candle handler: ${err.message}` }));
    });
    feed.on('tick', (evt) => {
      this.handleTick(evt).catch((err) => this.emit('log', { level: 'error', message: `tick handler: ${err.message}` }));
    });
    this.equityTimer = setInterval(() => this.snapshotEquity(), 5000);
    this.equityTimer.unref?.();
  }

  /* ---------- confidence gate ---------- */

  gateConfig() {
    return normalizeGate(readJsonSetting(this.db, 'gate_config'));
  }

  setGate(input = {}) {
    const gate = normalizeGate({ ...this.gateConfig(), ...input });
    db.setSetting(this.db, 'gate_config', JSON.stringify(gate));
    if (gate.enabled && this.run?.status === 'running') this.startGateTimer();
    else this.stopGateTimer();
    this.note(`Confidence gate ${gate.enabled ? `on at ${gate.threshold}%` : 'off'} · up to ${gate.maxPerScan} signals per scan`);
    this.emit('status', this.state());
    return gate;
  }

  startGateTimer() {
    if (this.gateTimer) return;
    this.gateTimer = setInterval(() => {
      if (!this.run || this.run.status !== 'running') return;
      this.runGate({ action: 'auto' }).catch((err) => this.note(`Confidence gate: ${err.message}`, 'warn'));
    }, GATE_INTERVAL_MS);
    this.gateTimer.unref?.();
  }

  stopGateTimer() {
    if (!this.gateTimer) return;
    clearInterval(this.gateTimer);
    this.gateTimer = null;
  }

  /**
   * Scan once and execute every idea at or above the threshold. Each idea is
   * written to gate_decisions whether it was taken or not.
   */
  async runGate({ action = 'auto' } = {}) {
    if (!this.scan) throw new Error('No scanner is wired into this process — run the desk through server.js or cli.js to use the gate');
    if (!this.run || this.run.status !== 'running') throw new Error('Start the EA first — the gate executes inside a running run');
    if (this.gateBusy) throw new Error('A gate scan is already running');
    this.gateBusy = true;
    try {
      const gate = this.gateConfig();
      const scanned = await this.scan({ timeframe: gate.timeframe });
      const ideas = Array.isArray(scanned) ? scanned : scanned?.items ?? [];
      const result = evaluateGate(ideas, gate);
      let submitted = [];
      let skipped = [];
      let error = null;
      if (result.accepted.length) {
        try {
          const res = await this.submitSignals(result.accepted.map((d) => d.idea), {});
          submitted = res.submitted;
          skipped = res.skipped;
        } catch (err) {
          error = err.message;
        }
      }
      const placed = new Set(submitted.map((s) => s.symbol));
      const skipFor = new Map(skipped.map((s) => [s.symbol, s.reason]));
      for (const decision of result.decisions) {
        const executed = placed.has(decision.symbol);
        const reason = executed
          ? decision.reason
          : decision.accepted
            ? (error ?? skipFor.get(decision.symbol) ?? 'not executed')
            : decision.reason;
        db.addGateDecision(this.db, {
          runId: this.run?.id ?? null,
          ts: this.now(),
          symbol: decision.symbol ?? 'unknown',
          side: decision.side,
          confidence: decision.confidence,
          threshold: decision.threshold,
          accepted: decision.accepted,
          executed,
          reason,
          venue: decision.venue ?? this.executor?.id ?? null,
          action,
        });
      }
      const summary = {
        ...gateSummary(result),
        executed: submitted.length,
        error,
        at: this.now(),
        action,
        decisions: result.decisions.map((d) => ({
          symbol: d.symbol, side: d.side, confidence: d.confidence, accepted: d.accepted, executed: placed.has(d.symbol), reason: d.reason,
        })),
      };
      this.lastGate = summary;
      this.note(`Confidence gate: ${summary.scanned} scanned · ${summary.accepted} at/above ${summary.threshold}% · ${summary.executed} executed${error ? ` · ${error}` : ''}`);
      this.emit('status', this.state());
      return summary;
    } finally {
      this.gateBusy = false;
    }
  }

  /* ---------- daily target ---------- */

  targetConfig() {
    return normalizeTarget(readJsonSetting(this.db, 'target_config'));
  }

  setTarget(input = {}) {
    const target = normalizeTarget({ ...this.targetConfig(), ...input });
    db.setSetting(this.db, 'target_config', JSON.stringify(target));
    this.note(`Daily target ${target.enabled ? `${target.dailyPct}%` : 'off'}${target.stopAtTarget ? ' · stops opening trades once reached' : ''}`);
    this.emit('status', this.state());
    return target;
  }

  /** Target meta-info when the day's aim is already met, else null. */
  targetReached() {
    const cfg = this.targetConfig();
    if (!cfg.enabled || !cfg.stopAtTarget) return null;
    const account = db.getAccount(this.db);
    const start = ensureDayStart(this.db, { now: this.now(), balance: account.balance });
    const needed = start * (cfg.dailyPct / 100);
    const gain = this.equity() - start;
    if (needed > 0 && gain >= needed) return { gain: money(gain), needed: money(needed), dailyPct: cfg.dailyPct };
    return null;
  }

  note(message, level = 'info') {
    db.addEvent(this.db, { runId: this.run?.id ?? null, level, message });
    this.emit('log', { level, message, ts: Date.now() });
  }

  validateStart(input) {
    const symbol = String(input.symbol || '').toUpperCase();
    if (!SYMBOL_MAP.has(symbol)) throw new Error(`Unknown symbol ${symbol}`);
    const timeframe = String(input.timeframe || '1m');
    if (!TIMEFRAMES[timeframe]) throw new Error(`Unknown timeframe ${timeframe}`);
    getStrategy(input.strategy || 'ema_cross');
    const speed = Math.max(1, Math.min(Number(input.speed) || 10, 240));
    const riskPct = Math.max(0.1, Math.min(Number(input.riskPct) || 1, 10));
    const leverage = Math.max(1, Math.min(Math.round(Number(input.leverage) || DEFAULT_LEVERAGE), MAX_LEVERAGE));
    const risk = normalizeRisk(input.risk ?? {});
    return { symbol, timeframe, strategy: input.strategy || 'ema_cross', params: input.params ?? {}, speed, riskPct, leverage, risk };
  }

  async start(input) {
    const cfg = this.validateStart(input);
    const halt = this.dailyHalt();
    if (halt && !input.overrideHalt) {
      throw new Error(`Daily loss limit was hit today (${money(halt.pnl ?? 0)} of ${money(halt.limit ?? 0)} USD) — start with overrideHalt to trade again, or wait until UTC midnight`);
    }
    if (halt) {
      db.setSetting(this.db, 'daily_halt', '');
      this.note(`Daily loss halt overridden by hand (today was ${money(halt.pnl ?? 0)} USD of a ${money(halt.limit ?? 0)} USD limit)`, 'warn');
    }
    if (this.run && ['running', 'paused'].includes(this.run.status)) {
      await this.stop('replaced by a new run');
    }
    const requestedMode = ['live', 'testnet'].includes(input.mode) ? input.mode : 'paper';
    const venue = requestedMode === 'paper' ? 'paper' : (input.venue || null);
    this.executor = createExecutor({ mode: requestedMode, venue, symbol: cfg.symbol, log: this.log });
    const note = requestedMode !== 'paper' && !this.executor.live ? this.executor.downgradeReason : null;
    if (input.resetBalance) {
      db.resetAccount(this.db, Number(input.startBalance) || undefined);
      this.note('Account reset to the starting balance');
    }
    this.lastEntry.clear();
    this.sessionPaused = false;
    this.run = db.createRun(this.db, {
      ...cfg,
      mode: this.executor.mode,
      requestedMode,
      venue: this.executor.id,
      riskPct: cfg.riskPct,
      leverage: cfg.leverage,
      risk: cfg.risk,
      status: 'running',
      note,
    });
    this.feed.setSpeed(cfg.speed);
    await this.feed.subscribe(cfg.symbol, cfg.timeframe);
    this.feed.start();
    this.note(`${getStrategy(cfg.strategy).name} started on ${cfg.symbol} ${cfg.timeframe} at ${cfg.speed}x on ${this.executor.name}${cfg.leverage > 1 ? `, ${cfg.leverage}x leverage` : ''}`);
    this.note(this.riskSummary(cfg.risk));
    if (note) this.note(note, 'warn');
    const source = this.feed.sourceOf(cfg.symbol);
    if (source !== 'sim') {
      this.note(`Live ${source} data is connected — this symbol runs on real market prices`);
    }
    if (this.gateConfig().enabled) this.startGateTimer();
    this.emit('status', this.state());
    return this.state();
  }

  pause() {
    if (!this.run || this.run.status !== 'running') return this.state();
    this.run = db.updateRun(this.db, this.run.id, { status: 'paused' });
    this.note('Bot paused — open positions keep their stops');
    this.emit('status', this.state());
    return this.state();
  }

  resume({ overrideHalt = false } = {}) {
    if (!this.run || this.run.status !== 'paused') return this.state();
    const halt = this.dailyHalt();
    if (halt && !overrideHalt) throw new Error('Daily loss limit was hit today — resume with overrideHalt to trade again, or wait until UTC midnight');
    if (halt) this.clearHalt();
    this.run = db.updateRun(this.db, this.run.id, { status: 'running' });
    this.note('Bot resumed');
    this.emit('status', this.state());
    return this.state();
  }

  setSpeed(speed) {
    const value = Math.max(1, Math.min(Number(speed) || 1, 240));
    if (this.run) this.run = db.updateRun(this.db, this.run.id, { speed: value });
    this.feed.setSpeed(value);
    this.note(`Simulation speed set to ${value}x`);
    this.emit('status', this.state());
    return this.state();
  }

  async stop(reason = 'stopped by user') {
    if (!this.run) return this.state();
    for (const position of db.openPositions(this.db, this.run.id)) {
      await this.closePosition(position.id, reason === 'replaced by a new run' ? 'closed for a new run' : 'bot stopped');
    }
    this.run = db.updateRun(this.db, this.run.id, { status: 'stopped', stopped_at: Date.now() });
    this.feed.setSpeed(1);
    this.stopGateTimer();
    this.note(`Bot stopped (${reason})`);
    this.emit('status', this.state());
    return this.state();
  }

  async handleCandle({ symbol, timeframe }) {
    const run = this.run;
    if (!run || run.status !== 'running') return;
    if (run.symbol !== symbol || run.timeframe !== timeframe) return;
    const candles = db.getCandles(this.db, symbol, timeframe, 320);
    if (candles.length < 30) return;
    const price = candles.at(-1).close;
    const barTime = candles.at(-1).openTime ?? candles.at(-1).t ?? this.now();
    const strategy = getStrategy(run.strategy);

    // Exits are never filtered: an open trade must be able to close at any hour.
    // Only this chart's symbol: a scan-submitted position on another symbol is
    // managed by that symbol's own ticks, never by these candles.
    for (const position of db.openPositions(this.db, run.id)) {
      if (position.symbol !== symbol) continue;
      let decision;
      try {
        decision = strategy.evaluate({ candles, position, params: run.params });
      } catch (err) {
        this.note(`Strategy error: ${err.message}`, 'error');
        return;
      }
      if (decision?.action === 'close') {
        db.addSignal(this.db, { runId: run.id, symbol, action: 'close', reason: decision.reason, price });
        await this.closePosition(position.id, decision.reason ?? 'strategy exit', price);
      }
    }

    const risk = this.riskPolicy();
    const session = this.sessionInfo();
    if (!session.open) {
      if (!this.sessionPaused) {
        this.sessionPaused = true;
        this.note(`Outside the trading session (${session.label}) — no new entries, open trades keep their stops`, 'warn');
        this.emit('status', this.state());
      }
      return;
    }
    if (this.sessionPaused) {
      this.sessionPaused = false;
      this.note(`Session open (${session.label}) — entries enabled again`);
    }

    const open = db.openPositions(this.db, run.id);
    if (open.length >= risk.maxPositions) return;
    let entry;
    try {
      entry = strategy.evaluate({ candles, position: null, params: run.params });
    } catch (err) {
      this.note(`Strategy error: ${err.message}`, 'error');
      return;
    }
    if (entry?.action !== 'long' && entry?.action !== 'short') return;
    if (this.lastEntry.get(entry.action) === barTime) return;
    this.lastEntry.set(entry.action, barTime);
    const reached = this.targetReached();
    if (reached) {
      db.addSignal(this.db, { runId: run.id, symbol, action: 'skip', reason: `daily target reached (${reached.gain} of ${reached.needed} USD)`, price });
      return;
    }
    db.addSignal(this.db, { runId: run.id, symbol, action: entry.action, reason: entry.reason, price });
    await this.openPosition({ side: entry.action, price, decision: entry, candles });
    await this.checkDailyLimit();
  }

  async openPosition({ side, price, decision, candles }) {
    const run = this.run;
    if (!run) return;
    const symbol = run.symbol;
    const atrValue = atr(candles, 14).at(-1) ?? price * 0.002;
    const { sl, tp } = stopAndTarget(symbol, side, price, atrValue, decision.slAtr ?? 1.5, decision.tpAtr ?? 3);
    const entry = fillPrice(symbol, side, price);
    const account = db.getAccount(this.db);
    const qty = sizePosition({ symbol, balance: account.balance, riskPct: run.risk_pct, entry, stop: sl, leverage: run.leverage });
    if (!qty) {
      this.note(`${side} signal skipped: balance too small for the ${symbol} minimum lot at this risk`, 'warn');
      return;
    }
    let brokerOrderId = null;
    if (this.executor.live) {
      try {
        const res = await this.executor.place({ symbol, side, qty, sl, tp });
        brokerOrderId = res.brokerOrderId;
      } catch (err) {
        this.downgradeToPaper(`${this.executor.name} order rejected (${err.message})`);
      }
    }
    const position = db.insertPosition(this.db, {
      runId: run.id,
      symbol,
      side,
      qty,
      entryPrice: entry,
      sl,
      tp,
      fee: 0,
      leverage: run.leverage,
      extreme: price,
      mode: this.executor.mode,
      platform: this.executor.id,
      brokerOrderId,
    });
    this.note(`${side.toUpperCase()} ${qty} ${symbol} @ ${entry} · SL ${sl} · TP ${tp}${run.leverage > 1 ? ` · ${run.leverage}x` : ''} — ${decision.reason}`);
    this.notify({
      title: `TickDeck: ${side.toUpperCase()} ${symbol}`,
      body: `${qty} @ ${entry} · SL ${sl} · TP ${tp} · ${decision.reason}`,
      id: `tickdeck-${position.id}`,
    });
    this.emit('position', position);
    this.emit('status', this.state());
  }

  /**
   * Open one position per tradeable scan idea, inside the running run. Every
   * signal is submitted; a duplicate symbol, the position cap, a closed session
   * and a daily halt come back as skips instead of discarding the whole batch.
   */
  /* ---------- applied scan levels ---------- */

  /**
   * Store the stop and target of a clicked scan result so the next entry on
   * that symbol uses them automatically. A plan older than a day is dropped.
   */
  applyScanPlans(items = []) {
    const applied = [];
    const rejected = [];
    for (const item of Array.isArray(items) ? items : []) {
      try {
        const symbol = String(item?.symbol ?? '');
        getSymbol(symbol);
        const side = item?.side === 'short' ? 'short' : item?.side === 'long' ? 'long' : null;
        if (!side) throw new Error('side must be long or short');
        const entry = Number(item?.entry);
        const stop = Number(item?.stop ?? item?.sl);
        const target = Number(item?.target ?? item?.tp);
        if (![entry, stop, target].every(Number.isFinite)) throw new Error('entry, stop and target must be numbers');
        const dir = side === 'long' ? 1 : -1;
        if ((entry - stop) * dir <= 0) throw new Error('stop is on the wrong side of entry');
        if ((target - entry) * dir <= 0) throw new Error('target is on the wrong side of entry');
        const plan = {
          symbol,
          side,
          entry,
          stop,
          target,
          confidence: Number.isFinite(Number(item?.confidence)) ? Number(item.confidence) : null,
          at: this.now(),
        };
        this.scanPlans.set(symbol, plan);
        applied.push(plan);
        this.note(`Applied scan levels for ${symbol} ${side}: SL ${stop} · TP ${target}`);
      } catch (err) {
        rejected.push({ symbol: item?.symbol ?? null, error: err.message });
      }
    }
    return { applied, rejected };
  }

  scanPlanFor(symbol) {
    const plan = this.scanPlans.get(symbol);
    if (!plan) return null;
    if (this.now() - plan.at > 86_400_000) {
      this.scanPlans.delete(symbol);
      return null;
    }
    return plan;
  }

  scanPlanList() {
    return [...this.scanPlans.keys()].map((symbol) => this.scanPlanFor(symbol)).filter(Boolean);
  }

  async submitSignals(ideas = [], { riskPct = null } = {}) {
    const run = this.run;
    if (!run || run.status !== 'running') {
      const err = new Error('Start the EA first — submitted signals open positions inside a running run');
      err.status = 400;
      throw err;
    }
    if (this.dailyHalt()) throw new Error('Daily loss limit was hit today — no new signals until UTC midnight, or clear the halt to override');
    const reached = this.targetReached();
    if (reached) throw new Error(`Daily target of ${reached.dailyPct}% is already met (${money(reached.gain)} of ${money(reached.needed)} USD) — turn off "stop at target" in the daily target panel to keep trading`);
    const session = this.sessionInfo();
    const risk = this.riskPolicy();
    const pct = Number(riskPct ?? run.risk_pct ?? 1);
    const results = { submitted: [], skipped: [], scanned: 0, open: db.openPositions(this.db, run.id).length };
    const taken = new Set(db.openPositions(this.db).map((p) => p.symbol));

    for (const idea of ideas) {
      if (!idea?.symbol || idea.error) continue;
      const side = idea.side === 'long' || idea.side === 'short' ? idea.side : null;
      if (!side || idea.entry == null || !idea.tradeable) continue;
      results.scanned += 1;
      const skip = (reason) => results.skipped.push({ symbol: idea.symbol, side, reason });

      if (!session.open) { skip(`outside the ${session.label} session`); continue; }
      if (taken.has(idea.symbol)) { skip('a position on this symbol is already open'); continue; }
      if (results.open >= risk.maxPositions) { skip(`position cap of ${risk.maxPositions} reached`); continue; }

      const placed = await this.submitSignal(idea, { run, riskPct: pct });
      if (placed.error) { skip(placed.error); continue; }
      results.submitted.push(placed);
      results.open += 1;
      taken.add(placed.symbol);
    }

    if (results.submitted.length) {
      const names = results.submitted.map((s) => `${s.side.toUpperCase()} ${s.symbol}`).join(', ');
      this.note(`Submitted ${results.submitted.length} scan signal${results.submitted.length === 1 ? '' : 's'}: ${names}${results.skipped.length ? ` · ${results.skipped.length} skipped` : ''}`);
      this.emit('status', this.state());
      await this.checkDailyLimit();
    }
    return results;
  }

  /** Executor for an idea's market, cached per venue. Paper runs stay paper. */
  executorFor(symbol, venue = null) {
    const runMode = this.run?.requested_mode ?? this.run?.mode ?? 'paper';
    if (runMode === 'paper') return this.executor?.live ? this.executor : (this.executor ?? new PaperExecutor());
    const key = venue || venueFor(symbol);
    this.executors ??= new Map();
    if (!this.executors.has(key)) {
      this.executors.set(key, createExecutor({ mode: runMode, venue: key, symbol, log: this.log }));
    }
    return this.executors.get(key);
  }

  /** Place one scan idea at the live price, keeping the scan's stop and target. */
  async submitSignal(idea, { run, riskPct }) {
    const { symbol, side } = idea;
    try {
      await this.feed.subscribe(symbol, run.timeframe);
      const snapshot = this.feed.snapshot(symbol, run.timeframe, 60);
      const mid = snapshot.price ?? idea.entry;
      const entry = fillPrice(symbol, side, mid);
      const atrValue = atr(snapshot.candles ?? [], 14).at(-1) ?? mid * 0.002;
      // The scan priced the idea a while ago; the fill is at the live price. Keep the
      // signal's stop/target distances but anchor them on the fill, so a gap can never
      // leave the stop on the profit side (which would log winners as stop losses).
      const anchor = Number(idea.entry);
      const hasLevels = idea.stop != null && idea.target != null && Number.isFinite(idea.stop)
        && Number.isFinite(idea.target) && Number.isFinite(anchor);
      const dir = side === 'long' ? 1 : -1;
      let sl;
      let tp;
      if (hasLevels && (anchor - idea.stop) * dir > 0 && (idea.target - anchor) * dir > 0) {
        const stopDistance = Math.abs(anchor - idea.stop);
        const targetDistance = Math.abs(idea.target - anchor);
        sl = roundPrice(symbol, entry - dir * stopDistance);
        tp = roundPrice(symbol, entry + dir * targetDistance);
      } else {
        ({ sl, tp } = stopAndTarget(symbol, side, mid, atrValue, 1.5, 3));
      }
      // Scan levels the trader applied win over the strategy's own stop/target:
      // they are anchored on this fill, so the distances survive a gap.
      const plan = this.scanPlanFor(symbol);
      if (plan && plan.side === side) {
        const stopDistance = Math.abs(plan.entry - plan.stop);
        const targetDistance = Math.abs(plan.target - plan.entry);
        if (stopDistance > 0 && targetDistance > 0) {
          sl = roundPrice(symbol, entry - dir * stopDistance);
          tp = roundPrice(symbol, entry + dir * targetDistance);
        }
      }
      const leverage = Math.max(1, Math.min(idea.leverage ?? run.leverage ?? DEFAULT_LEVERAGE, MAX_LEVERAGE));
      const account = db.getAccount(this.db);
      const sized = sizePosition({ symbol, balance: account.balance, riskPct, entry, stop: sl, leverage });
      const scanned = Number(idea.qty) > 0 ? Number(idea.qty) : Infinity;
      const qty = Math.min(sized, scanned);
      if (!qty) return { symbol, side, error: 'balance too small for the minimum lot at this risk' };

      const executor = this.executorFor(symbol, idea.venue);
      let brokerOrderId = null;
      if (executor.live) {
        try {
          brokerOrderId = (await executor.place({ symbol, side, qty, sl, tp })).brokerOrderId;
        } catch (err) {
          this.downgradeToPaper(`${executor.name} order rejected (${err.message})`);
        }
      }
      const position = db.insertPosition(this.db, {
        runId: run.id,
        symbol,
        side,
        qty,
        entryPrice: entry,
        sl,
        tp,
        fee: 0,
        leverage,
        extreme: mid,
        mode: executor.mode,
        platform: executor.id,
        brokerOrderId,
      });
      const tilt = idea.historyAdj ? ` · history ${idea.historyAdj > 0 ? '+' : ''}${idea.historyAdj}` : '';
      db.addSignal(this.db, {
        runId: run.id,
        symbol,
        action: side,
        price: entry,
        reason: `scan submit: ${idea.direction} ${idea.confidence}%${tilt}`,
        meta: { source: 'recommend', direction: idea.direction, confidence: idea.confidence, score: idea.score, stop: sl, target: tp, leverage },
      });
      this.note(`${side.toUpperCase()} ${qty} ${symbol} @ ${entry} · SL ${sl} · TP ${tp} · ${leverage}x — scan signal ${idea.direction} ${idea.confidence}%${tilt}`);
      this.notify({
        title: `TickDeck: ${side.toUpperCase()} ${symbol}`,
        body: `scan signal ${qty} @ ${entry} · SL ${sl} · TP ${tp} · ${idea.confidence}%`,
        id: `tickdeck-${position.id}`,
      });
      this.emit('position', position);
      return {
        symbol, side, id: position.id, qty, entry, stop: sl, target: tp, leverage, confidence: idea.confidence,
      };
    } catch (err) {
      return { symbol, side, error: err.message };
    }
  }

  downgradeToPaper(message) {
    this.executor = new PaperExecutor(message);
    if (this.run) this.run = db.updateRun(this.db, this.run.id, { mode: 'paper', venue: 'paper' });
    this.note(message, 'warn');
  }

  async closePosition(id, reason, midPrice) {
    if (this.closing.has(id)) return null;
    this.closing.add(id);
    try {
      const position = db.getPosition(this.db, id);
      if (!position || position.status !== 'open') return null;
      const run = this.run;
      const snapshot = this.feed.snapshot(position.symbol, run?.timeframe ?? '1m', 2);
      const mid = midPrice ?? snapshot.price ?? position.entry_price;
      const exit = exitFillPrice(position.symbol, position.side, mid);
      const gross = grossPnlUsd({ symbol: position.symbol, side: position.side, qty: position.qty, entry: position.entry_price, exit });
      const fees = feeUsd({ symbol: position.symbol, qty: position.qty, price: position.entry_price })
        + feeUsd({ symbol: position.symbol, qty: position.qty, price: exit });
      const pnl = money(gross - fees);
      if (position.mode && position.mode !== 'paper') {
        const executor = this.executorFor(position.symbol, position.platform);
        if (executor.live) {
          try {
            await executor.close({ symbol: position.symbol, side: position.side, qty: position.qty, brokerOrderId: position.broker_order_id });
          } catch (err) {
            this.note(`${executor.name} close rejected (${err.message}) — position closed on paper books`, 'warn');
          }
        }
      }
      const account = db.getAccount(this.db);
      db.setBalance(this.db, money(account.balance + pnl));
      const closed = db.closePositionRow(this.db, id, { exitPrice: exit, pnl, fee: money(fees), reason });
      const sign = pnl >= 0 ? '+' : '';
      this.note(`${position.side.toUpperCase()} ${position.symbol} closed @ ${exit} · ${sign}${pnl} USD · ${reason}`);
      db.addEquity(this.db, { runId: run?.id ?? null, equity: this.equity(), balance: money(account.balance + pnl) });
      this.emit('trade', closed);
      this.notify({
        title: `TickDeck: ${position.side.toUpperCase()} ${position.symbol} closed`,
        body: `${sign}${pnl} USD · ${reason}`,
        id: `tickdeck-${position.id}`,
      });
      this.emit('status', this.state());
      return closed;
    } finally {
      this.closing.delete(id);
    }
  }

  async handleTick({ symbol, timeframe, price }) {
    const run = this.run;
    if (!run || run.status !== 'running') return;
    if (run.timeframe !== timeframe) return;
    if (price == null) return;
    // A tick manages only the positions on its own symbol, so signals submitted
    // from a scan can sit on symbols other than the run's chart.
    const open = db.openPositions(this.db, run.id).filter((p) => p.symbol === symbol);
    if (!open.length) return;
    const atrValue = atr(db.getCandles(this.db, symbol, timeframe, 60), 14).at(-1) ?? null;
    const risk = this.riskPolicy();
    for (const position of open) {
      if (!db.getPosition(this.db, position.id)) continue;
      const live = this.refreshStops(position, price, atrValue, risk);
      const hitStop = live.side === 'long' ? price <= live.sl : price >= live.sl;
      const hitTarget = live.side === 'long' ? price >= live.tp : price <= live.tp;
      if (hitStop) {
        const movedToBreakEven = live.side === 'long' ? live.sl >= live.entry_price : live.sl <= live.entry_price;
        const reason = Number(live.be_moved) && movedToBreakEven
          ? (live.trail_active ? 'trailing stop' : 'break-even stop')
          : 'stop loss';
        await this.closePosition(position.id, reason, live.sl);
        continue;
      }
      if (hitTarget) {
        await this.closePosition(position.id, 'take profit', live.tp);
        continue;
      }
      this.emit('mark', {
        positionId: position.id,
        symbol: position.symbol,
        price,
        pnl: money(unrealizedPnl(live, price)),
        equity: money(this.equity(price, live)),
      });
    }
    await this.checkDailyLimit();
  }

  /** Move a position's stop to break-even and trail it; persists only real changes. */
  refreshStops(position, price, atrValue, risk) {
    const result = manageStop({
      side: position.side,
      entry: position.entry_price,
      sl: position.sl,
      extreme: position.extreme,
      price,
      atrValue,
      risk,
      beMoved: Boolean(position.be_moved),
    });
    const movedStop = result.moved && result.sl != null && result.sl !== position.sl;
    const changed = movedStop
      || result.extreme !== position.extreme
      || (result.beMoved && !position.be_moved)
      || (result.trailActive && !position.trail_active);
    if (!changed) return position;

    const updated = db.updatePositionStops(this.db, position.id, {
      sl: movedStop ? result.sl : undefined,
      extreme: result.extreme,
      beMoved: result.beMoved ? true : undefined,
      trailActive: result.trailActive ? true : undefined,
    });
    if (movedStop) {
      const bigMove = !atrValue || Math.abs(result.sl - position.sl) >= atrValue * 0.25;
      if (result.reason === 'break-even' || bigMove) {
        this.note(`${position.side.toUpperCase()} ${position.symbol} ${result.reason}: SL ${position.sl} → ${money(result.sl * 1e6) / 1e6}`);
        this.emit('position', updated);
        this.emit('status', this.state());
      }
    }
    return updated;
  }

  /* ---------- risk controls ---------- */

  riskPolicy() {
    return normalizeRisk(this.run?.risk ?? {});
  }

  riskSummary(risk = this.riskPolicy()) {
    const parts = [
      `max ${risk.maxPositions} position${risk.maxPositions === 1 ? '' : 's'}`,
      `daily loss stop ${risk.dailyLossPct}%`,
      risk.breakEven.enabled ? `break-even at ${risk.breakEven.atr} ATR` : 'break-even off',
      risk.trailing.enabled ? `trail ${risk.trailing.atr} ATR after ${risk.trailing.startAtr} ATR` : 'trailing off',
      risk.sessions.enabled ? `session ${sessionLabel(risk.sessions)}` : 'session filter off',
    ];
    return `Risk: ${parts.join(' · ')}`;
  }

  midnight() {
    const d = new Date(this.now());
    d.setUTCHours(0, 0, 0, 0);
    return d.getTime();
  }

  unrealizedTotal() {
    const run = this.run;
    let total = 0;
    for (const p of db.openPositions(this.db)) {
      const mark = this.feed.snapshot(p.symbol, run?.timeframe ?? '1m', 2).price;
      if (mark) total += unrealizedPnl(p, mark);
    }
    return total;
  }

  dailyRisk(unrealized = null) {
    const account = db.getAccount(this.db);
    const realizedToday = db.statsSince(this.db, this.midnight()).net;
    const startOfDayBalance = money(account.balance - realizedToday) || account.initial_balance;
    const result = dailyLossHit({
      realizedToday,
      unrealized: unrealized ?? this.unrealizedTotal(),
      startOfDayBalance,
      dailyLossPct: this.riskPolicy().dailyLossPct,
    });
    return { ...result, realizedToday: money(realizedToday), startOfDayBalance };
  }

  sessionInfo() {
    const risk = this.riskPolicy();
    const open = sessionOpen(risk.sessions, new Date(this.now()));
    return { enabled: risk.sessions.enabled, open, label: sessionLabel(risk.sessions) };
  }

  /** Today's halt record, or null once UTC midnight has passed. */
  dailyHalt() {
    const raw = db.getSetting(this.db, 'daily_halt');
    if (!raw) return null;
    let halt;
    try {
      halt = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!halt || halt.day !== dayKey(new Date(this.now()))) return null;
    return halt;
  }

  clearHalt() {
    db.setSetting(this.db, 'daily_halt', '');
    this.note('Daily loss halt cleared — new entries allowed again today');
    this.emit('status', this.state());
    return this.state();
  }

  /** Stop the run and shut out new trades for the rest of the UTC day. */
  async checkDailyLimit() {
    const run = this.run;
    if (!run || run.status !== 'running') return;
    if (!(this.riskPolicy().dailyLossPct > 0)) return;
    const daily = this.dailyRisk();
    if (!daily.hit) return;

    for (const position of db.openPositions(this.db, run.id)) {
      const mark = this.feed.snapshot(position.symbol, run.timeframe, 2).price;
      await this.closePosition(position.id, 'daily loss limit', mark ?? position.entry_price);
    }
    this.run = db.updateRun(this.db, run.id, { status: 'stopped', stopped_at: this.now() });
    this.feed.setSpeed(1);
    const reason = `Daily loss limit hit: today ${money(daily.pnl)} USD of the ${money(daily.limit)} USD limit (${daily.pct}% of ${money(daily.startOfDayBalance)}). Trading stopped for the rest of the UTC day.`;
    db.setSetting(this.db, 'daily_halt', JSON.stringify({
      day: dayKey(new Date(this.now())),
      runId: run.id,
      pnl: money(daily.pnl),
      limit: money(daily.limit),
      pct: daily.pct,
      at: this.now(),
      reason,
    }));
    this.note(reason, 'warn');
    this.notify({ title: 'TickDeck: trading halted', body: reason, id: 'tickdeck-halt', priority: 'high' });
    this.emit('halt', { reason, ...daily });
    this.emit('status', this.state());
  }

  equity(price = null, position = null) {
    const account = db.getAccount(this.db);
    let unrealized = 0;
    for (const p of db.openPositions(this.db)) {
      const mark = p.id === position?.id && price != null
        ? price
        : this.feed.snapshot(p.symbol, this.run?.timeframe ?? '1m', 2).price;
      if (mark) unrealized += unrealizedPnl(p, mark);
    }
    return money(account.balance + unrealized);
  }

  snapshotEquity(force = false) {
    if (!this.run || this.run.status !== 'running') return;
    const now = Date.now();
    if (!force && now - this.lastEquityAt < 5000) return;
    this.lastEquityAt = now;
    const equity = this.equity();
    const account = db.getAccount(this.db);
    db.addEquity(this.db, { runId: this.run.id, equity, balance: account.balance });
    this.emit('equity', { ts: now, equity, balance: account.balance });
  }

  async resumeFromDb({ autoResume = true } = {}) {
    const run = db.activeRun(this.db);
    if (!run) return;
    this.run = run;
    this.executor = createExecutor({ mode: run.mode, venue: run.venue, symbol: run.symbol, log: this.log });
    this.feed.setSpeed(run.speed);
    await this.feed.subscribe(run.symbol, run.timeframe);
    this.feed.start();
    const halt = this.dailyHalt();
    if (run.status === 'running' && halt) {
      this.run = db.updateRun(this.db, run.id, { status: 'paused' });
      this.note(`Run #${run.id} restored paused: ${halt.reason}`, 'warn');
    } else if (run.status === 'running' && !autoResume) {
      this.run = db.updateRun(this.db, run.id, { status: 'paused' });
      this.note(`Run #${run.id} was running when the desk closed; auto-resume is off, so it is paused`);
    } else if (run.status === 'running') {
      this.note(`Trading resumed after restart: run #${run.id} (${run.symbol} ${run.timeframe} on ${this.executor.name})`);
      if (this.gateConfig().enabled) this.startGateTimer();
    } else {
      this.note(`Restored paused run #${run.id} from the database — send Resume to keep trading`);
    }
    this.emit('status', this.state());
  }

  /** Restart the most recent run (same symbol, strategy, params and leverage). */
  async restartLast() {
    const previous = db.lastRun(this.db);
    if (!previous) throw new Error('A previous run is required to resume — start the bot once first');
    if (this.run && ['running', 'paused'].includes(this.run.status)) return this.state();
    const state = await this.start({
      symbol: previous.symbol,
      timeframe: previous.timeframe,
      strategy: previous.strategy,
      params: previous.params,
      speed: previous.speed,
      riskPct: previous.risk_pct,
      leverage: previous.leverage,
      risk: previous.risk,
      mode: previous.requested_mode === 'paper' ? 'paper' : previous.requested_mode,
      venue: previous.venue,
    });
    this.note(`Resumed trading from run #${previous.id} (${previous.symbol} ${previous.strategy})`);
    return state;
  }

  wallet() {
    return this.state().wallet;
  }

  state() {
    const run = this.run;
    const account = db.getAccount(this.db);
    const open = db.openPositions(this.db);
    const price = run ? this.feed.snapshot(run.symbol, run.timeframe, 2).price : null;
    let unrealized = 0;
    const withMarks = open.map((p) => {
      const mark = p.symbol === run?.symbol ? price : this.feed.snapshot(p.symbol, run?.timeframe ?? '1m', 2).price;
      const pnl = mark ? unrealizedPnl(p, mark) : 0;
      unrealized += pnl;
      return { ...p, mark, unrealized: money(pnl) };
    });
    const midnight = this.midnight();
    const realizedToday = db.statsSince(this.db, midnight).net;
    const wallet = walletSnapshot({
      balance: account.balance,
      initialBalance: account.initial_balance,
      positions: withMarks,
      realizedToday,
      maxLeverage: MAX_LEVERAGE,
    });
    return {
      run,
      lastRun: db.lastRun(this.db),
      executor: this.executor
        ? {
          mode: this.executor.mode,
          id: this.executor.id,
          name: this.executor.name,
          live: Boolean(this.executor.live),
          note: this.executor.downgradeReason ?? null,
        }
        : null,
      gate: { ...this.gateConfig(), last: this.lastGate },
      target: targetState(this.db, {
        now: this.now(),
        equity: account.balance + unrealized,
        balance: account.balance,
        config: this.targetConfig(),
        riskPct: run?.risk_pct ?? 1,
      }),
      account: {
        currency: account.currency,
        balance: money(account.balance),
        initialBalance: money(account.initial_balance),
        equity: money(account.balance + unrealized),
        unrealized: money(unrealized),
        net: money(account.balance - account.initial_balance),
      },
      wallet,
      openPositions: withMarks,
      stats: db.positionStats(this.db),
      risk: this.riskPolicy(),
      scanPlans: this.scanPlanList(),
      halted: this.dailyHalt(),
      session: this.sessionInfo(),
      daily: (() => {
        const d = this.dailyRisk(unrealized);
        return {
          pnl: money(d.pnl),
          limit: money(d.limit),
          usedPct: Math.round(d.usedPct * 10) / 10,
          pct: d.pct,
          startOfDayBalance: money(d.startOfDayBalance),
        };
      })(),
      feed: {
        speed: this.feed.speed,
        simNow: this.feed.simNow,
        source: run ? this.feed.sourceOf(run.symbol) : null,
      },
    };
  }
}
