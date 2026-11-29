import test from 'node:test';
import assert from 'node:assert/strict';
import { walletSnapshot } from '../src/engine/wallet.js';

const position = {
  id: 1,
  symbol: 'BTCUSDT',
  side: 'long',
  qty: 0.1,
  entry_price: 50_000,
  leverage: 5,
  unrealized: 50,
};

test('walletSnapshot derives margin, free margin and margin level', () => {
  const wallet = walletSnapshot({
    balance: 10_000,
    initialBalance: 10_000,
    positions: [position],
    realizedToday: 20,
  });
  assert.equal(wallet.balance, 10_000);
  assert.equal(wallet.unrealized, 50);
  assert.equal(wallet.equity, 10_050);
  assert.equal(wallet.usedMargin, 1_000);
  assert.equal(wallet.freeMargin, 9_050);
  assert.equal(wallet.marginLevel, 10.05);
  assert.equal(wallet.exposure, 5_000);
  assert.equal(wallet.effectiveLeverage, 0.4975);
  assert.equal(wallet.highestLeverage, 5);
  assert.equal(wallet.buyingPower, 45_250);
  assert.equal(wallet.dayPnl, 70);
  assert.equal(wallet.positions[0].margin, 1_000);
  assert.equal(wallet.positions[0].notional, 5_000);
});

test('walletSnapshot is flat-safe', () => {
  const wallet = walletSnapshot({ balance: 9_500, initialBalance: 10_000, positions: [] });
  assert.equal(wallet.equity, 9_500);
  assert.equal(wallet.usedMargin, 0);
  assert.equal(wallet.freeMargin, 9_500);
  assert.equal(wallet.marginLevel, null);
  assert.equal(wallet.exposure, 0);
  assert.deepEqual(wallet.positions, []);
});
