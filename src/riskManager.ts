// Portfolio Risk Manager & Fractional-Kelly Capital Allocator.
// Enforces daily loss breaker, drawdown throttle/halt, event/theme correlation caps,
// open tail-risk budget, depth/volume caps, and predicted.gg's strict 25% order cap.

import { estimateBuyVwap } from './marketData.ts';
import { estimateFairProbability, floorQty } from './probability.ts';
import { passesMultiSignalGate, selectBuyExecution } from './strategies.ts';
import { validateMarketSnapshot } from './validator.ts';
import type {
  ActiveOrder,
  AllocationPlan,
  BotConfig,
  MarketSnapshot,
  PersistedState,
  PositionRecord,
  RiskState,
  ThemeBucket,
} from './types.ts';

export function evaluateRiskState(
  state: PersistedState,
  equity: number,
  cfg: BotConfig,
  nowMs: number,
): RiskState {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  if (state.currentUtcDay !== day) {
    state.currentUtcDay = day;
    state.dailyOpenEquity = equity > 0 ? equity : state.dailyOpenEquity;
    state.dailyHalted = false;
  }
  if (equity > state.peakEquity) state.peakEquity = equity;

  const drawdownPct = state.peakEquity > 0 ? Math.max(0, (state.peakEquity - equity) / state.peakEquity) : 0;
  const dailyReturnPct = state.dailyOpenEquity > 0 ? (equity - state.dailyOpenEquity) / state.dailyOpenEquity : 0;

  let sizeScale = 1.0;
  let haltReason: string | null = null;

  if (dailyReturnPct <= -cfg.dailyLossLimitPct) {
    state.dailyHalted = true;
    sizeScale = 0;
    haltReason = `daily_loss_breaker(${(dailyReturnPct * 100).toFixed(2)}%)`;
  } else if (state.dailyHalted) {
    sizeScale = 0;
    haltReason = 'daily_loss_breaker_persisted';
  } else if (drawdownPct >= cfg.drawdownHaltPct) {
    sizeScale = 0;
    haltReason = `max_drawdown_halt(${(drawdownPct * 100).toFixed(2)}%)`;
  } else if (drawdownPct >= cfg.drawdownThrottlePct) {
    sizeScale = 0.5;
    haltReason = `drawdown_throttle(${(drawdownPct * 100).toFixed(2)}%)`;
  }

  return {
    peakEquity: state.peakEquity,
    currentUtcDay: state.currentUtcDay,
    dailyOpenEquity: state.dailyOpenEquity,
    dailyHalted: state.dailyHalted,
    drawdownPct,
    dailyReturnPct,
    sizeScale,
    haltReason,
  };
}

