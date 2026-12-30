// Idempotent Order Execution, Tag Manager & Resting Limit Lifecycle Controller.
// Guarantees:
//   - Unique deterministic mf1.<commit8>.<n> tags on every race order
//   - Never touches or cancels mf1: bind orders
//   - Prevents duplicate submissions across restarts
//   - Cancels stale / drifted resting orders cleanly to stay under open_order_limit (200)
//   - Honors 422 volume_cap cooldowns with details.max_qty
//   - Tracks accepted orders, tagged orders, rejected orders, and fills separately

import { formatPrice } from './probability.ts';
import { PredictedApiError, type PredictedClient } from './predictedClient.ts';
import type { StateStore } from './stateStore.ts';
import type { ActiveOrder, AllocationPlan, BotConfig, MarketSnapshot, PersistedState } from './types.ts';

export class OrderManager {
  private readonly client: PredictedClient;
  private readonly store: StateStore;
  private readonly cfg: BotConfig;

  constructor(client: PredictedClient, store: StateStore, cfg: BotConfig) {
    this.client = client;
    this.store = store;
    this.cfg = cfg;
  }

  nextClientOrderId(state: PersistedState): string {
    state.orderSeq += 1;
    const cid = `mf1.${this.cfg.commit8}.${state.orderSeq}`;
    this.store.save(state);
    return cid;
  }

  /** Sync orderSeq strictly past any previously placed orders matching our commit8 on restart. */
  async syncOrderSequence(state: PersistedState): Promise<void> {
    const recent = await this.client.getRecentOrders(100);
    const re = new RegExp(`^mf1\\.${this.cfg.commit8}\\.(\\d+)$`, 'i');
    for (const o of recent) {
      const m = o.clientOrderId.match(re);
      if (m) {
        const seq = Number(m[1]);
        if (Number.isFinite(seq) && seq > state.orderSeq) {
          state.orderSeq = seq;
        }
      }
      // Update tracked fill telemetry from authoritative API state
      const tracked = state.orders[o.clientOrderId];
      if (tracked) {
        tracked.status = o.status;
        tracked.filledQty = o.filledQty;
        tracked.fees = o.fees;
      }
    }
    this.store.save(state);
  }

  /**
   * Cancel stale or price-drifted resting limit orders (excluding mf1: bind orders unconditionally).
   */
  async manageRestingOrders(
    openOrders: ActiveOrder[],
    marketBySymbol: Map<string, MarketSnapshot>,
    state: PersistedState,
    nowMs: number,
  ): Promise<{ cancelled: number; keptOpen: ActiveOrder[] }> {
    let cancelled = 0;
    const keptOpen: ActiveOrder[] = [];
    const raceOrders = openOrders.filter((o) => !o.isBindOrder);
    const overSoftCap = raceOrders.length >= this.cfg.maxOpenOrders - 10;

    for (const o of openOrders) {
      // CRITICAL: Never cancel the competition bind order!
      if (o.isBindOrder) {
        keptOpen.push(o);
        continue;
      }

      const ageMs = o.acceptedAtMs > 0 ? Math.max(0, nowMs - o.acceptedAtMs) : 0;
      const m = marketBySymbol.get(o.symbol);
      const tick = m?.instrument.priceIncrement ?? 0.001;
      let shouldCancel = false;
      let reason = '';

      if (ageMs >= this.cfg.orderStaleTtlMs) {
        shouldCancel = true;
        reason = 'stale_ttl';
      } else if (m && o.side === 'buy' && o.limitPrice < m.bestBid - 4 * tick) {
        shouldCancel = true;
        reason = 'bid_drifted_up';
      } else if (m && o.side === 'sell' && o.limitPrice > m.bestAsk + 4 * tick) {
        shouldCancel = true;
        reason = 'ask_drifted_down';
      } else if (m && m.instrument.resolutionStatus !== 'open' && o.side === 'buy') {
        shouldCancel = true;
        reason = 'market_no_longer_open';
      } else if (overSoftCap && ageMs >= 180_000) {
        shouldCancel = true;
        reason = 'approaching_open_order_cap';
      }

      if (shouldCancel && !this.cfg.dryRun) {
        try {
          const ok = await this.client.cancelOrder(o.id);
          if (ok) {
            cancelled += 1;
            state.totalCancelled += 1;
            if (state.orders[o.clientOrderId]) state.orders[o.clientOrderId].status = 'cancelled';
            this.store.appendDecision({
              ts: new Date(nowMs).toISOString(),
              event: 'cancel_resting_order',
              orderId: o.id,
              clientOrderId: o.clientOrderId,
              symbol: o.symbol,
              side: o.side,
              reason,
              ageSec: Math.round(ageMs / 1000),
            });
            continue;
          }
        } catch {
          // Leave order in keptOpen if cancel request transiently fails
        }
      }
      keptOpen.push(o);
    }

    if (cancelled > 0) this.store.save(state);
    return { cancelled, keptOpen };
  }

