import { getSymbol } from '../config.js';
import * as binance from '../market/binance.js';
import * as bybit from '../platforms/bybit.js';
import * as exness from '../platforms/exness.js';
import * as oanda from '../platforms/oanda.js';
import { venueFor } from '../platforms/index.js';

/**
 * Execution adapters. All expose the same methods; the bot writes the
 * position row itself, so a venue outage can never lose the trade record.
 *
 * paper   — internal fills
 * binance — spot crypto on the Binance testnet
 * bybit   — USDT perps (demo book when BYBIT_TESTNET=1)
 * exness  — forex and shares through the MT5 bridge
 * oanda   — forex and metals (practice by default)
 */
export class PaperExecutor {
  constructor(reason = null) {
    this.mode = 'paper';
    this.id = 'paper';
    this.name = 'Paper';
    this.live = false;
    if (reason) this.downgradeReason = reason;
  }

  supports() {
    return true;
  }

  async place() {
    return { brokerOrderId: null };
  }

  async close() {
    return { brokerOrderId: null };
  }

  async status() {
    return { mode: 'paper', id: this.id, ok: true, label: 'Paper account', ...(this.downgradeReason ? { note: this.downgradeReason } : {}) };
  }
}

export class TestnetExecutor {
  constructor({ apiKey, apiSecret, log = () => {} }) {
    this.mode = 'testnet';
    this.id = 'binance';
    this.name = 'Binance testnet';
    this.live = true;
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.log = log;
  }

  supports(symbol) {
    return getSymbol(symbol).market === 'crypto';
  }

  async place({ symbol, side, qty }) {
    const meta = getSymbol(symbol);
    const order = await binance.testnetOrder({
      apiKey: this.apiKey,
      apiSecret: this.apiSecret,
      symbol: meta.binance,
      side: side === 'long' ? 'BUY' : 'SELL',
      quantity: qty,
    });
    return { brokerOrderId: String(order.orderId), fillPrice: Number(order.fills?.[0]?.price ?? order.price) || null };
  }

  async close({ symbol, side, qty }) {
    return this.place({ symbol, side: side === 'long' ? 'short' : 'long', qty });
  }

  async status() {
    try {
      const account = await binance.testnetAccount({ apiKey: this.apiKey, apiSecret: this.apiSecret });
      const usdt = account.balances?.find((b) => b.asset === 'USDT');
      return { mode: 'testnet', id: this.id, ok: true, label: 'Binance testnet', balance: usdt ? Number(usdt.free) : null };
    } catch (err) {
      return { mode: 'testnet', id: this.id, ok: false, label: 'Binance testnet', error: err.message };
    }
  }
}

export class BybitExecutor {
  constructor({ env = process.env } = {}) {
    this.mode = 'live';
    this.id = 'bybit';
    this.name = env.BYBIT_TESTNET === '1' ? 'Bybit demo' : 'Bybit';
    this.live = true;
    this.env = env;
  }

  supports(symbol) {
    return getSymbol(symbol).market === 'crypto';
  }

  async place({ symbol, side, qty, sl, tp }) {
    return bybit.order({ symbol, side, qty, sl, tp }, { env: this.env });
  }

  async close({ symbol, side, qty, brokerOrderId }) {
    if (!brokerOrderId) throw new Error('Bybit close needs the order id returned when the position opened');
    return bybit.order({ symbol, side: side === 'long' ? 'short' : 'long', qty, reduceOnly: true }, { env: this.env });
  }

  async status() {
    try {
      const account = await bybit.account({ env: this.env });
      return { mode: 'live', id: this.id, ok: true, label: this.name, balance: account.balance };
    } catch (err) {
      return { mode: 'live', id: this.id, ok: false, label: this.name, error: err.message };
    }
  }
}

export class ExnessExecutor {
  constructor({ env = process.env } = {}) {
    this.mode = 'live';
    this.id = 'exness';
    this.name = 'Exness (MT5)';
    this.live = true;
    this.env = env;
  }

