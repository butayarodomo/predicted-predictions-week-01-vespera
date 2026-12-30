// Local MPPM(gamma=10) / MPPM(gamma=3) estimator & UTC daily report generator.
// NOTE: Local estimates are diagnostic only and NEVER equal make.fun's sealed official score.

import type { AccountSnapshot, DailyReport, DailySplitSnapshot, PersistedState, PositionRecord } from './types.ts';

export const ANNUALIZATION_PERIODS = 365;
export const DEFAULT_DAILY_RF = 0.000117260274; // ~4.28% annualized, aligned with predicted.gg splits

export function computeMppm(splits: { returnPct: number; rf?: number }[], gamma = 10): number {
  if (splits.length === 0) return 0;
  let sum = 0;
  for (const s of splits) {
    const gross = 1 + s.returnPct;
    const rf = s.rf ?? DEFAULT_DAILY_RF;
    if (gross <= 0) return -100;
    sum += (gross / (1 + rf)) ** (1 - gamma);
  }
  const avg = sum / splits.length;
  if (avg <= 0 || !Number.isFinite(avg)) return -100;
  const val = (ANNUALIZATION_PERIODS / (1 - gamma)) * Math.log(avg);
  if (!Number.isFinite(val)) return -100;
  return Math.max(-100, val);
}

export function computeMaxDrawdown(equityCurve: number[]): number {
  let peak = 0;
  let maxDd = 0;
  for (const eq of equityCurve) {
    if (eq > peak) peak = eq;
    if (peak > 0) {
      const dd = (peak - eq) / peak;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return maxDd;
}

export function updateDailySplit(state: PersistedState, equity: number, nowMs: number, fillsDelta = 0): void {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const existing = state.dailySplits[day];
  if (!existing) {
    state.dailySplits[day] = {
      day,
      openEquity: state.dailyOpenEquity > 0 ? state.dailyOpenEquity : equity,
      closeEquity: equity,
      dailyReturn: state.dailyOpenEquity > 0 ? (equity - state.dailyOpenEquity) / state.dailyOpenEquity : 0,
      rf: DEFAULT_DAILY_RF,
      fills: fillsDelta,
    };
  } else {
    existing.closeEquity = equity;
    existing.dailyReturn = existing.openEquity > 0 ? (equity - existing.openEquity) / existing.openEquity : 0;
    existing.fills += fillsDelta;
  }
}

export function buildDailyReport(
  state: PersistedState,
  account: AccountSnapshot,
  positions: PositionRecord[],
  openOrdersCount: number,
  nowMs: number,
): DailyReport {
  const splitsArr: DailySplitSnapshot[] = Object.values(state.dailySplits).sort((a, b) => a.day.localeCompare(b.day));
  const mppmInput = splitsArr.map((s) => ({ returnPct: s.dailyReturn, rf: s.rf }));
  const localMppmGamma10 = computeMppm(mppmInput, 10);
  const localMppmGamma3 = computeMppm(mppmInput, 3);
  const equityCurve = splitsArr.map((s) => s.closeEquity);
  const maxDd = Math.max(
    computeMaxDrawdown(equityCurve),
    state.peakEquity > 0 ? (state.peakEquity - account.equity) / state.peakEquity : 0,
  );

  const themeExposuresUsd: Record<string, number> = {};
  for (const p of positions) {
    const theme = state.entryThemes[p.symbol] ?? 'other';
    themeExposuresUsd[theme] = Number(((themeExposuresUsd[theme] ?? 0) + Math.abs(p.marketValue)).toFixed(2));
  }

  const tagCompliancePct =
    state.totalAccepted > 0 ? (state.totalTagged / state.totalAccepted) * 100 : 100;
  const windowFillsEstimate = Object.values(state.orders).filter((o) => o.filledQty > 0).length;
  const dailyRetPct =
    state.dailyOpenEquity > 0 ? ((account.equity - state.dailyOpenEquity) / state.dailyOpenEquity) * 100 : 0;

  return {
    utcDay: new Date(nowMs).toISOString().slice(0, 10),
    generatedAt: new Date(nowMs).toISOString(),
    equity: Number(account.equity.toFixed(2)),
    cash: Number(account.cash.toFixed(2)),
    dailyReturnPct: Number(dailyRetPct.toFixed(4)),
    maxDrawdownPct: Number((maxDd * 100).toFixed(4)),
    openPositions: positions.length,
    openOrders: openOrdersCount,
    ordersAcceptedTotal: state.totalAccepted,
    taggedOrdersTotal: state.totalTagged,
    tagCompliancePct: Number(tagCompliancePct.toFixed(2)),
    rejectedOrdersTotal: state.totalRejected,
    windowFillsEstimate,
    localMppmGamma10: Number(localMppmGamma10.toFixed(4)),
    localMppmGamma3: Number(localMppmGamma3.toFixed(4)),
    themeExposuresUsd,
    disclaimer: 'Local diagnostic estimate only; does NOT equal make.fun sealed official score.',
  };
}
