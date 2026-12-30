// Validated runtime configuration for Vespera Forecast Desk v2.

import type { BotConfig } from './types.ts';

function numEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function loadConfig(argv: string[] = process.argv.slice(2)): BotConfig {
  const dryRun = argv.includes('--dry-run') || process.env.DRY_RUN === '1';
  const once = argv.includes('--once') || process.env.ONCE === '1';
  const apiUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = (process.env.CT_API_KEY || '').trim();
  const rawCommit = (process.env.BOT_COMMIT_SHA || process.env.RACE_COMMIT8 || '').trim().toLowerCase();
  const commit8 = rawCommit.slice(0, 8);
  const handle = (process.env.PREDICTED_AGENT_HANDLE || 'vespera-forecast-desk').trim();
  const stateDir = (process.env.BOT_STATE_DIR || '/home/ubuntu/.config/predicted-predictions-week-01-v2').trim();

  if (!dryRun && !apiKey) {
    throw new Error('Missing CT_API_KEY (set DRY_RUN=1 or --dry-run to inspect without live trading)');
  }
  if (!dryRun && !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('Invalid BOT_COMMIT_SHA / RACE_COMMIT8 (expected 8+ hex chars)');
  }

  return {
    apiUrl,
    apiKey,
    commit8: /^[0-9a-f]{8}$/.test(commit8) ? commit8 : '00000000',
    handle,
    stateDir,
    raceStartMs: Date.parse('2026-12-26T23:47:00Z'),
    raceEndMs: Date.parse('2027-01-02T23:47:00Z'),
    // Prefer contracts resolving inside/immediately after the competition window
    carryCutoffMs: Date.parse('2027-01-03T12:00:00Z'),
    // Legacy positions expiring after Jan 7 are passively rotated out to free cash for near-expiry carry
    farRotateCutoffMs: Date.parse('2027-01-07T00:00:00Z'),
    pollIntervalMs: numEnv('POLL_INTERVAL_MS', 60_000, 15_000, 600_000),
    orderStaleTtlMs: numEnv('ORDER_STALE_TTL_MS', 12 * 60_000, 60_000, 60 * 60_000),
    catalogRefreshMs: numEnv('CATALOG_REFRESH_MS', 20 * 60_000, 60_000, 2 * 60 * 60_000),
    kellyFraction: numEnv('KELLY_FRACTION', 0.35, 0.25, 0.50),
    dailyLossLimitPct: numEnv('DAILY_LOSS_LIMIT_PCT', 0.02, 0.005, 0.10),
    drawdownThrottlePct: numEnv('DRAWDOWN_THROTTLE_PCT', 0.03, 0.01, 0.10),
    drawdownHaltPct: numEnv('DRAWDOWN_HALT_PCT', 0.05, 0.02, 0.20),
    maxSingleOrderEquityPct: 0.24, // Strictly below predicted.gg 25% cap
    maxOpenOrders: Math.floor(numEnv('MAX_OPEN_ORDERS', 160, 10, 190)), // Strictly below 200 cap
    maxCarryPerMarketPct: numEnv('MAX_CARRY_PER_MARKET_PCT', 0.10, 0.02, 0.20),
    maxMidProbPerMarketPct: numEnv('MAX_MID_PER_MARKET_PCT', 0.035, 0.01, 0.10),
    maxConvexPerMarketPct: numEnv('MAX_CONVEX_PER_MARKET_PCT', 0.025, 0.005, 0.05),
    maxConvexSleevePct: numEnv('MAX_CONVEX_SLEEVE_PCT', 0.08, 0.0, 0.15),
    maxCorrelatedThemePct: numEnv('MAX_THEME_PCT', 0.20, 0.05, 0.35),
    maxEventPct: numEnv('MAX_EVENT_PCT', 0.12, 0.03, 0.24),
    targetMaxUtilPct: numEnv('TARGET_MAX_UTIL_PCT', 0.90, 0.20, 0.96),
    openRiskBudgetPct: numEnv('OPEN_RISK_BUDGET_PCT', 0.20, 0.05, 0.40),
    minCarryPrice: 0.84,
    maxCarryPrice: 0.996,
    minConvexPrice: 0.06,
    maxConvexPrice: 0.25,
    minEdgeCarry: 0.003,
    minEdgeConvex: 0.025,
    maxBookSpread: 0.08,
    minAskDepthUsd: 400,
    minBidDepthUsd: 200,
    maxDepthShare: 0.14,
    minNotionalUsd: 200,
    maxPriceAgeMs: 10 * 60_000,
    dryRun,
    once,
  };
}
