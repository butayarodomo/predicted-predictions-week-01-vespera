import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import { classifyTheme, contractSymbol, estimateBuyVwap, estimateSellVwap } from '../src/marketData.ts';
import { computeMaxDrawdown, computeMppm, DEFAULT_DAILY_RF } from '../src/mppm.ts';
import {
  applyCrossStrikeMonotonicity,
  estimateFairProbability,
  estimateTakerFeePerShare,
  floorQty,
  formatPrice,
  roundPriceToTick,
} from '../src/probability.ts';
import { buildPortfolioAllocations, evaluateRiskState } from '../src/riskManager.ts';
import { StateStore } from '../src/stateStore.ts';
import { buildExitPlans, passesMultiSignalGate, selectBuyExecution } from '../src/strategies.ts';
import { validateMarketSnapshot } from '../src/validator.ts';
import type { BotConfig, InstrumentMeta, MarketSnapshot, PositionRecord } from '../src/types.ts';

function makeCfg(overrides: Partial<BotConfig> = {}): BotConfig {
  process.env.DRY_RUN = '1';
  const base = loadConfig(['--dry-run']);
  delete process.env.DRY_RUN;
  return { ...base, commit8: 'abcdef12', dryRun: false, ...overrides };
}

function makeInst(symbol: string, overrides: Partial<InstrumentMeta> = {}): InstrumentMeta {
  return {
    symbol,
    eventId: 'evt_test_1',
    name: symbol,
    outcomeSide: symbol.includes('_NO.') ? 'NO' : 'YES',
    venue: 'POLYMARKET',
    assetClass: 'prediction',
    priceIncrement: 0.001,
    qtyIncrement: 0.01,
    minQty: 5,
    tradable: true,
    closeOnly: false,
    resolutionStatus: 'open',
    ...overrides,
  };
}

function makeSnap(symbol: string, overrides: Partial<MarketSnapshot> = {}): MarketSnapshot {
  const now = Date.now();
  const inst = overrides.instrument ?? makeInst(symbol);
  return {
    symbol,
    instrument: inst,
    slug: 'test-market',
    question: 'Test market question?',
    side: inst.outcomeSide,
    token: '12345',
    theme: classifyTheme(symbol, overrides.question ?? 'Test market'),
    endDateMs: now + 1.5 * 86_400_000,
    daysToEnd: 1.5,
    fetchedAtMs: now,
    volume24h: 250_000,
    volume1wk: 1_200_000,
    liquidity: 150_000,
    oneHourPriceChange: 0.002,
    oneDayPriceChange: 0.01,
    oneWeekPriceChange: 0.03,
    lastTradePrice: 0.94,
    gammaMid: 0.94,
    bestBid: 0.938,
    bestAsk: 0.944,
    mid: 0.941,
    microprice: 0.942,
    spread: 0.006,
    bids: [{ price: 0.938, size: 15_000 }, { price: 0.935, size: 20_000 }],
    asks: [{ price: 0.944, size: 12_000 }, { price: 0.946, size: 20_000 }],
    bidDepthUsd: 32_770,
    askDepthUsd: 30_248,
    topBidUsd: 14_070,
    topAskUsd: 11_328,
    imbalance: 0.58,
    realizedVol24h: 0.01,
    monotonicityAdjustment: 0,
    monotonicityNote: null,
    ...overrides,
  };
}

test('tick rounding and qty flooring strictly respect venue increments', () => {
  assert.equal(floorQty(123.459, 0.01, 5), '123.45');
  assert.equal(floorQty(4.99, 0.01, 5), null);
  assert.equal(floorQty(5, 0.01, 5), '5.00');
  assert.equal(roundPriceToTick(0.9437, 0.001, 'floor'), 0.943);
  assert.equal(roundPriceToTick(0.9437, 0.01, 'floor'), 0.94);
  assert.equal(formatPrice(0.9999, 0.001), '0.999');
  assert.equal(formatPrice(0.0001, 0.01), '0.01');
});

test('calibrated Polymarket taker fee scales with p*(1-p)', () => {
  const lowFee = estimateTakerFeePerShare(0.103);
  const favFee = estimateTakerFeePerShare(0.995);
  assert.ok(lowFee > 0.004 && lowFee < 0.0055, `lowFee=${lowFee}`);
  assert.ok(favFee > 0.0002 && favFee < 0.00035, `favFee=${favFee}`);
  assert.ok(lowFee / 0.103 > 0.04, 'tail fee % should exceed 4%');
  assert.ok(favFee / 0.995 < 0.001, 'favorite fee % should be < 0.1%');
});

test('VWAP buy & sell walk multi-level books accurately', () => {
  const buy = estimateBuyVwap([{ price: 0.90, size: 1000 }, { price: 0.93, size: 2000 }], 1500);
  assert.ok(buy.vwap > 0.90 && buy.vwap < 0.93);
  assert.equal(buy.maxFillableUsd, 900 + 1860);
  const sell = estimateSellVwap([{ price: 0.85, size: 500 }, { price: 0.82, size: 1000 }], 800);
  assert.ok(sell.vwap < 0.85 && sell.vwap > 0.82);
  assert.equal(sell.maxFillableQty, 1500);
});

