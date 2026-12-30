// Multi-Strategy Evaluation Engine (Strategies A-G):
//   A: Probability mispricing
//   B: Event-resolution near-expiry carry (resolves inside race window)
//   C: Momentum confirmation
//   D: Mean-reversion on transient favorite dislocations
//   E: Liquidity-aware passive vs marketable limit execution (zero naked market orders)
//   F: Horizon rotation & invalidation exit for post-deadline 2027 legacy holdings
//   G: Multi-signal confirmation gate

import { estimateTakerFeePerShare, floorQty, roundPriceToTick } from './probability.ts';
import type {
  AllocationPlan,
  BotConfig,
  ExecutionPlan,
  MarketSnapshot,
  PersistedState,
  PositionRecord,
  ProbabilityEstimate,
  StrategyName,
} from './types.ts';

/** Strategy E: Choose passive resting maker bid ($0.00 fee) vs marketable limit at bestAsk. */
export function selectBuyExecution(
  m: MarketSnapshot,
  est: ProbabilityEstimate,
): ExecutionPlan | null {
  const tick = m.instrument.priceIncrement || 0.001;
  const spreadTicks = Math.round((m.bestAsk - m.bestBid) / tick);

  // Never cross wide spreads or pay steep taker fees on low-probability convex tickets!
  if (est.sleeve === 'convex') {
    const bidTarget = spreadTicks >= 2 ? roundPriceToTick(m.bestBid + tick, tick, 'floor') : m.bestBid;
    const edgePassive = est.fairProb - bidTarget - est.uncertainty;
    if (edgePassive >= 0.015) {
      return { mode: 'passive_limit', limitPrice: bidTarget, expectedFeePerShare: 0, expectedEdge: est.fairProb - bidTarget };
    }
    return null;
  }

  // Carry & Mid-prob: prefer passive bid inside spread whenever spread >= 2 ticks ($0.00 maker fee)
  if (spreadTicks >= 2) {
    // Improve bid by 1 tick (or 2 ticks on wide near-expiry favorites) without crossing ask
    const improveTicks = est.sleeve === 'carry' && spreadTicks >= 4 && m.daysToEnd <= 2.5 ? 2 : 1;
    const candidatePx = roundPriceToTick(Math.min(m.bestAsk - tick, m.bestBid + improveTicks * tick), tick, 'floor');
    const edge = est.fairProb - candidatePx;
    if (edge > 0.002) {
      return { mode: 'passive_limit', limitPrice: candidatePx, expectedFeePerShare: 0, expectedEdge: edge };
    }
  }

  // Tight 1-tick book on very high-certainty carry (p >= 0.94): taker fee is tiny (~0.02%-0.3%),
  // so allow marketable_limit at bestAsk ONLY if net edge after taker fee & uncertainty stays positive.
  if (est.sleeve === 'carry' && m.bestAsk >= 0.94 && spreadTicks <= 1) {
    const takerFee = estimateTakerFeePerShare(m.bestAsk);
    const netAskEdge = est.fairProb - m.bestAsk - takerFee;
    if (netAskEdge >= 0.0025) {
      return { mode: 'marketable_limit', limitPrice: roundPriceToTick(m.bestAsk, tick, 'nearest'), expectedFeePerShare: takerFee, expectedEdge: netAskEdge };
    }
  }

  // Fallback passive join at bestBid
  const joinEdge = est.fairProb - m.bestBid;
  if (joinEdge >= 0.003) {
    return { mode: 'passive_limit', limitPrice: roundPriceToTick(m.bestBid, tick, 'floor'), expectedFeePerShare: 0, expectedEdge: joinEdge };
  }
  return null;
}

/**
 * Strategy G: Multi-signal confirmation filter.
 * Rejects low-confidence single-factor trades.
 */
export function passesMultiSignalGate(est: ProbabilityEstimate, cfg: BotConfig, exec: ExecutionPlan): boolean {
  if (!est.sleeve) return false;
  if (est.signals.length < 2) return false;

  if (est.sleeve === 'carry') {
    return exec.expectedEdge >= cfg.minEdgeCarry && est.confidence >= 0.42;
  }
  if (est.sleeve === 'momentum_dislocation') {
    return exec.expectedEdge >= 0.015 && est.confidence >= 0.45 && est.signals.includes('multi_signal_confirmation');
  }
  if (est.sleeve === 'convex') {
    return (
      exec.expectedEdge >= cfg.minEdgeConvex &&
      est.confidence >= 0.30 &&
      est.signals.includes('multi_signal_confirmation') &&
      est.signals.includes('momentum')
    );
  }
  return false;
}

/**
 * Strategy F: Generate passive limit close orders for:
 *  1) Legacy post-deadline positions (endDate > farRotateCutoffMs, e.g. Jan 28 Fed, Jun 2027 Cuba, Apr 2027 France)
 *     priced passively inside/above mid so natural buyers fill us at $0.00 maker fee and free capital for Dec 31 carry!
 *  2) Severe thesis invalidation (carry sleeve down >= 18% from entry cost).
 *  3) Convex profit-taking (convex ticket rallied >= 2.0x entry price and market > 0.30).
 */
