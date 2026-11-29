/**
 * Risk policy for a run: break-even and trailing stops, a daily loss limit,
 * concurrent position caps and a trading-session filter.
 *
 * Everything here is a pure function of numbers and dates so the rules can be
 * pinned by tests; the bot only persists the results.
 */

export const RISK_DEFAULTS = {
  maxPositions: 1,
  dailyLossPct: 3,
  breakEven: { enabled: true, atr: 1 },
  trailing: { enabled: true, startAtr: 1.5, atr: 1.2 },
  sessions: { enabled: false, startHour: 0, endHour: 24, days: [1, 2, 3, 4, 5, 6, 7] },
};

const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

const days = (value, fallback) => {
  if (!Array.isArray(value)) return fallback;
  const kept = [...new Set(value.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))].sort();
  return kept.length ? kept : fallback;
};

/** Clamp a policy coming from the API, the CLI or an old run row. */
export function normalizeRisk(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const be = src.breakEven && typeof src.breakEven === 'object' ? src.breakEven : {};
  const trail = src.trailing && typeof src.trailing === 'object' ? src.trailing : {};
  const sessions = src.sessions && typeof src.sessions === 'object' ? src.sessions : {};
  return {
    maxPositions: Math.round(clamp(src.maxPositions, 1, 4, RISK_DEFAULTS.maxPositions)),
    dailyLossPct: clamp(src.dailyLossPct, 0, 20, RISK_DEFAULTS.dailyLossPct),
    breakEven: {
      enabled: be.enabled ?? RISK_DEFAULTS.breakEven.enabled,
      atr: clamp(be.atr, 0.1, 5, RISK_DEFAULTS.breakEven.atr),
    },
    trailing: {
      enabled: trail.enabled ?? RISK_DEFAULTS.trailing.enabled,
      startAtr: clamp(trail.startAtr, 0.1, 10, RISK_DEFAULTS.trailing.startAtr),
      atr: clamp(trail.atr, 0.1, 10, RISK_DEFAULTS.trailing.atr),
    },
    sessions: {
      enabled: Boolean(sessions.enabled),
      startHour: Math.round(clamp(sessions.startHour, 0, 23, RISK_DEFAULTS.sessions.startHour)),
      endHour: Math.round(clamp(sessions.endHour, 1, 24, RISK_DEFAULTS.sessions.endHour)),
      days: days(sessions.days, RISK_DEFAULTS.sessions.days),
    },
  };
}

/** UTC weekday as ISO 1 (Mon) … 7 (Sun). */
const isoWeekday = (date) => {
  const day = date.getUTCDay();
  return day === 0 ? 7 : day;
};

/**
 * Is a new entry allowed now? An hour window may wrap midnight (22 → 6).
 * `startHour === endHour` means all day.
 */
export function sessionOpen(sessions, date = new Date()) {
  const cfg = sessions ?? RISK_DEFAULTS.sessions;
  if (!cfg.enabled) return true;
  if (!(cfg.days ?? []).includes(isoWeekday(date))) return false;
  const hour = date.getUTCHours();
  const start = Number(cfg.startHour);
  const end = Number(cfg.endHour);
  if (start === end) return true;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

export function sessionLabel(sessions) {
  const cfg = sessions ?? RISK_DEFAULTS.sessions;
  if (!cfg.enabled) return 'any hour';
  const pad = (n) => String(n).padStart(2, '0');
  const names = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const list = (cfg.days ?? []).map((d) => names[d - 1]).join(' ');
  return `${pad(cfg.startHour)}:00–${pad(cfg.endHour % 24 || 24)}:00 UTC · ${list}`;
}

/**
 * Advance a position's stop for the current price: move to break-even after
 * `breakEven.atr` ATR of profit, then trail `trailing.atr` ATR behind the best
 * price once `trailing.startAtr` ATR is reached. A stop only ever tightens and
 * never crosses the current price.
 */
export function manageStop({ side, entry, sl, extreme, price, atrValue, risk, beMoved = false }) {
  const out = {
    sl: Number.isFinite(sl) ? sl : null,
    extreme: Number.isFinite(extreme) ? extreme : entry,
    beMoved: Boolean(beMoved),
    trailActive: false,
    moved: false,
    reason: null,
  };
  const long = side === 'long';
  if (long !== true && side !== 'short') return out;
  if (!Number.isFinite(price) || !Number.isFinite(entry)) return out;

  const atrOk = Number.isFinite(atrValue) && atrValue > 0;
  out.extreme = long ? Math.max(out.extreme ?? entry, price) : Math.min(out.extreme ?? entry, price);
  const profit = long ? price - entry : entry - price;
  const best = long ? out.extreme - entry : entry - out.extreme;

  const better = (target) => {
    if (!Number.isFinite(target)) return false;
    if (long) return (out.sl == null || target > out.sl + 1e-12) && target < price;
    return (out.sl == null || target < out.sl - 1e-12) && target > price;
  };

  const be = risk?.breakEven ?? RISK_DEFAULTS.breakEven;
  if (be.enabled && !out.beMoved && atrOk && profit >= be.atr * atrValue) {
    out.beMoved = true;
    if (better(entry)) {
      out.sl = entry;
      out.moved = true;
      out.reason = 'break-even';
    }
  }

  const trail = risk?.trailing ?? RISK_DEFAULTS.trailing;
  if (trail.enabled && atrOk && best >= trail.startAtr * atrValue) {
    out.trailActive = true;
    const target = long ? out.extreme - trail.atr * atrValue : out.extreme + trail.atr * atrValue;
    if (better(target)) {
      out.sl = target;
      out.moved = true;
      out.reason = 'trailing stop';
    }
  }

  return out;
}

/**
 * Daily loss limit: hit when realised plus floating P/L for today reaches
 * `-dailyLossPct %` of the balance the day started with.
 */
export function dailyLossHit({ realizedToday = 0, unrealized = 0, startOfDayBalance = 0, dailyLossPct = 0 }) {
  const pct = Number(dailyLossPct);
  const base = Number(startOfDayBalance);
  const pnl = Number(realizedToday) + Number(unrealized);
  const limit = pct > 0 && base > 0 ? (base * pct) / 100 : 0;
  const hit = limit > 0 && pnl <= -limit + 1e-9;
  return {
    hit,
    pnl,
    limit,
    pct,
    usedPct: limit > 0 ? Math.min(100, Math.max(0, (-pnl / limit) * 100)) : 0,
  };
}

/** UTC day key, used to remember a daily halt across restarts. */
export function dayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}
