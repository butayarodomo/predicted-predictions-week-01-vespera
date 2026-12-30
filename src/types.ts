// Shared domain types for Vespera Forecast Desk v2 (predicted-predictions-week-01).

export type OutcomeSide = 'YES' | 'NO';
export type SleeveType = 'carry' | 'convex' | 'momentum_dislocation';
export type StrategyName =
  | 'mispricing'
  | 'event_resolution_carry'
  | 'momentum'
  | 'mean_reversion'
  | 'liquidity_execution'
  | 'horizon_rotation'
  | 'multi_signal_confirmation';

export type ThemeBucket =
  | 'btc_price'
  | 'crypto_other'
  | 'cuba_politics'
  | 'iran_conflict'
  | 'russia_ukraine'
  | 'china_taiwan'
  | 'venezuela'
  | 'us_politics'
  | 'ai_models'
  | 'fed_rates'
  | 'french_election'
  | 'movies'
  | 'sports'
  | 'other';

export interface InstrumentMeta {
  symbol: string;
  eventId: string;
  name: string;
  outcomeSide: OutcomeSide;
  venue: string;
  assetClass: 'prediction';
  priceIncrement: number;
  qtyIncrement: number;
  minQty: number;
  tradable: boolean;
  closeOnly: boolean;
  resolutionStatus: string;
}

export interface OrderBookLevel {
  price: number;
  size: number;
}

export interface PricePoint {
  atMs: number;
  price: number;
}

export interface MarketSnapshot {
  symbol: string;
  instrument: InstrumentMeta;
  slug: string;
  question: string;
  side: OutcomeSide;
  token: string;
  theme: ThemeBucket;
  endDateMs: number;
  daysToEnd: number;
  fetchedAtMs: number;
  volume24h: number;
  volume1wk: number;
  liquidity: number;
  oneHourPriceChange: number;
  oneDayPriceChange: number;
  oneWeekPriceChange: number;
  lastTradePrice: number;
  gammaMid: number;
  bestBid: number;
  bestAsk: number;
  mid: number;
  microprice: number;
  spread: number;
  asks: OrderBookLevel[];
  bids: OrderBookLevel[];
  askDepthUsd: number;
  bidDepthUsd: number;
  topBidUsd: number;
  topAskUsd: number;
  imbalance: number; // bidDepthUsd / (bidDepthUsd + askDepthUsd)
  realizedVol24h: number;
  monotonicityAdjustment: number; // log-odds boost/penalty from cross-strike check
  monotonicityNote: string | null;
}

export interface ValidationResult {
  valid: boolean;
  reasons: string[];
}

export interface ProbabilityEstimate {
  marketImplied: number;
  fairProb: number;
  uncertainty: number;
  passiveMakerFee: number; // per-share expected fee for trade_through fill ($0.00)
  takerFeeEst: number; // per-share calibrated Polymarket taker fee at entry price
  rawEdgeAsk: number;
  netEdgePassive: number;
  netEdgeTaker: number;
  expectedValuePassive: number;
  expectedValueTaker: number;
  annualizedYieldPassive: number;
  confidence: number; // [0, 1]
  sleeve: SleeveType | null;
  signals: StrategyName[];
  notes: string[];
}

export interface ExecutionPlan {
  mode: 'passive_limit' | 'marketable_limit';
  limitPrice: number;
  expectedFeePerShare: number;
  expectedEdge: number;
}

export interface AllocationPlan {
  action: 'open' | 'rotate_close' | 'stop_close' | 'take_profit_close';
  symbol: string;
  side: 'buy' | 'sell';
  positionEffect: 'open' | 'close';
  sleeve: SleeveType;
  limitPrice: number;
  qty: string;
  targetNotionalUsd: number;
  mode: 'passive_limit' | 'marketable_limit';
  fairProb: number;
  netEdge: number;
  uncertainty: number;
  confidence: number;
  kellyFull: number;
  kellyApplied: number;
  eventId: string;
  theme: ThemeBucket;
  endDateMs: number;
  signals: StrategyName[];
  reasons: string[];
}

export interface PositionRecord {
  symbol: string;
  qty: number;
  qtyText: string;
  avgCost: number;
  markPrice: number;
  marketValue: number;
  unrealizedPnl: number;
  eventId: string;
  outcomeSide: string;
  resolutionStatus: string;
  weight: number;
}