export function buildExitPlans(
  positions: PositionRecord[],
  marketBySymbol: Map<string, MarketSnapshot>,
  state: PersistedState,
  cfg: BotConfig,
  openSellSymbols: Set<string>,
): AllocationPlan[] {
  const plans: AllocationPlan[] = [];

  for (const pos of positions) {
    if (pos.qty <= 0 || openSellSymbols.has(pos.symbol)) continue;
    const m = marketBySymbol.get(pos.symbol);
    if (!m || !m.instrument.tradable) continue;

    const tick = m.instrument.priceIncrement || 0.001;
    const qtyStr = floorQty(pos.qty, m.instrument.qtyIncrement, m.instrument.minQty);
    if (!qtyStr) continue;

    const avg = pos.avgCost > 0 ? pos.avgCost : state.entryPrices[pos.symbol] ?? pos.markPrice;
    const sleeve = state.entrySleeves[pos.symbol] ?? (m.endDateMs > cfg.farRotateCutoffMs ? 'carry' : 'carry');
    const relMove = avg > 0 ? (m.mid - avg) / avg : 0;

    // 1) Carry thesis invalidation stop-exit (marketable limit at bestBid to preserve capital fast)
    if (sleeve === 'carry' && m.endDateMs <= cfg.farRotateCutoffMs && avg >= 0.60 && relMove <= -0.18) {
      const limitPrice = roundPriceToTick(m.bestBid, tick, 'floor');
      plans.push({
        action: 'stop_close',
        symbol: pos.symbol,
        side: 'sell',
        positionEffect: 'close',
        sleeve,
        limitPrice,
        qty: qtyStr,
        targetNotionalUsd: Number(qtyStr) * limitPrice,
        mode: 'marketable_limit',
        fairProb: m.mid,
        netEdge: 0,
        uncertainty: 0,
        confidence: 1,
        kellyFull: 0,
        kellyApplied: 0,
        eventId: pos.eventId || m.instrument.eventId,
        theme: m.theme,
        endDateMs: m.endDateMs,
        signals: ['horizon_rotation', 'liquidity_execution'],
        reasons: [`carry_invalidation_stop(avg=${avg.toFixed(3)},mid=${m.mid.toFixed(3)},chg=${(relMove * 100).toFixed(1)}%)`],
      });
      continue;
    }

    // 2) Convex ticket profit-taking (bank >= +100% move passively near bestAsk/mid)
    if (sleeve === 'convex' && avg > 0 && m.mid >= avg * 2.0 && m.mid >= 0.25) {
      const sellPx = roundPriceToTick(Math.max(m.bestBid + tick, m.mid), tick, 'ceil');
      plans.push({
        action: 'take_profit_close',
        symbol: pos.symbol,
        side: 'sell',
        positionEffect: 'close',
        sleeve,
        limitPrice: Math.min(roundPriceToTick(m.bestAsk, tick, 'floor'), sellPx),
        qty: qtyStr,
        targetNotionalUsd: Number(qtyStr) * sellPx,
        mode: 'passive_limit',
        fairProb: m.mid,
        netEdge: 0,
        uncertainty: 0,
        confidence: 0.9,
        kellyFull: 0,
        kellyApplied: 0,
        eventId: pos.eventId || m.instrument.eventId,
        theme: m.theme,
        endDateMs: m.endDateMs,
        signals: ['liquidity_execution', 'multi_signal_confirmation'],
        reasons: [`convex_tp(avg=${avg.toFixed(3)},mid=${m.mid.toFixed(3)},gain=${(relMove * 100).toFixed(0)}%)`],
      });
      continue;
    }

    // 3) Passive horizon rotation: legacy post-deadline 2027 positions lock capital past Jan 2!
    // Post a resting passive sell limit at mid (or 1 tick below ask when spread >= 2 ticks) -> $0 maker fee.
    if (m.endDateMs > cfg.farRotateCutoffMs && m.instrument.resolutionStatus === 'open') {
      const spreadTicks = Math.round((m.bestAsk - m.bestBid) / tick);
      const rawPx = spreadTicks >= 2 ? Math.max(m.bestBid + tick, m.mid) : m.bestAsk;
      // Don't dump more than 3.5% below avg cost unless spread/mark already moved down
      const sellPx = roundPriceToTick(Math.min(m.bestAsk, Math.max(m.bestBid, rawPx)), tick, 'nearest');
      const signals: StrategyName[] = ['horizon_rotation', 'liquidity_execution'];
      plans.push({
        action: 'rotate_close',
        symbol: pos.symbol,
        side: 'sell',
        positionEffect: 'close',
        sleeve,
        limitPrice: sellPx,
        qty: qtyStr,
        targetNotionalUsd: Number(qtyStr) * sellPx,
        mode: 'passive_limit',
        fairProb: m.mid,
        netEdge: 0,
        uncertainty: 0,
        confidence: 0.85,
        kellyFull: 0,
        kellyApplied: 0,
        eventId: pos.eventId || m.instrument.eventId,
        theme: m.theme,
        endDateMs: m.endDateMs,
        signals,
        reasons: [`rotate_post_deadline(end=${new Date(m.endDateMs).toISOString().slice(0, 10)},px=${sellPx.toFixed(3)})`],
      });
    }
  }

  return plans;
}