test('cross-strike monotonicity boosts underpriced lower-strike BTC dip NO', () => {
  const btc35 = makeSnap('WILL_BITCOIN_DIP_TO_35000_BY_DECEMBER_31_NO.POLYMARKET', {
    question: 'Will Bitcoin dip to $35,000 by December 31, 2026?',
    mid: 0.96,
    bestBid: 0.958,
    bestAsk: 0.962,
  });
  const btc45 = makeSnap('WILL_BITCOIN_DIP_TO_45000_BY_DECEMBER_31_NO.POLYMARKET', {
    question: 'Will Bitcoin dip to $45,000 by December 31, 2026?',
    mid: 0.98,
    bestBid: 0.978,
    bestAsk: 0.982,
  });
  applyCrossStrikeMonotonicity([btc35, btc45]);
  assert.ok(btc35.monotonicityAdjustment > 0);
  assert.ok(btc45.monotonicityAdjustment < 0);
});

test('validator rejects stale, crossed, disputed, close-only, and wide-spread markets', () => {
  const cfg = makeCfg();
  const now = Date.now();
  assert.equal(validateMarketSnapshot(makeSnap('A_YES.POLYMARKET', { fetchedAtMs: now }), cfg, now).valid, true);
  assert.equal(validateMarketSnapshot(makeSnap('A_YES.POLYMARKET', { fetchedAtMs: now - 15 * 60_000 }), cfg, now).valid, false);
  assert.equal(validateMarketSnapshot(makeSnap('A_YES.POLYMARKET', { bestBid: 0.95, bestAsk: 0.94 }), cfg, now).valid, false);
  assert.equal(
    validateMarketSnapshot(makeSnap('A_YES.POLYMARKET', { instrument: makeInst('A_YES.POLYMARKET', { resolutionStatus: 'disputed' }) }), cfg, now).valid,
    false,
  );
  assert.equal(
    validateMarketSnapshot(makeSnap('A_YES.POLYMARKET', { instrument: makeInst('A_YES.POLYMARKET', { closeOnly: true }) }), cfg, now).valid,
    false,
  );
  assert.equal(validateMarketSnapshot(makeSnap('A_YES.POLYMARKET', { bestBid: 0.80, bestAsk: 0.95 }), cfg, now).valid, false);
});

test('strategy selects passive limit on spread >= 2 ticks and passes multi-signal gate', () => {
  const cfg = makeCfg();
  const now = Date.now();
  const m = makeSnap('PUTIN_OUT_BEFORE_2027_346_NO.POLYMARKET', {
    question: 'Putin out before 2027?',
    bestBid: 0.935,
    bestAsk: 0.945,
    mid: 0.94,
    microprice: 0.941,
    spread: 0.01,
    imbalance: 0.62,
  });
  const est = estimateFairProbability(m, cfg.raceEndMs, now);
  assert.equal(est.sleeve, 'carry');
  assert.ok(est.signals.includes('multi_signal_confirmation'));
  const exec = selectBuyExecution(m, est);
  assert.ok(exec !== null);
  assert.equal(exec!.mode, 'passive_limit');
  assert.equal(exec!.expectedFeePerShare, 0);
  assert.ok(exec!.limitPrice > m.bestBid && exec!.limitPrice < m.bestAsk);
  assert.equal(passesMultiSignalGate(est, cfg, exec!), true);
});

test('convex ticket requires momentum + imbalance and uses passive maker bid only', () => {
  const cfg = makeCfg();
  const now = Date.now();
  const m = makeSnap('US_X_CUBA_CEASEFIRE_DEC31_NO.POLYMARKET', {
    question: 'Cuba ceasefire NO',
    bestBid: 0.11,
    bestAsk: 0.125,
    mid: 0.1175,
    microprice: 0.119,
    spread: 0.015,
    oneHourPriceChange: 0.025,
    oneDayPriceChange: 0.06,
    imbalance: 0.68,
    volume24h: 100_000,
  });
  const est = estimateFairProbability(m, cfg.raceEndMs, now);
  assert.equal(est.sleeve, 'convex');
  const exec = selectBuyExecution(m, est);
  assert.ok(exec !== null);
  assert.equal(exec!.mode, 'passive_limit');
  assert.equal(exec!.expectedFeePerShare, 0);
});