export function buildPortfolioAllocations(
  markets: MarketSnapshot[],
  equity: number,
  cashAvailable: number,
  positions: PositionRecord[],
  openOrders: ActiveOrder[],
  state: PersistedState,
  risk: RiskState,
  cfg: BotConfig,
  nowMs: number,
): { plans: AllocationPlan[]; rejections: Record<string, number> } {
  const rejections: Record<string, number> = {};
  const reject = (key: string) => {
    rejections[key] = (rejections[key] ?? 0) + 1;
  };

  if (risk.sizeScale <= 0 || equity <= 0 || nowMs >= cfg.raceEndMs) {
    return { plans: [], rejections: { halted_or_expired: 1 } };
  }

  // Track existing exposure by symbol, event_id, theme, sleeve, and open probability-weighted tail risk
  const bySymbol = new Map<string, number>();
  const byEvent = new Map<string, number>();
  const byTheme = new Map<ThemeBucket, number>();
  const activeBuySymbols = new Set<string>();
  let totalGross = 0;
  let convexTotal = 0;
  let openRiskUsd = 0;
  let pendingBuyUsd = 0;

  for (const p of positions) {
    const val = Math.abs(p.marketValue);
    totalGross += val;
    bySymbol.set(p.symbol, (bySymbol.get(p.symbol) ?? 0) + val);
    const evt = p.eventId || p.symbol;
    byEvent.set(evt, (byEvent.get(evt) ?? 0) + val);
    const theme = state.entryThemes[p.symbol] ?? 'other';
    byTheme.set(theme, (byTheme.get(theme) ?? 0) + val);
    if (state.entrySleeves[p.symbol] === 'convex') convexTotal += val;
    // Approximate downside risk = notional * (1 - markPrice) (for carry favorites small tail, for longshots near 100%)
    openRiskUsd += val * Math.max(0.02, 1 - Math.max(0.01, Math.min(0.99, p.markPrice)));
  }

  for (const o of openOrders) {
    if (o.isBindOrder || o.side !== 'buy') continue;
    const remQty = Math.max(0, o.qty - o.filledQty);
    const notional = remQty * o.limitPrice;
    pendingBuyUsd += notional;
    activeBuySymbols.add(o.symbol);
    bySymbol.set(o.symbol, (bySymbol.get(o.symbol) ?? 0) + notional);
    const theme = state.entryThemes[o.symbol] ?? 'other';
    byTheme.set(theme, (byTheme.get(theme) ?? 0) + notional);
  }

  // Budget available cash (subtract pending buy orders to avoid over-committing!)
  let cashLeft = Math.max(0, cashAvailable - pendingBuyUsd - Math.max(250, equity * 0.02));
  let grossBudgetLeft = Math.max(0, equity * cfg.targetMaxUtilPct - totalGross - pendingBuyUsd);
  let openRiskLeft = Math.max(0, equity * cfg.openRiskBudgetPct - openRiskUsd);
  let orderSlotsLeft = Math.max(0, cfg.maxOpenOrders - openOrders.filter((o) => !o.isBindOrder).length);

  if (cashLeft < cfg.minNotionalUsd || orderSlotsLeft <= 0) {
    return { plans: [], rejections: { no_cash_or_slots: 1 } };
  }

  // Score every validated candidate
  interface Scored {
    m: MarketSnapshot;
    est: ReturnType<typeof estimateFairProbability>;
    exec: NonNullable<ReturnType<typeof selectBuyExecution>>;
    kellyFull: number;
    score: number;
  }

  const scored: Scored[] = [];
  for (const m of markets) {
    const val = validateMarketSnapshot(m, cfg, nowMs);
    if (!val.valid) {
      reject(val.reasons[0] ?? 'invalid_market');
      continue;
    }
    if (activeBuySymbols.has(m.symbol)) {
      reject('existing_open_buy_order');
      continue;
    }
    // Check volume_cap cooldown
    const cd = state.volumeCooldowns[m.symbol];
    if (cd && cd.untilMs > nowMs && cd.maxQty < m.instrument.minQty) {
      reject('volume_cap_cooldown');
      continue;
    }
    // Skip contracts ending well after race window for new opens (anti-trap!)
    if (m.endDateMs > cfg.carryCutoffMs) {
      reject('beyond_race_expiry');
      continue;
    }
    // Avoid buying both YES and NO on same event
    const existingOpposite = positions.some(
      (p) => p.eventId === m.instrument.eventId && p.symbol !== m.symbol && p.outcomeSide !== m.side.toLowerCase(),
    );
    if (existingOpposite) {
      reject('opposite_side_held');
      continue;
    }

    const est = estimateFairProbability(m, cfg.raceEndMs, nowMs);
    if (!est.sleeve) {
      reject('no_strategy_sleeve');
      continue;
    }
    const exec = selectBuyExecution(m, est);
    if (!exec) {
      reject('no_viable_execution');
      continue;
    }
    if (!passesMultiSignalGate(est, cfg, exec)) {
      reject('multi_signal_rejected');
      continue;
    }

    const denom = Math.max(0.01, 1 - exec.limitPrice);
    const kellyFull = Math.max(0, (est.fairProb - exec.limitPrice - exec.expectedFeePerShare) / denom);
    if (kellyFull <= 0.005) {
      reject('non_positive_kelly');
      continue;
    }

    // Score balances annualized edge per unit risk, favoring passive $0 maker fees & near expiry
    const makerBonus = exec.mode === 'passive_limit' ? 1.25 : 1.0;
    const convexBonus = est.sleeve === 'convex' ? 1.15 : 1.0;
    const edgeScore = (exec.expectedEdge / Math.max(0.05, exec.limitPrice)) * (365 / Math.max(0.75, m.daysToEnd));
    const score = edgeScore * est.confidence * makerBonus * convexBonus;
    scored.push({ m, est, exec, kellyFull, score });
  }

  // Sort: prioritize carry filling base up to 82%, then convex uncorrelated shots
  scored.sort((a, b) => b.score - a.score);

  const plans: AllocationPlan[] = [];
  for (const item of scored) {
    if (orderSlotsLeft <= 0 || cashLeft < cfg.minNotionalUsd || grossBudgetLeft < cfg.minNotionalUsd) break;

    const { m, est, exec, kellyFull } = item;
    const evtId = m.instrument.eventId;
    const symCur = bySymbol.get(m.symbol) ?? 0;
    const evtCur = byEvent.get(evtId) ?? 0;
    const themeCur = byTheme.get(m.theme) ?? 0;

    const maxPerMarketPct =
      est.sleeve === 'carry'
        ? cfg.maxCarryPerMarketPct
        : est.sleeve === 'convex'
          ? cfg.maxConvexPerMarketPct
          : cfg.maxMidProbPerMarketPct;

    const symRoom = Math.max(0, equity * maxPerMarketPct - symCur);
    const evtRoom = Math.max(0, equity * cfg.maxEventPct - evtCur);
    const themeRoom = Math.max(0, equity * cfg.maxCorrelatedThemePct - themeCur);
    const convexRoom = est.sleeve === 'convex' ? Math.max(0, equity * cfg.maxConvexSleevePct - convexTotal) : equity;
    const singleOrderCap = equity * cfg.maxSingleOrderEquityPct;

    // Risk-budget cap (convex longshots consume ~100% notional as risk, favorites consume (1-p))
    const unitRiskFrac = est.sleeve === 'convex' ? 0.95 : Math.max(0.025, 1 - exec.limitPrice);
    const riskRoomUsd = openRiskLeft / unitRiskFrac;

    // Fractional Kelly adjusted by confidence and drawdown throttle
    const appliedKelly = cfg.kellyFraction * Math.max(0.35, est.confidence) * risk.sizeScale;
    const kellyUsd = equity * Math.min(maxPerMarketPct, kellyFull * appliedKelly);

    // Depth & liquidity cap: avoid overwhelming Polymarket orderbooks or triggering volume_cap
    const relevantDepth = exec.mode === 'passive_limit' ? Math.max(m.bidDepthUsd, m.askDepthUsd) : m.askDepthUsd;
    const depthCapUsd = Math.min(relevantDepth * cfg.maxDepthShare, Math.max(4000, m.volume24h * 0.05));

    let targetUsd = Math.min(
      symRoom,
      evtRoom,
      themeRoom,
      convexRoom,
      singleOrderCap,
      riskRoomUsd,
      kellyUsd,
      depthCapUsd,
      cashLeft,
      grossBudgetLeft,
    );

    // Respect active volume_cap maxQty from recent 422 response if still in cooldown
    const cd = state.volumeCooldowns[m.symbol];
    if (cd && cd.untilMs > nowMs && cd.maxQty > 0) {
      targetUsd = Math.min(targetUsd, cd.maxQty * exec.limitPrice);
    }

    if (targetUsd < cfg.minNotionalUsd) {
      reject('cap_or_size_too_small');
      continue;
    }

    // Re-check VWAP for marketable limits so book sweep cannot erase edge
    if (exec.mode === 'marketable_limit') {
      const vwap = estimateBuyVwap(m.asks, targetUsd);
      if (vwap.slippageBps > 120 || est.fairProb - vwap.vwap - exec.expectedFeePerShare < cfg.minEdgeCarry) {
        reject('vwap_slippage_killed_edge');
        continue;
      }
    }

    const qtyStr = floorQty(targetUsd / exec.limitPrice, m.instrument.qtyIncrement, m.instrument.minQty);
    if (!qtyStr) {
      reject('below_min_qty');
      continue;
    }
    const actualNotional = Number(qtyStr) * exec.limitPrice;
    if (actualNotional < cfg.minNotionalUsd) {
      reject('below_min_notional');
      continue;
    }

    // Commit budgets
    cashLeft -= actualNotional;
    grossBudgetLeft -= actualNotional;
    openRiskLeft = Math.max(0, openRiskLeft - actualNotional * unitRiskFrac);
    orderSlotsLeft -= 1;
    bySymbol.set(m.symbol, symCur + actualNotional);
    byEvent.set(evtId, evtCur + actualNotional);
    byTheme.set(m.theme, themeCur + actualNotional);
    if (est.sleeve === 'convex') convexTotal += actualNotional;

    plans.push({
      action: 'open',
      symbol: m.symbol,
      side: 'buy',
      positionEffect: 'open',
      sleeve: est.sleeve,
      limitPrice: exec.limitPrice,
      qty: qtyStr,
      targetNotionalUsd: actualNotional,
      mode: exec.mode,
      fairProb: est.fairProb,
      netEdge: exec.expectedEdge,
      uncertainty: est.uncertainty,
      confidence: est.confidence,
      kellyFull,
      kellyApplied: appliedKelly,
      eventId: evtId,
      theme: m.theme,
      endDateMs: m.endDateMs,
      signals: [...est.signals, 'liquidity_execution'],
      reasons: [...est.notes, `exec=${exec.mode}@${exec.limitPrice.toFixed(3)}`],
    });
  }

  return { plans, rejections };
}
