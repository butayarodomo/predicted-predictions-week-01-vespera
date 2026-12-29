import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateBuyVwap, contractSymbol } from '../src/marketData.ts';
import { estimateFairProbability, floorQty, selectPredictionAllocations } from '../src/strategy.ts';

test('floorQty strictly obeys 0.01 increment (prevents HTTP 422)', () => {
  assert.equal(floorQty(123.459, 0.01), '123.45');
  assert.equal(floorQty(0.005, 0.01), null);
  assert.equal(floorQty(50, 0.01), '50.00');
});

test('estimateBuyVwap computes realistic multi-level book slippage', () => {
  const res = estimateBuyVwap([{ price: 0.90, size: 1000 }, { price: 0.93, size: 2000 }], 1500);
  assert.ok(res.vwap > 0.90 && res.vwap < 0.93);
  assert.equal(res.maxFillableUsd, 900 + 1860);
});

test('Bayesian convergence selects liquid near-expiry favorites and respects 12% cap', () => {
  const cand = {
    symbol: contractSymbol('fed-rate-hold-jan', 'YES', '12345'),
    slug: 'fed-rate-hold-jan',
    question: 'Fed rate hold?',
    side: 'YES' as const,
    token: '12345',
    endDateMs: Date.now() + 3 * 86400_000,
    daysToEnd: 3,
    volume24h: 500000,
    liquidity: 400000,
    oneHourPriceChange: 0.005,
    oneDayPriceChange: 0.01,
    gammaMid: 0.91,
    bestBid: 0.90,
    bestAsk: 0.91,
    spread: 0.01,
    asks: [{ price: 0.91, size: 250000 }],
    bids: [{ price: 0.90, size: 300000 }],
    askDepthUsd: 227500,
    bidDepthUsd: 270000,
    imbalance: 0.54,
  };
  const est = estimateFairProbability(cand);
  assert.equal(est.sleeve, 'convergence');
  assert.ok(est.fairProb > cand.bestAsk + 0.015);
  const allocs = selectPredictionAllocations([cand], 100000, 100000, new Set());
  assert.equal(allocs.length, 1);
  assert.ok(allocs[0].targetNotionalUsd <= 12000.01);
});