  async executePlan(
    plan: AllocationPlan,
    market: MarketSnapshot,
    state: PersistedState,
    nowMs: number,
  ): Promise<{ accepted: boolean; clientOrderId: string; orderId?: string; status?: string; error?: string }> {
    const tick = market.instrument.priceIncrement || 0.001;
    const limitPriceStr = formatPrice(plan.limitPrice, tick);

    if (this.cfg.dryRun) {
      const fakeCid = `mf1.${this.cfg.commit8}.${state.orderSeq + 1}`;
      this.store.appendDecision({
        ts: new Date(nowMs).toISOString(),
        event: 'dry_run_order',
        clientOrderId: fakeCid,
        ...plan,
        limitPriceStr,
      });
      return { accepted: true, clientOrderId: fakeCid, status: 'dry_run' };
    }

    const cid = this.nextClientOrderId(state);
    // Pre-persist order intent before HTTP POST so crashes never reuse the ID
    state.orders[cid] = {
      clientOrderId: cid,
      orderId: '',
      symbol: plan.symbol,
      side: plan.side,
      positionEffect: plan.positionEffect,
      limitPrice: Number(limitPriceStr),
      qty: plan.qty,
      sleeve: plan.sleeve,
      action: plan.action,
      placedAtMs: nowMs,
      status: 'pending_submit',
      filledQty: 0,
      avgFillPrice: 0,
      fees: 0,
    };
    this.store.save(state);

    try {
      const resp = await this.client.placeOrder({
        clientOrderId: cid,
        symbol: plan.symbol,
        side: plan.side,
        type: 'limit',
        qty: plan.qty,
        limitPrice: limitPriceStr,
        timeInForce: 'gtc',
        positionEffect: plan.positionEffect,
      });
      const ord = resp.order;
      const status = String(ord.status ?? 'accepted');
      const filledQty = Number(ord.filled_qty ?? 0);
      const fees = Number(ord.fees ?? 0);
      const avgPx = Number(ord.avg_fill_price ?? limitPriceStr);

      // Async fill trap: record metadata immediately on accepted/new so next cycle reconciles exact fill
      state.orders[cid] = {
        ...state.orders[cid],
        orderId: String(ord.id ?? ''),
        status,
        filledQty: Number.isFinite(filledQty) ? filledQty : 0,
        avgFillPrice: Number.isFinite(avgPx) ? avgPx : Number(limitPriceStr),
        fees: Number.isFinite(fees) ? fees : 0,
      };
      if (!resp.replayed) {
        state.totalAccepted += 1;
        if (/^mf1\.[0-9a-f]{8}\.\d+$/i.test(cid)) state.totalTagged += 1;
      }
      if (plan.side === 'buy') {
        state.entryPrices[plan.symbol] = avgPx > 0 ? avgPx : Number(limitPriceStr);
        state.entryTimes[plan.symbol] = nowMs;
        state.entrySlugs[plan.symbol] = market.slug;
        state.entrySleeves[plan.symbol] = plan.sleeve;
        state.entryThemes[plan.symbol] = plan.theme;
        state.entryEndDates[plan.symbol] = plan.endDateMs;
      }
      this.store.save(state);
      this.store.appendReceipt({
        ts: new Date(nowMs).toISOString(),
        replayed: resp.replayed,
        order: resp.order,
        receipt: resp.receipt,
      });
      this.store.appendDecision({
        ts: new Date(nowMs).toISOString(),
        event: 'order_submitted',
        clientOrderId: cid,
        orderId: ord.id,
        status,
        replayed: resp.replayed,
        action: plan.action,
        symbol: plan.symbol,
        side: plan.side,
        mode: plan.mode,
        sleeve: plan.sleeve,
        limitPrice: limitPriceStr,
        qty: plan.qty,
        notionalUsd: Number(plan.targetNotionalUsd.toFixed(2)),
        fairProb: Number(plan.fairProb.toFixed(4)),
        netEdge: Number(plan.netEdge.toFixed(4)),
        confidence: Number(plan.confidence.toFixed(3)),
        signals: plan.signals,
        reasons: plan.reasons,
      });

      return { accepted: true, clientOrderId: cid, orderId: String(ord.id ?? ''), status };
    } catch (err) {
      state.totalRejected += 1;
      if (err instanceof PredictedApiError) {
        state.orders[cid].status = `rejected:${err.reason ?? err.status}`;
        if (err.reason === 'volume_cap') {
          const maxQty = Number(err.details.max_qty ?? 0);
          state.volumeCooldowns[plan.symbol] = {
            untilMs: nowMs + 65_000,
            maxQty: Number.isFinite(maxQty) && maxQty > 0 ? maxQty : 0,
          };
        }
      } else {
        state.orders[cid].status = 'submit_error';
        state.totalErrors += 1;
      }
      this.store.save(state);
      this.store.appendDecision({
        ts: new Date(nowMs).toISOString(),
        event: 'order_rejected',
        clientOrderId: cid,
        symbol: plan.symbol,
        side: plan.side,
        qty: plan.qty,
        limitPrice: limitPriceStr,
        error: err instanceof Error ? err.message : String(err),
      });
      return { accepted: false, clientOrderId: cid, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