test('risk manager enforces event, theme, single-market, daily breaker, and drawdown caps', () => {
  const cfg = makeCfg();
  const now = Date.now();
  const state = StateStore.empty(now);
  state.peakEquity = 100_000;
  state.dailyOpenEquity = 100_000;

  // Normal allocation respects caps across 3 correlated BTC contracts (theme cap = 20% = $20k)
  const btcMarkets = [1, 2, 3].map((idx) =>
    makeSnap(`WILL_BITCOIN_DIP_TO_${30 + idx * 5}000_BY_DECEMBER_31_NO.POLYMARKET`, {
      question: `Will Bitcoin dip to $${30 + idx * 5},000?`,
      instrument: makeInst(`WILL_BITCOIN_DIP_TO_${30 + idx * 5}000_BY_DECEMBER_31_NO.POLYMARKET`, { eventId: `evt_btc_${idx}` }),
      bestBid: 0.94,
      bestAsk: 0.946,
      mid: 0.943,
      microprice: 0.944,
      spread: 0.006,
    }),
  );
  const riskOk = evaluateRiskState(state, 100_000, cfg, now);
  assert.equal(riskOk.sizeScale, 1.0);
  const res = buildPortfolioAllocations(btcMarkets, 100_000, 100_000, [], [], state, riskOk, cfg, now);
  const btcTotal = res.plans.reduce((a, p) => a + p.targetNotionalUsd, 0);
  assert.ok(btcTotal <= 20_000.01, `BTC theme total=${btcTotal} exceeded 20% cap`);
  for (const p of res.plans) {
    assert.ok(p.targetNotionalUsd <= 10_000.01, `Single market=${p.targetNotionalUsd} exceeded 10% carry cap`);
    assert.ok(p.targetNotionalUsd <= 24_000.01, 'Below 25% platform cap');
  }

  // Drawdown throttle (multi-day 3.5% down from peak, -0.5% today -> 0.5x)
  state.dailyOpenEquity = 97_000;
  const riskThrottle = evaluateRiskState(state, 96_500, cfg, now);
  assert.equal(riskThrottle.sizeScale, 0.5);

  // Daily loss breaker (-2.5% today -> halted)
  state.dailyOpenEquity = 100_000;
  const riskHalted = evaluateRiskState(state, 97_400, cfg, now);
  assert.equal(riskHalted.dailyHalted, true);
  assert.equal(riskHalted.sizeScale, 0);
  const haltedRes = buildPortfolioAllocations(btcMarkets, 97_400, 97_400, [], [], state, riskHalted, cfg, now);
  assert.equal(haltedRes.plans.length, 0);
});

test('horizon rotation emits passive limit close for post-deadline 2027 positions', () => {
  const cfg = makeCfg();
  const now = Date.now();
  const state = StateStore.empty(now);
  const sym = 'WILL_THE_FED_INCREASE_INTEREST_RATES_BY_F5594735_YES.POLYMARKET';
  const m = makeSnap(sym, {
    endDateMs: Date.parse('2027-01-28T19:00:00Z'),
    daysToEnd: 29,
    bestBid: 0.87,
    bestAsk: 0.88,
    mid: 0.875,
    spread: 0.01,
  });
  const pos: PositionRecord = {
    symbol: sym,
    qty: 1000,
    qtyText: '1000.00',
    avgCost: 0.87,
    markPrice: 0.875,
    marketValue: 875,
    unrealizedPnl: 5,
    eventId: 'evt_fed_jan',
    outcomeSide: 'yes',
    resolutionStatus: 'open',
    weight: 0.00875,
  };
  const exits = buildExitPlans([pos], new Map([[sym, m]]), state, cfg, new Set());
  assert.equal(exits.length, 1);
  assert.equal(exits[0].action, 'rotate_close');
  assert.equal(exits[0].positionEffect, 'close');
  assert.equal(exits[0].mode, 'passive_limit');
  assert.ok(exits[0].limitPrice >= 0.87 && exits[0].limitPrice <= 0.88);
});

test('MPPM(gamma=10) penalizes volatile splits and hits -100 floor on ruin', () => {
  const steady = [0.01, 0.01, 0.01, 0.01].map((r) => ({ returnPct: r, rf: DEFAULT_DAILY_RF }));
  const volatile = [0.10, -0.06, 0.10, -0.08].map((r) => ({ returnPct: r, rf: DEFAULT_DAILY_RF }));
  assert.ok(computeMppm(steady, 10) > computeMppm(volatile, 10));
  assert.equal(computeMppm([{ returnPct: -1.0 }], 10), -100);
  assert.ok(Math.abs(computeMaxDrawdown([100, 110, 99, 105]) - 0.1) < 1e-9);
});

test('atomic state persistence survives save/reload roundtrip', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vespera-state-'));
  try {
    const store = new StateStore(dir);
    const st = StateStore.empty();
    st.orderSeq = 42;
    st.totalAccepted = 10;
    st.totalTagged = 10;
    st.entryThemes['FOO_YES.POLYMARKET'] = 'btc_price';
    store.save(st);
    const reloaded = store.load();
    assert.equal(reloaded.orderSeq, 42);
    assert.equal(reloaded.totalAccepted, 10);
    assert.equal(reloaded.entryThemes['FOO_YES.POLYMARKET'], 'btc_price');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('contractSymbol hashes long slugs deterministically within 64 chars', () => {
  const s = contractSymbol('a-very-long-polymarket-prediction-market-slug-exceeding-sixty-four-characters-total', 'YES', '99999');
  assert.ok(s.length <= 64);
  assert.ok(s.endsWith('_YES.POLYMARKET'));
  assert.equal(
    s,
    contractSymbol('a-very-long-polymarket-prediction-market-slug-exceeding-sixty-four-characters-total', 'YES', '99999'),
  );
});
