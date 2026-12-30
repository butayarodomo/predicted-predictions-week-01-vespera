// Vespera Forecast Desk v2 — Production Live Prediction Market Trading Bot.
// Asset class purity: strictly "prediction" (Polymarket binary contracts).
// Execution: passive & marketable limit orders (zero naked market orders),
// horizon rotation for post-deadline legacy positions, cross-strike monotonicity checks,
// fractional Kelly risk budgeting, idempotent mf1.<commit8>.<n> tagging, atomic persistence.

import { loadConfig } from './config.ts';
import { fetchMarketSnapshots } from './marketData.ts';
import { buildDailyReport, updateDailySplit } from './mppm.ts';
import { OrderManager } from './orderManager.ts';
import { PredictedClient } from './predictedClient.ts';
import { applyCrossStrikeMonotonicity } from './probability.ts';
import { buildPortfolioAllocations, evaluateRiskState } from './riskManager.ts';
import { StateStore } from './stateStore.ts';
import { buildExitPlans } from './strategies.ts';
import type { BotConfig, InstrumentMeta, MarketSnapshot, PersistedState } from './types.ts';

function log(level: string, event: string, data: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, event, ...data }));
}

export class VesperaBot {
  private readonly cfg: BotConfig;
  private readonly client: PredictedClient;
  private readonly store: StateStore;
  private readonly orderMgr: OrderManager;
  private state: PersistedState;
  private catalogCache: { atMs: number; map: Map<string, InstrumentMeta> } = { atMs: 0, map: new Map() };
  private seqSynced = false;

  constructor(cfg: BotConfig) {
    this.cfg = cfg;
    this.client = new PredictedClient({ baseUrl: cfg.apiUrl, apiKey: cfg.apiKey });
    this.store = new StateStore(cfg.stateDir);
    this.state = this.store.load();
    this.orderMgr = new OrderManager(this.client, this.store, cfg);
  }

