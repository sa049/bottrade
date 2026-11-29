import { logSearch, readPatternDocs, refreshPatternIndex } from '../db.js';
import { sessionOf } from './patterns.js';

/**
 * Ranked search over the trades this desk has stored. The index is the local
 * pattern_docs table, so a query touches one indexed read, and a query that
 * finds nothing is logged rather than forgotten.
 */

const FILTERS = new Set(['symbol', 'side', 'strategy', 'session', 'outcome', 'reason']);

const SYNONYMS = {
  buy: 'long', buys: 'long', longs: 'long',
  sell: 'short', sells: 'short', shorts: 'short',
  win: 'win', wins: 'win', won: 'win', profit: 'win', profits: 'win', gained: 'win',
  loss: 'loss', losses: 'loss', lose: 'loss', lost: 'loss', losing: 'loss', red: 'loss',
  stopped: 'stop', stoploss: 'stop', sl: 'stop',
  tp: 'profit', target: 'profit',
};

/** Fields are weighted the way a trader reads a hit: symbol, then side, then the rest. */
const WEIGHTED = [
  ['symbol', 3],
  ['side', 2],
  ['strategy', 2],
  ['session', 1.5],
  ['sessionLabel', 1.5],
  ['reason', 1],
  ['outcome', 1],
];

export function parseQuery(raw) {
  const filters = {};
  const terms = [];
  for (const chunk of String(raw ?? '').toLowerCase().split(/\s+/).filter(Boolean)) {
    const [head, ...rest] = chunk.split(':');
    if (rest.length && FILTERS.has(head)) {
      filters[head] = rest.join(':');
      continue;
    }
    const word = chunk.replace(/[^a-z0-9_.-]/g, '');
    if (word) terms.push(SYNONYMS[word] ?? word);
  }
  return { terms, filters };
}

function docOf(row) {
  const session = sessionOf(row.opened_at);
  return {
    id: row.doc_id,
    symbol: row.symbol,
    side: row.side,
    strategy: row.strategy || 'unrecorded',
    session: session.key,
    sessionLabel: session.label,
    reason: row.close_reason || 'unrecorded',
    outcome: row.pnl > 0 ? 'win' : 'loss',
    pnl: row.pnl,
    openedAt: row.opened_at,
    closedAt: row.closed_at,
  };
}

function passes(doc, filters) {
  return Object.entries(filters).every(([field, value]) => {
    if (field === 'outcome') return doc.outcome === value;
    if (field === 'session') return doc.session === value || doc.sessionLabel.toLowerCase().includes(value);
    if (field === 'symbol' || field === 'strategy' || field === 'reason') {
      return String(doc[field]).toLowerCase().includes(value);
    }
    return String(doc[field]).toLowerCase() === value;
  });
}

/** A term matches at most one field, so "btc" cannot compound across labels. */
function scoreDoc(doc, terms) {
  let score = 0;
  const matched = [];
  for (const term of terms) {
    let best = 0;
    for (const [field, weight] of WEIGHTED) {
      const value = String(doc[field] ?? '').toLowerCase();
      const hit = value === term ? 1 : value.startsWith(term) ? 0.7 : value.includes(term) ? 0.4 : 0;
      if (weight * hit > best) best = weight * hit;
    }
    if (best) {
      score += best;
      matched.push(term);
    }
  }
  return { score: Math.round(score * 100) / 100, matched };
}

export function searchTrades(database, raw, { limit = 20, log = true, now = Date.now() } = {}) {
  const started = process.hrtime.bigint();
  refreshPatternIndex(database);
  const { terms, filters } = parseQuery(raw);
  const docs = readPatternDocs(database, 5000).map(docOf);

  const hits = [];
  for (const doc of docs) {
    if (!passes(doc, filters)) continue;
    const { score, matched } = terms.length ? scoreDoc(doc, terms) : { score: 1, matched: [] };
    // Every term has to match something: "btc win" must not return BTC losses.
    if (terms.length && matched.length < terms.length) continue;
    hits.push({ ...doc, score, matched });
  }
  hits.sort((a, b) => b.score - a.score || b.closedAt - a.closedAt);

  const query = String(raw ?? '');
  if (log && query.trim()) logSearch(database, { query, hits: hits.length, at: now });
  return {
    query,
    terms,
    filters,
    indexed: docs.length,
    total: hits.length,
    hits: hits.slice(0, Math.max(1, Math.min(Number(limit) || 20, 200))),
    tookMs: Math.round((Number(process.hrtime.bigint() - started) / 1e6) * 100) / 100,
    zeroResult: hits.length === 0,
  };
}