  supports(symbol) {
    return ['forex', 'stock'].includes(getSymbol(symbol).market);
  }

  async place({ symbol, side, qty, sl, tp }) {
    return exness.order({ symbol, side, qty, sl, tp }, this.env);
  }

  async close({ symbol, qty, brokerOrderId }) {
    return exness.close({ symbol, brokerOrderId, qty }, this.env);
  }

  async status() {
    try {
      const account = await exness.account(this.env);
      return { mode: 'live', id: this.id, ok: true, label: this.name, balance: account.balance, currency: account.currency };
    } catch (err) {
      return { mode: 'live', id: this.id, ok: false, label: this.name, error: err.message };
    }
  }
}

export class OandaExecutor {
  constructor({ env = process.env } = {}) {
    this.mode = 'live';
    this.id = 'oanda';
    this.name = env.OANDA_ENV === 'live' ? 'OANDA live' : 'OANDA practice';
    this.live = true;
    this.env = env;
  }

  supports(symbol) {
    return getSymbol(symbol).market === 'forex';
  }

  async place({ symbol, side, qty, sl, tp }) {
    return oanda.order({ symbol, side, qty, sl, tp }, { env: this.env });
  }

  async close({ symbol, side, qty, brokerOrderId }) {
    return oanda.order({ symbol, side: side === 'long' ? 'short' : 'long', qty, reduceOnly: true }, { env: this.env });
  }

  async status() {
    try {
      const account = await oanda.account({ env: this.env });
      return { mode: 'live', id: this.id, ok: true, label: this.name, balance: account.balance, currency: account.currency };
    } catch (err) {
      return { mode: 'live', id: this.id, ok: false, label: this.name, error: err.message };
    }
  }
}

function buildVenue(id, env, log) {
  if (id === 'binance') {
    if (!env.BINANCE_TESTNET_API_KEY || !env.BINANCE_TESTNET_API_SECRET) {
      return new PaperExecutor('Binance needs BINANCE_TESTNET_API_KEY and BINANCE_TESTNET_API_SECRET — filled on the paper desk instead');
    }
    return new TestnetExecutor({ apiKey: env.BINANCE_TESTNET_API_KEY, apiSecret: env.BINANCE_TESTNET_API_SECRET, log });
  }
  if (id === 'bybit') {
    if (!bybit.configured(env)) return new PaperExecutor('Bybit needs BYBIT_API_KEY and BYBIT_API_SECRET — filled on the paper desk instead');
    return new BybitExecutor({ env });
  }
  if (id === 'exness') {
    if (!exness.configured(env)) return new PaperExecutor('Exness needs its MT5 bridge (EXNESS_BRIDGE_URL, EXNESS_BRIDGE_TOKEN) — filled on the paper desk instead');
    return new ExnessExecutor({ env });
  }
  if (id === 'oanda') {
    if (!oanda.configured(env)) return new PaperExecutor('OANDA needs OANDA_API_TOKEN and OANDA_ACCOUNT_ID — filled on the paper desk instead');
    return new OandaExecutor({ env });
  }
  return new PaperExecutor(`Unknown venue ${id} — filled on the paper desk instead`);
}

/**
 * Pick the executor for a run. A live run names its venue, or inherits the
 * symbol's market default; anything unconfigured or unsupported degrades to
 * paper with a reason the dashboard and the trade log both show.
 */
export function createExecutor({ mode = 'paper', venue = null, symbol = null, env = process.env, log = () => {} } = {}) {
  if (mode !== 'testnet' && mode !== 'live') return new PaperExecutor();
  const target = venue || (symbol ? venueFor(symbol, env) : null);
  if (!target || target === 'paper') return new PaperExecutor();
  const executor = buildVenue(target, env, log);
  if (executor.live === false) return executor;
  if (symbol && !executor.supports(symbol)) {
    return new PaperExecutor(`${executor.name} does not trade ${symbol} — filled on the paper desk instead`);
  }
  return executor;
}