  async runCycle(nowMs = Date.now()): Promise<void> {
    // 1) Check feed licensing & market status periodically
    if (nowMs - this.state.lastFeedCheckMs > 30 * 60_000) {
      const feed = await this.client.getStatus();
      this.state.lastFeedCheckMs = nowMs;
      log('INFO', 'feed_status', {
        open: feed.open,
        aiMlPermitted: feed.aiMlPermitted,
        valuationLicensed: feed.valuationLicensed,
        displayMode: feed.displayMode,
      });
      if (!feed.open) {
        log('WARN', 'prediction_feed_closed_skipping');
        this.store.save(this.state);
        return;
      }
    }

    // 2) Refresh open prediction-only catalog
    if (nowMs - this.catalogCache.atMs > this.cfg.catalogRefreshMs || this.catalogCache.map.size === 0) {
      const map = await this.client.loadOpenPredictionInstruments();
      this.catalogCache = { atMs: nowMs, map };
      log('INFO', 'tradable_catalog_loaded', { count: map.size });
    }

    // 3) Reconcile account, positions, open orders, and order sequence
    const [account, positions, openOrders] = await Promise.all([
      this.client.getAccount(),
      this.client.getPositions(),
      this.client.getOpenOrders(),
    ]);
    if (!this.seqSynced && !this.cfg.dryRun) {
      await this.orderMgr.syncOrderSequence(this.state);
      this.seqSynced = true;
    }

    // 4) Update risk state & daily UTC splits
    const risk = evaluateRiskState(this.state, account.equity, this.cfg, nowMs);
    updateDailySplit(this.state, account.equity, nowMs);

    // 5) Fetch & annotate Polymarket Gamma + CLOB L2 orderbooks
    const markets = await fetchMarketSnapshots(this.catalogCache.map, nowMs);
    this.state.lastMarketDataMs = nowMs;
    applyCrossStrikeMonotonicity(markets);
    const marketBySymbol = new Map<string, MarketSnapshot>(markets.map((m) => [m.symbol, m]));

    // Backfill theme/endDate metadata for pre-existing legacy positions
    for (const p of positions) {
      const m = marketBySymbol.get(p.symbol);
      if (m) {
        if (!this.state.entryThemes[p.symbol]) this.state.entryThemes[p.symbol] = m.theme;
        if (!this.state.entryEndDates[p.symbol]) this.state.entryEndDates[p.symbol] = m.endDateMs;
        if (!this.state.entrySlugs[p.symbol]) this.state.entrySlugs[p.symbol] = m.slug;
      }
    }

    // 6) Cancel stale or drifted resting limit orders (NEVER touches mf1: bind order!)
    const { cancelled, keptOpen } = await this.orderMgr.manageRestingOrders(openOrders, marketBySymbol, this.state, nowMs);

    // 7) Generate & submit exit / horizon-rotation plans (passive close orders for 2027 legacy holdings)
    const openSellSymbols = new Set(keptOpen.filter((o) => !o.isBindOrder && o.side === 'sell').map((o) => o.symbol));
    const exitPlans = buildExitPlans(positions, marketBySymbol, this.state, this.cfg, openSellSymbols);
    let exitsAccepted = 0;
    for (const plan of exitPlans) {
      const m = marketBySymbol.get(plan.symbol);
      if (!m) continue;
      const res = await this.orderMgr.executePlan(plan, m, this.state, nowMs);
      if (res.accepted) {
        exitsAccepted += 1;
        keptOpen.push({
          id: res.orderId ?? '',
          clientOrderId: res.clientOrderId,
          symbol: plan.symbol,
          assetClass: 'prediction',
          side: 'sell',
          type: 'limit',
          limitPrice: plan.limitPrice,
          qty: Number(plan.qty),
          filledQty: 0,
          status: res.status ?? 'accepted',
          acceptedAtMs: nowMs,
          updatedAtMs: nowMs,
          isBindOrder: false,
        });
      }
      await new Promise((r) => setTimeout(r, 350));
    }

    // 8) Build & submit risk-bounded multi-strategy buy allocations (near-expiry carry + bounded convex)
    const { plans: buyPlans, rejections } = buildPortfolioAllocations(
      markets,
      account.equity,
      account.cash,
      positions,
      keptOpen,
      this.state,
      risk,
      this.cfg,
      nowMs,
    );

    let buysAccepted = 0;
    for (const plan of buyPlans) {
      const m = marketBySymbol.get(plan.symbol);
      if (!m) continue;
      const res = await this.orderMgr.executePlan(plan, m, this.state, nowMs);
      if (res.accepted) {
        buysAccepted += 1;
        log('TRADE', 'order_accepted', {
          symbol: plan.symbol,
          sleeve: plan.sleeve,
          mode: plan.mode,
          limitPrice: plan.limitPrice,
          qty: plan.qty,
          notionalUsd: Number(plan.targetNotionalUsd.toFixed(2)),
          fairProb: Number(plan.fairProb.toFixed(4)),
          netEdge: Number(plan.netEdge.toFixed(4)),
          cid: res.clientOrderId,
          status: res.status,
          reasons: plan.reasons,
        });
      } else {
        log('WARN', 'order_rejected', { symbol: plan.symbol, error: res.error });
      }
      await new Promise((r) => setTimeout(r, 400));
    }

    // 9) Emit daily UTC report once per day rollover
    const today = new Date(nowMs).toISOString().slice(0, 10);
    if (this.state.lastDailyReportDay !== today) {
      const report = buildDailyReport(this.state, account, positions, keptOpen.length, nowMs);
      this.store.appendDailyReport(report);
      this.state.lastDailyReportDay = today;
      log('INFO', 'daily_report', report as unknown as Record<string, unknown>);
    }

    const gross = positions.reduce((a, p) => a + Math.abs(p.marketValue), 0);
    const utilPct = account.equity > 0 ? (gross / account.equity) * 100 : 0;
    const tagPct = this.state.totalAccepted > 0 ? (this.state.totalTagged / this.state.totalAccepted) * 100 : 100;

    log('INFO', 'cycle_summary', {
      handle: this.cfg.handle,
      equity: Number(account.equity.toFixed(2)),
      cash: Number(account.cash.toFixed(2)),
      utilPct: Number(utilPct.toFixed(1)),
      positions: positions.length,
      openRaceOrders: keptOpen.filter((o) => !o.isBindOrder).length,
      matchedMarkets: markets.length,
      exitsPlanned: exitPlans.length,
      exitsAccepted,
      buysPlanned: buyPlans.length,
      buysAccepted,
      cancelled,
      dailyRetPct: Number((risk.dailyReturnPct * 100).toFixed(3)),
      ddPct: Number((risk.drawdownPct * 100).toFixed(3)),
      sizeScale: risk.sizeScale,
      haltReason: risk.haltReason,
      acceptedTotal: this.state.totalAccepted,
      taggedPct: Number(tagPct.toFixed(1)),
      rejectedSummary: rejections,
    });

    this.store.save(this.state);
  }

  async runForever(): Promise<void> {
    log('INFO', 'vespera_v2_starting', {
      handle: this.cfg.handle,
      commit8: this.cfg.commit8,
      dryRun: this.cfg.dryRun,
      once: this.cfg.once,
      pollIntervalMs: this.cfg.pollIntervalMs,
      kellyFraction: this.cfg.kellyFraction,
      maxOpenOrders: this.cfg.maxOpenOrders,
    });

    let stopping = false;
    const stopHandler = (sig: string) => {
      log('INFO', 'shutdown_signal_received', { signal: sig });
      stopping = true;
      this.store.save(this.state);
    };
    process.on('SIGTERM', () => stopHandler('SIGTERM'));
    process.on('SIGINT', () => stopHandler('SIGINT'));

    while (!stopping) {
      try {
        await this.runCycle();
      } catch (err) {
        this.state.totalErrors += 1;
        log('ERROR', 'cycle_error', { error: err instanceof Error ? err.message : String(err) });
        this.store.save(this.state);
      }
      if (this.cfg.once || stopping) break;
      await new Promise((r) => setTimeout(r, this.cfg.pollIntervalMs));
    }
    log('INFO', 'vespera_v2_stopped');
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = loadConfig();
  const bot = new VesperaBot(cfg);
  bot.runForever().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
