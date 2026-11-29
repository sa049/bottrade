import { MAX_LEVERAGE, quoteToUsd } from '../config.js';

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const ratio = (n) => Math.round((Number(n) || 0) * 10_000) / 10_000;

/**
 * Futures-style wallet view over the paper account. Positions must carry
 * `mark` and `unrealized` (the bot adds both when it builds its state).
 */
export function walletSnapshot({
  balance,
  initialBalance = balance,
  positions = [],
  realizedToday = 0,
  maxLeverage = MAX_LEVERAGE,
}) {
  let unrealized = 0;
  let usedMargin = 0;
  let exposure = 0;
  let highestLeverage = 1;

  const lines = positions.map((p) => {
    const leverage = Math.max(1, Number(p.leverage) || 1);
    const notional = Math.abs((p.qty || 0) * (p.entry_price || 0) * quoteToUsd(p.symbol, p.entry_price));
    const margin = notional / leverage;
    const open = p.unrealized ?? 0;
    unrealized += open;
    usedMargin += margin;
    exposure += notional;
    highestLeverage = Math.max(highestLeverage, leverage);
    return {
      ...p,
      leverage,
      notional: money(notional),
      margin: money(margin),
      unrealized: money(open),
    };
  });

  const equity = balance + unrealized;
  const freeMargin = Math.max(0, equity - usedMargin);
  const marginLevel = usedMargin > 0 ? ratio(equity / usedMargin) : null;

  return {
    currency: 'USD',
    balance: money(balance),
    initialBalance: money(initialBalance),
    equity: money(equity),
    unrealized: money(unrealized),
    realizedToday: money(realizedToday),
    dayPnl: money(realizedToday + unrealized),
    usedMargin: money(usedMargin),
    freeMargin: money(freeMargin),
    exposure: money(exposure),
    marginLevel,
    maxLeverage,
    effectiveLeverage: equity > 0 ? ratio(exposure / equity) : 0,
    highestLeverage,
    buyingPower: money(freeMargin * maxLeverage),
    positions: lines,
  };
}
