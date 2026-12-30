// Independent Deterministic Fair-Probability Estimator & Fee Calibrator.
// Zero ML training on predicted.gg quotes (respects ai_ml_permitted: false).
// Models Polymarket's p*(1-p) taker fee curve vs $0.00 passive maker trade_through fills.

import type { MarketSnapshot, ProbabilityEstimate, StrategyName } from './types.ts';

export function clampProb(p: number): number {
  return Math.max(0.001, Math.min(0.999, p));
}

export function logit(p: number): number {
  const c = clampProb(p);
  return Math.log(c / (1 - c));
}

export function sigmoid(x: number): number {
  if (x >= 20) return 0.99999999;
  if (x <= -20) return 0.00000001;
  return 1 / (1 + Math.exp(-x));
}

/**
 * Calibrated Polymarket taker fee per share (USD) for binary contracts.
 * Empirical fit to observed predicted.gg Polymarket fills:
 *   p = 0.103 -> ~$0.0046 fee/share (~4.48% of notional)
 *   p = 0.113 -> ~$0.0050 fee/share (~4.43% of notional)
 *   p = 0.995 -> ~$0.00027 fee/share (~0.027% of notional)
 * Formula: feePerShare = 0.05 * p * (1 - p), rounded conservatively up slightly.
 * Passive resting limit orders filled via `trade_through` pay $0.00 fee!
 */
export function estimateTakerFeePerShare(price: number): number {
  const p = clampProb(price);
  return 0.05 * p * (1 - p);
}

/** Tick rounding utilities strictly honoring instrument price_increment and qty_increment. */
export function roundPriceToTick(price: number, tick: number, mode: 'floor' | 'ceil' | 'nearest' = 'nearest'): number {
  const safeTick = tick > 0 && Number.isFinite(tick) ? tick : 0.001;
  const decimals = Math.max(0, Math.min(6, Math.round(-Math.log10(safeTick))));
  const scaled = price / safeTick;
  const steps = mode === 'floor' ? Math.floor(scaled + 1e-12) : mode === 'ceil' ? Math.ceil(scaled - 1e-12) : Math.round(scaled);
  const minTick = safeTick;
  const maxTick = Number((1 - safeTick).toFixed(decimals));
  const val = Math.max(minTick, Math.min(maxTick, steps * safeTick));
  return Number(val.toFixed(decimals));
}

export function formatPrice(price: number, tick: number): string {
  const safeTick = tick > 0 && Number.isFinite(tick) ? tick : 0.001;
  const decimals = Math.max(0, Math.min(6, Math.round(-Math.log10(safeTick))));
  return roundPriceToTick(price, safeTick, 'nearest').toFixed(decimals);
}

export function floorQty(raw: number, increment = 0.01, minQty = 5): string | null {
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const safeInc = increment > 0 && Number.isFinite(increment) ? increment : 0.01;
  const decimals = Math.max(0, Math.min(6, Math.round(-Math.log10(safeInc))));
  const steps = Math.floor((raw + 1e-12) / safeInc);
  const val = Number((steps * safeInc).toFixed(decimals));
  if (val < minQty || val < safeInc) return null;
  return val.toFixed(decimals);
}

/**
 * Cross-strike monotonicity checks for related binary contracts (e.g. BTC dip strikes
 * or nested date thresholds):
 *   - "Dip to $35k" NO >= "Dip to $40k" NO >= "Dip to $42.5k" NO >= "Dip to $45k" NO
 *   - "Ceasefire through Dec 31" YES >= "Ceasefire through Jan 15" YES >= "Jan 31" YES
 * If a strictly dominated contract trades cheaper than a strictly harder contract, assign
 * a deterministic log-odds relative-value boost (or penalty if overpriced).
 */