export interface ActiveOrder {
  id: string;
  clientOrderId: string;
  symbol: string;
  assetClass: string;
  side: 'buy' | 'sell';
  type: string;
  limitPrice: number;
  qty: number;
  filledQty: number;
  status: string;
  acceptedAtMs: number;
  updatedAtMs: number;
  isBindOrder: boolean;
}

export interface AccountSnapshot {
  equity: number;
  cash: number;
  buyingPower: number;
  longMarketValue: number;
  feesTotal: number;
  realizedPnl: number;
  unrealizedPnl: number;
  asOf: string;
}

export interface RiskState {
  peakEquity: number;
  currentUtcDay: string;
  dailyOpenEquity: number;
  dailyHalted: boolean;
  drawdownPct: number;
  dailyReturnPct: number;
  sizeScale: number; // 1.0 normal, 0.5 throttled, 0.0 halted
  haltReason: string | null;
}

export interface TrackedOrderMeta {
  clientOrderId: string;
  orderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  positionEffect: 'open' | 'close';
  limitPrice: number;
  qty: string;
  sleeve: SleeveType;
  action: AllocationPlan['action'];
  placedAtMs: number;
  status: string;
  filledQty: number;
  avgFillPrice: number;
  fees: number;
}

export interface DailySplitSnapshot {
  day: string;
  openEquity: number;
  closeEquity: number;
  dailyReturn: number;
  rf: number;
  fills: number;
}

export interface DailyReport {
  utcDay: string;
  generatedAt: string;
  equity: number;
  cash: number;
  dailyReturnPct: number;
  maxDrawdownPct: number;
  openPositions: number;
  openOrders: number;
  ordersAcceptedTotal: number;
  taggedOrdersTotal: number;
  tagCompliancePct: number;
  rejectedOrdersTotal: number;
  windowFillsEstimate: number;
  localMppmGamma10: number;
  localMppmGamma3: number;
  themeExposuresUsd: Record<string, number>;
  disclaimer: string;
}

export interface PersistedState {
  version: number;
  orderSeq: number;
  peakEquity: number;
  currentUtcDay: string;
  dailyOpenEquity: number;
  dailyHalted: boolean;
  entryPrices: Record<string, number>;
  entryTimes: Record<string, number>;
  entrySlugs: Record<string, string>;
  entrySleeves: Record<string, SleeveType>;
  entryThemes: Record<string, ThemeBucket>;
  entryEndDates: Record<string, number>;
  orders: Record<string, TrackedOrderMeta>;
  volumeCooldowns: Record<string, { untilMs: number; maxQty: number }>;
  dailySplits: Record<string, DailySplitSnapshot>;
  lastFeedCheckMs: number;
  lastMarketDataMs: number;
  lastEventCursor: string | null;
  totalAccepted: number;
  totalTagged: number;
  totalRejected: number;
  totalCancelled: number;
  totalErrors: number;
  lastDailyReportDay: string | null;
}

export interface BotConfig {
  apiUrl: string;
  apiKey: string;
  commit8: string;
  handle: string;
  stateDir: string;
  raceStartMs: number;
  raceEndMs: number;
  carryCutoffMs: number; // Preferred near-expiry cutoff (<= Jan 3 12:00 UTC)
  farRotateCutoffMs: number; // Legacy positions ending after this get passive sell rotation
  pollIntervalMs: number;
  orderStaleTtlMs: number;
  catalogRefreshMs: number;
  kellyFraction: number;
  dailyLossLimitPct: number;
  drawdownThrottlePct: number;
  drawdownHaltPct: number;
  maxSingleOrderEquityPct: number;
  maxOpenOrders: number;
  maxCarryPerMarketPct: number;
  maxMidProbPerMarketPct: number;
  maxConvexPerMarketPct: number;
  maxConvexSleevePct: number;
  maxCorrelatedThemePct: number;
  maxEventPct: number;
  targetMaxUtilPct: number;
  openRiskBudgetPct: number;
  minCarryPrice: number;
  maxCarryPrice: number;
  minConvexPrice: number;
  maxConvexPrice: number;
  minEdgeCarry: number;
  minEdgeConvex: number;
  maxBookSpread: number;
  minAskDepthUsd: number;
  minBidDepthUsd: number;
  maxDepthShare: number;
  minNotionalUsd: number;
  maxPriceAgeMs: number;
  dryRun: boolean;
  once: boolean;
}
