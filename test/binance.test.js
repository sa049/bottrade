import test from 'node:test';
import assert from 'node:assert/strict';
import { mapKline, sign, signedQuery } from '../src/market/binance.js';

const SECRET = 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j';
const QUERY = 'symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559';

test('signature matches the Binance documentation vector', () => {
  assert.equal(sign(QUERY, SECRET), 'c8db56825ae71d6d79447849e617115f4a920fa2acdcab2b053c4b2838bd6b71');
});

test('signedQuery encodes parameters and appends the signature', () => {
  const query = signedQuery({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.001, timestamp: 1700000000000 }, SECRET);
  assert.match(query, /^symbol=BTCUSDT&side=BUY&type=MARKET&quantity=0.001&timestamp=1700000000000&signature=[0-9a-f]{64}$/);
  const signed = query.split('&signature=')[1];
  assert.equal(signed, sign(query.split('&signature=')[0], SECRET));
});

test('signedQuery drops empty values and encodes symbols', () => {
  const query = signedQuery({ symbol: 'BTC/USDT', newClientOrderId: undefined, timestamp: 1 }, 'secret');
  assert.ok(query.startsWith('symbol=BTC%2FUSDT&timestamp=1&signature='));
});

test('kline rows map to candles with numeric fields', () => {
  const candle = mapKline([1499827319559, '0.00000701', '0.00000702', '0.00000700', '0.00000701', '100', 1499827379999]);
  assert.deepEqual(candle, {
    openTime: 1499827319559,
    open: 0.00000701,
    high: 0.00000702,
    low: 0.000007,
    close: 0.00000701,
    volume: 100,
    closeTime: 1499827379999,
    source: 'binance',
  });
});