export function applyCrossStrikeMonotonicity(markets: MarketSnapshot[]): void {
  const reset = () => {
    for (const m of markets) {
      m.monotonicityAdjustment = 0;
      m.monotonicityNote = null;
    }
  };
  reset();

  // 1) BTC dip NO contracts (lower strike -> higher NO probability)
  const btcDipNo = markets
    .filter((m) => m.side === 'NO' && /BITCOIN_DIP_TO_(\d+(?:PT\d+)?K?)/i.test(m.symbol) && m.daysToEnd <= 5)
    .map((m) => {
      const match = m.question.match(/\$([\d,]+(?:\.\d+)?)/);
      const strike = match ? Number(match[1].replace(/,/g, '')) : NaN;
      return { m, strike };
    })
    .filter((x) => Number.isFinite(x.strike))
    .sort((a, b) => a.strike - b.strike);

  for (let i = 0; i < btcDipNo.length; i++) {
    for (let j = i + 1; j < btcDipNo.length; j++) {
      // Lower strike i MUST have >= NO probability than higher strike j
      if (btcDipNo[i].strike < btcDipNo[j].strike) {
        const diff = btcDipNo[j].m.mid - btcDipNo[i].m.mid;
        if (diff > 0.002) {
          btcDipNo[i].m.monotonicityAdjustment = Math.min(0.6, btcDipNo[i].m.monotonicityAdjustment + diff * 8);
          btcDipNo[i].m.monotonicityNote = `btc_dip_mono_underpriced_vs_${btcDipNo[j].strike}`;
          btcDipNo[j].m.monotonicityAdjustment = Math.max(-0.6, btcDipNo[j].m.monotonicityAdjustment - diff * 8);
          btcDipNo[j].m.monotonicityNote = `btc_dip_mono_rich_vs_${btcDipNo[i].strike}`;
        }
      }
    }
  }

  // 2) Nested date ceasefire YES contracts (earlier endDate -> higher YES probability)
  const ceasefireGroups = new Map<string, MarketSnapshot[]>();
  for (const m of markets) {
    if (m.side === 'YES' && /EFFECTIVE_CEASEFIRE_CONTINUES/i.test(m.symbol)) {
      const key = m.theme;
      const arr = ceasefireGroups.get(key) ?? [];
      arr.push(m);
      ceasefireGroups.set(key, arr);
    }
  }
  for (const group of ceasefireGroups.values()) {
    group.sort((a, b) => a.endDateMs - b.endDateMs);
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        if (group[i].endDateMs < group[j].endDateMs - 12 * 3600_000) {
          const diff = group[j].mid - group[i].mid;
          if (diff > 0.003) {
            group[i].monotonicityAdjustment = Math.min(0.5, group[i].monotonicityAdjustment + diff * 6);
            group[i].monotonicityNote = `date_mono_underpriced`;
          }
        }
      }
    }
  }
}

