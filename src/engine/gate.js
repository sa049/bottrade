import { GATE_DEFAULTS } from '../config.js';

/**
 * The confidence gate. A scan idea with a confidence at or above the
 * threshold is executed without asking; everything else is recorded with the
 * reason it was passed over, so "it should buy at 70%" is auditable rather
 * than a claim.
 */
/**
 * Coerce a setting without ever letting a malformed value through: a threshold
 * of "70%" or a blank field must fall back to the default, because NaN would
 * make every comparison false and the gate would accept every signal.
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

export function normalizeGate(input = {}) {
  const threshold = Math.max(50, Math.min(finiteNumber(input.threshold, GATE_DEFAULTS.threshold), 99));
  const maxPerScan = Math.max(1, Math.min(Math.round(finiteNumber(input.maxPerScan, GATE_DEFAULTS.maxPerScan)), 10));
  return {
    enabled: flag(input.enabled, GATE_DEFAULTS.enabled),
    threshold,
    maxPerScan,
    timeframe: input.timeframe || GATE_DEFAULTS.timeframe,
  };
}

function context(idea, threshold) {
  const confidence = Number(idea?.confidence);
  return {
    symbol: idea?.symbol ?? null,
    side: idea?.side === 'long' || idea?.side === 'short' ? idea.side : null,
    confidence: Number.isFinite(confidence) ? confidence : null,
    threshold,
    venue: idea?.venue ?? null,
  };
}

/**
 * Return one decision per idea plus the accepted subset (highest confidence
 * first, capped per scan). Accepted decisions keep their idea for execution.
 */
export function evaluateGate(ideas = [], config = {}) {
  const gate = normalizeGate(config);
  const decisions = ideas.map((idea) => {
    const base = context(idea, gate.threshold);
    const reject = (reason) => ({ ...base, accepted: false, reason, idea });
    if (!idea?.symbol) return reject('no symbol');
    if (idea.error) return reject(`scan error: ${idea.error}`);
    if (!gate.enabled) return reject('gate is switched off');
    if (!base.side) return reject(`no tradeable side (${idea.direction ?? 'no call'})`);
    if (idea.tradeable === false) return reject('scan marked it not tradeable');
    if (base.confidence == null) return reject('no confidence figure');
    if (base.confidence < gate.threshold) return reject(`${base.confidence}% is below the ${gate.threshold}% threshold`);
    return { ...base, accepted: true, reason: `${base.confidence}% meets the ${gate.threshold}% threshold`, idea };
  });

  const ranked = decisions.filter((d) => d.accepted).sort((a, b) => b.confidence - a.confidence);
  const keep = new Set(ranked.slice(0, gate.maxPerScan).map((d) => d.symbol));
  for (const d of ranked) {
    if (keep.has(d.symbol)) continue;
    d.accepted = false;
    d.reason = `beyond the ${gate.maxPerScan}-signal cap for one scan`;
  }
  return { gate, decisions, accepted: decisions.filter((d) => d.accepted).sort((a, b) => b.confidence - a.confidence) };
}

export function gateSummary(result) {
  const accepted = result.accepted.length;
  return {
    scanned: result.decisions.length,
    accepted,
    rejected: result.decisions.length - accepted,
    threshold: result.gate.threshold,
  };
}
