// Vespera Forecast Desk — Bayesian Probability Calibration & Fractional Kelly Allocator.
// Designed to AVOID self-impact churn on predicted.gg Polymarket books:
//   - Only enters when calibrated fair probability exceeds VWAP ask + fee + impact margin
//   - Caps each order strictly <= 8% visible CLOB depth and <= 12% equity (under 25% size_cap)
//   - Holds high-conviction convergence positions cleanly without noisy round-tripping
//   - Always floors share quantities strictly to 0.01 increment (zero HTTP 422 errors).

import { estimateBuyVwap, type PolymarketCandidate } from './marketData.ts';

export interface ScoredOpportunity {
  candidate: PolymarketCandidate;
  sleeve: 'convergence' | 'informed_flow';
  fairProb: number;
  execAsk: number;
  netEdge: number;
  kellyFull: number;
  targetNotionalUsd: number;
  qtyShares: string;
  reasons: string[];
}

export function floorQty(raw: number, increment = 0.01): string | null {
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const steps = Math.floor((raw + 1e-12) / increment);
  const val = steps * increment;
  if (val < increment) return null;
  return val.toFixed(2);
}

/**
 * Calibrated Bayesian probability estimate combining:
 *  - Market mid probability (base prior)
 *  - Convergence drift toward 1.0 near expiry on high-certainty favorites (empirically documented favorite-longshot bias)
 *  - Orderbook imbalance & multi-horizon informed-flow momentum
 */
export function estimateFairProbability(c: PolymarketCandidate): {
  fairProb: number;
  sleeve: 'convergence' | 'informed_flow' | null;
  reasons: string[];
} {
  const mid = (c.bestBid + c.bestAsk) / 2;
  const reasons: string[] = [];
  const logit = (p: number) => Math.log(Math.max(0.001, Math.min(0.999, p)) / (1 - Math.max(0.001, Math.min(0.999, p))));
  const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

  const logOdds = logit(mid);
  const imbShift = (c.imbalance - 0.5) * 0.45;
  const flow1h = Math.max(-0.08, Math.min(0.08, c.oneHourPriceChange)) * 2.2;
  const flow1d = Math.max(-0.15, Math.min(0.15, c.oneDayPriceChange)) * 1.1;

  // Sleeve 1: High-certainty convergence (0.85 <= ask <= 0.968, resolving <= 14d, liquid, tight spread)
  // Exploit favorite-longshot bias where retail overpays for lottery NO tails near expiry.
  if (c.bestAsk >= 0.85 && c.bestAsk <= 0.968 && c.daysToEnd <= 14 && c.spread <= 0.025 && c.oneDayPriceChange >= -0.025) {
    const timeBoost = Math.max(0, (14 - c.daysToEnd) / 14) * 0.35;
    const biasAdj = 0.28 + timeBoost;
    const posterior = Math.min(0.992, sigmoid(logOdds + biasAdj + Math.max(0, imbShift) * 0.5 + Math.max(0, flow1d) * 0.4));
    reasons.push(`convergence_fav(mid=${mid.toFixed(3)},dte=${c.daysToEnd.toFixed(1)}d)`);
    if (c.imbalance >= 0.55) reasons.push(`book_bid_skew(${(c.imbalance * 100).toFixed(0)}%)`);
    return { fairProb: posterior, sleeve: 'convergence', reasons };
  }

  // Sleeve 2: Informed flow + CLOB imbalance (0.35 <= ask <= 0.85, strong positive flow & bid support)
  if (c.bestAsk >= 0.35 && c.bestAsk < 0.85 && c.spread <= 0.025 && c.imbalance >= 0.58 && (c.oneDayPriceChange >= 0.015 || c.oneHourPriceChange >= 0.01)) {
    const posterior = Math.min(0.97, sigmoid(logOdds + imbShift + flow1h + flow1d));
    reasons.push(`informed_flow(imb=${(c.imbalance * 100).toFixed(0)}%,1d=${(c.oneDayPriceChange * 100).toFixed(1)}%)`);
    return { fairProb: posterior, sleeve: 'informed_flow', reasons };
  }

  return { fairProb: mid, sleeve: null, reasons: ['no_edge'] };
}

/** Construct a diversified, impact-capped, fractional-Kelly prediction market portfolio. */
export function selectPredictionAllocations(
  candidates: PolymarketCandidate[],
  equity: number,
  cashAvailable: number,
  existingSlugs: Set<string>,
  options: { maxPositions?: number; kellyFraction?: number; maxUtilPct?: number } = {},
): ScoredOpportunity[] {
  const maxPositions = options.maxPositions ?? 14;
  const kellyFraction = options.kellyFraction ?? 0.45;
  const maxUtilPct = options.maxUtilPct ?? 0.90;
  const minEdge = 0.014;
  const maxPerMarketUsd = equity * 0.12; // Well under 25% size_cap & diversified across ~10-14 events
  const feeEst = 0.002; // conservative fee + impact cushion

  const scored: ScoredOpportunity[] = [];
  const usedSlugs = new Set(existingSlugs);

  const ranked = candidates
    .map((c) => {
      const est = estimateFairProbability(c);
      if (!est.sleeve) return null;
      const netEdge = est.fairProb - c.bestAsk - feeEst;
      if (netEdge < minEdge) return null;
      const denom = Math.max(0.01, 1 - c.bestAsk);
      const kellyFull = Math.max(0, (est.fairProb - c.bestAsk) / denom);
      // Prefer shorter duration + high annualized edge per unit risk
      const annScore = (netEdge / c.bestAsk) * (365 / Math.max(1.5, c.daysToEnd));
      return { c, est, netEdge, kellyFull, annScore };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => b.annScore - a.annScore);

  let budgetLeft = Math.min(cashAvailable * 0.95, equity * maxUtilPct);

  for (const item of ranked) {
    if (scored.length >= maxPositions || budgetLeft < 300) break;
    if (usedSlugs.has(item.c.slug)) continue; // Avoid holding YES+NO or doubling same event

    // Impact-aware cap: <= 8% of visible ask depth
    const depthCapUsd = Math.min(item.c.askDepthUsd * 0.08, item.c.volume24h * 0.02);
    const kellyUsd = equity * Math.min(0.12, item.kellyFull * kellyFraction);
    const targetUsd = Math.min(maxPerMarketUsd, depthCapUsd, kellyUsd, budgetLeft);
    if (targetUsd < 300) continue;

    // Re-check VWAP with actual planned size so slippage doesn't wipe out edge
    const vwapCheck = estimateBuyVwap(item.c.asks, targetUsd);
    const realEdge = item.est.fairProb - vwapCheck.vwap - feeEst;
    if (realEdge < 0.009 || vwapCheck.slippageBps > 150) continue;

    const qtyShares = floorQty(targetUsd / vwapCheck.vwap, 0.01);
    if (!qtyShares || Number(qtyShares) < 1) continue;

    usedSlugs.add(item.c.slug);
    budgetLeft -= targetUsd;
    scored.push({
      candidate: item.c,
      sleeve: item.est.sleeve!,
      fairProb: item.est.fairProb,
      execAsk: vwapCheck.vwap,
      netEdge: realEdge,
      kellyFull: item.kellyFull,
      targetNotionalUsd: targetUsd,
      qtyShares,
      reasons: item.est.reasons,
    });
  }

  return scored;
}