export function estimateFairProbability(m: MarketSnapshot, raceEndMs: number, nowMs: number): ProbabilityEstimate {
  const marketImplied = m.microprice > 0 && m.microprice < 1 ? m.microprice : m.mid;
  const baseLogOdds = logit(marketImplied);
  const notes: string[] = [];
  const signals: StrategyName[] = [];

  // Book microstructure signals
  const imbShift = Math.max(-0.35, Math.min(0.35, (m.imbalance - 0.5) * 0.70));
  const flow1h = Math.max(-0.10, Math.min(0.10, m.oneHourPriceChange));
  const flow1d = Math.max(-0.18, Math.min(0.18, m.oneDayPriceChange));
  const flow1w = Math.max(-0.25, Math.min(0.25, m.oneWeekPriceChange));

  // Uncertainty scales with spread, realized vol, depth thinness, and horizon
  const depthPenalty = m.askDepthUsd < 2000 ? 0.008 : m.askDepthUsd < 8000 ? 0.003 : 0.001;
  const horizonPenalty = Math.min(0.025, Math.max(0, m.daysToEnd - 2) * 0.0015);
  const volPenalty = Math.min(0.04, m.realizedVol24h * 0.35);
  const uncertainty = Math.max(0.0015, m.spread * 0.35 + depthPenalty + horizonPenalty + volPenalty);

  // Calibrated Polymarket taker fee vs $0.00 passive maker fee
  const passiveMakerFee = 0;
  const takerFeeEst = estimateTakerFeePerShare(m.bestAsk);

  const resolvesInRace = m.endDateMs <= raceEndMs + 12 * 3600_000;
  const hoursToEnd = Math.max(1, (m.endDateMs - nowMs) / 3600_000);
  const daysEff = Math.max(0.5, m.daysToEnd);

  // Passive entry reference price: join best bid or improve by 1 tick when spread >= 2 ticks
  const tick = m.instrument.priceIncrement || 0.001;
  const passiveEntry = m.spread >= 2 * tick ? roundPriceToTick(m.bestBid + tick, tick, 'floor') : m.bestBid;

  let fairProb = marketImplied;
  let sleeve: ProbabilityEstimate['sleeve'] = null;
  let confidence = 0.2;

  // --- SLEEVE 1: Near-Expiry High-Certainty Favorite Carry ---
  // Empirically exploits favorite-longshot bias (retail overpays for extreme lottery tails near expiry).
  if (resolvesInRace && m.bestAsk >= 0.84 && m.bestAsk <= 0.996 && m.oneDayPriceChange >= -0.06) {
    // Near-expiry convergence boost in log-odds (bounded conservatively so we never assume 100%)
    const proximityBoost = Math.max(0, (5 - m.daysToEnd) / 5) * 0.38;
    const baseFLB = 0.26 + proximityBoost;
    const isTransientDip = flow1h <= -0.012 && flow1d >= -0.04 && m.imbalance >= 0.45;
    const meanRevBoost = isTransientDip ? Math.min(0.30, Math.abs(flow1h) * 4.0) : 0;
    const flowConfirm = Math.max(-0.15, imbShift * 0.55 + Math.max(0, flow1d) * 0.9);
    const adj = baseFLB + meanRevBoost + flowConfirm + m.monotonicityAdjustment;

    fairProb = Math.min(0.9985, sigmoid(baseLogOdds + adj));
    // Never let carry model jump absurdly far above market mid on near-certainty contracts
    const maxDelta = m.bestAsk >= 0.96 ? 0.018 : 0.045;
    fairProb = Math.min(fairProb, marketImplied + maxDelta);

    sleeve = 'carry';
    signals.push('event_resolution_carry');
    notes.push(`carry_fav(dte=${daysEff.toFixed(2)}d,h=${hoursToEnd.toFixed(0)}h,mid=${marketImplied.toFixed(3)})`);
    if (fairProb - passiveEntry > uncertainty + 0.002) signals.push('mispricing');
    if (m.imbalance >= 0.54 || m.monotonicityAdjustment > 0) signals.push('multi_signal_confirmation');
    if (isTransientDip) {
      signals.push('mean_reversion');
      notes.push(`dip_reversion(1h=${(flow1h * 100).toFixed(1)}%)`);
    }
    if (m.monotonicityNote) notes.push(m.monotonicityNote);
    if (m.imbalance >= 0.56) notes.push(`bid_skew=${(m.imbalance * 100).toFixed(0)}%`);

    confidence = Math.max(
      0.35,
      Math.min(
        0.95,
        0.55 + (resolvesInRace ? 0.15 : 0) + (m.imbalance >= 0.55 ? 0.10 : 0) + (m.askDepthUsd >= 5000 ? 0.08 : 0) - Math.min(0.25, uncertainty * 5),
      ),
    );
  }
  // --- SLEEVE 2: Momentum / Dislocation Mid-Probability (resolving near race end) ---
  else if (
    resolvesInRace &&
    m.bestAsk >= 0.25 &&
    m.bestAsk < 0.78 &&
    m.spread <= 0.05 &&
    m.volume24h >= 5000 &&
    ((flow1d >= 0.02 && flow1h >= 0.005 && m.imbalance >= 0.55) || (flow1h <= -0.025 && flow1w >= 0.02 && m.imbalance >= 0.58))
  ) {
    const isMom = flow1d >= 0.02 && flow1h >= 0.005;
    const shift = imbShift * 0.8 + (isMom ? flow1h * 2.5 + flow1d * 0.9 : Math.abs(flow1h) * 2.2) + m.monotonicityAdjustment;
    fairProb = Math.min(0.95, sigmoid(baseLogOdds + shift));
    sleeve = 'momentum_dislocation';
    signals.push(isMom ? 'momentum' : 'mean_reversion');
    if (m.imbalance >= 0.56) signals.push('multi_signal_confirmation');
    if (fairProb - passiveEntry - uncertainty > 0.015) signals.push('mispricing');
    notes.push(`${isMom ? 'momentum' : 'dislocation'}(1h=${(flow1h * 100).toFixed(1)}%,1d=${(flow1d * 100).toFixed(1)}%,imb=${(m.imbalance * 100).toFixed(0)}%)`);
    confidence = Math.max(0.25, Math.min(0.75, 0.40 + (m.imbalance - 0.5) * 0.8 - uncertainty * 3));
  }
  // --- SLEEVE 3: Strictly Risk-Bounded Convex Barbell Tickets (0.06 <= ask <= 0.25, resolving inside race) ---
  // Requires strong positive informed momentum + bid depth skew OR sharp recent pullback in an active high-vol event
  // so we never buy dead lottery tickets!
  else if (
    resolvesInRace &&
    m.bestAsk >= 0.06 &&
    m.bestAsk <= 0.25 &&
    m.volume24h >= 25_000 &&
    m.spread <= 0.04 &&
    m.imbalance >= 0.60 &&
    ((flow1h >= 0.008 && flow1d >= 0.015) || (flow1d >= 0.035 && m.imbalance >= 0.64))
  ) {
    const tailAdj = imbShift * 1.1 + flow1h * 3.8 + flow1d * 1.8 + m.monotonicityAdjustment;
    fairProb = Math.min(0.42, sigmoid(baseLogOdds + Math.min(0.85, tailAdj)));
    sleeve = 'convex';
    signals.push('momentum', 'mispricing', 'event_resolution_carry', 'multi_signal_confirmation');
    notes.push(`convex_ticket(1h=${(flow1h * 100).toFixed(1)}%,1d=${(flow1d * 100).toFixed(1)}%,imb=${(m.imbalance * 100).toFixed(0)}%)`);
    confidence = Math.max(0.22, Math.min(0.62, 0.30 + (m.imbalance - 0.55) * 1.1 + Math.min(0.15, flow1d * 2)));
  }

  const rawEdgeAsk = fairProb - m.bestAsk;
  const netEdgePassive = fairProb - passiveEntry - passiveMakerFee;
  const netEdgeTaker = fairProb - m.bestAsk - takerFeeEst;
  const expectedValuePassive = passiveEntry > 0 ? netEdgePassive / passiveEntry : 0;
  const expectedValueTaker = m.bestAsk > 0 ? netEdgeTaker / m.bestAsk : 0;
  const annualizedYieldPassive = expectedValuePassive * (365 / daysEff);

  return {
    marketImplied,
    fairProb,
    uncertainty,
    passiveMakerFee,
    takerFeeEst,
    rawEdgeAsk,
    netEdgePassive,
    netEdgeTaker,
    expectedValuePassive,
    expectedValueTaker,
    annualizedYieldPassive,
    confidence,
    sleeve,
    signals,
    notes,
  };
}
