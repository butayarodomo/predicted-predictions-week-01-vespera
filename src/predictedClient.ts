// Authenticated REST client for predicted.gg with retry, Retry-After, 422 parsing, and asset-class guard.

import type { AccountSnapshot, ActiveOrder, InstrumentMeta, OutcomeSide, PositionRecord } from './types.ts';

export class PredictedApiError extends Error {
  status: number;
  code: string | null;
  reason: string | null;
  details: Record<string, unknown>;

  constructor(status: number, path: string, bodyText: string) {
    let parsed: { error?: { code?: string; message?: string; details?: Record<string, unknown> }; code?: string; details?: Record<string, unknown> } = {};
    try {
      parsed = JSON.parse(bodyText);
    } catch { /* non-JSON body */ }
    const details = (parsed.error?.details ?? parsed.details ?? {}) as Record<string, unknown>;
    const reason = typeof details.reason === 'string' ? details.reason : null;
    const code = parsed.error?.code ?? parsed.code ?? null;
    // Never include Authorization headers or raw secrets
    const summary = bodyText.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]').slice(0, 320);
    super(`HTTP ${status} ${path}${reason ? ` [${reason}]` : ''}: ${summary}`);
    this.name = 'PredictedApiError';
    this.status = status;
    this.code = code;
    this.reason = reason;
    this.details = details;
  }
}

export interface PlaceOrderParams {
  clientOrderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  type: 'limit' | 'market';
  qty: string;
  limitPrice?: string;
  timeInForce?: 'gtc' | 'ioc' | 'fok';
  positionEffect?: 'open' | 'close';
}

export interface PlacedOrderResponse {
  order: {
    id?: string;
    client_order_id?: string;
    symbol?: string;
    side?: string;
    status?: string;
    filled_qty?: string;
    avg_fill_price?: string;
    fees?: string;
    accepted_at?: string;
  };
  receipt: Record<string, unknown>;
  replayed: boolean;
}

export interface FeedStatus {
  open: boolean;
  aiMlPermitted: boolean;
  valuationLicensed: boolean;
  displayMode: string;
}

export class PredictedClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private predictionCatalog = new Map<string, InstrumentMeta>();

  constructor(options: {
    baseUrl: string;
    apiKey: string;
    fetchImpl?: typeof fetch;
    maxRetries?: number;
    timeoutMs?: number;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey.trim();
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxRetries = options.maxRetries ?? 3;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  getCatalog(): Map<string, InstrumentMeta> {
    return this.predictionCatalog;
  }

  setCatalog(map: Map<string, InstrumentMeta>): void {
    this.predictionCatalog = map;
  }

  private async request<T>(path: string, init: RequestInit = {}, auth = true): Promise<{ data: T; headers: Headers }> {
    let lastErr: unknown = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const headers: Record<string, string> = {
          accept: 'application/json',
          'content-type': 'application/json',
          ...(init.headers as Record<string, string> | undefined),
        };
        if (auth && this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

        const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
          ...init,
          headers,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const text = await res.text();
        if ((res.status === 429 || res.status === 503) && attempt < this.maxRetries) {
          const retryHdr = Number(res.headers.get('retry-after') || '0');
          const waitSec = Number.isFinite(retryHdr) && retryHdr > 0 ? Math.min(30, retryHdr) : Math.min(16, 1.5 * 2 ** attempt);
          await new Promise((r) => setTimeout(r, waitSec * 1000));
          continue;
        }
        if (!res.ok) {
          throw new PredictedApiError(res.status, path, text);
        }
        const data = (text ? JSON.parse(text) : {}) as T;
        return { data, headers: res.headers };
      } catch (err) {
        lastErr = err;
        if (err instanceof PredictedApiError && err.status !== 429 && err.status !== 503) {
          throw err;
        }
        if (attempt < this.maxRetries) {
          const backoffMs = Math.min(8000, 500 * 2 ** attempt);
          await new Promise((r) => setTimeout(r, backoffMs));
          continue;
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(`Request failed: ${path}`);
  }

  async getStatus(): Promise<FeedStatus> {
    const { data } = await this.request<{
      classes?: { asset_class?: string; open?: boolean; ai_ml_permitted?: boolean; valuation_licensed?: boolean; display_mode?: string }[];
    }>('/v1/status', {}, false);
    const pred = (data.classes ?? []).find((c) => c.asset_class === 'prediction');
    return {
      open: pred?.open ?? false,
      aiMlPermitted: pred?.ai_ml_permitted ?? false,
      valuationLicensed: pred?.valuation_licensed ?? false,
      displayMode: pred?.display_mode ?? 'unknown',
    };
  }

  async getAccount(): Promise<AccountSnapshot> {
    const { data } = await this.request<Record<string, unknown>>('/v1/account');
    return {
      equity: Number(data.equity ?? 0),
      cash: Number(data.cash ?? 0),
      buyingPower: Number(data.buying_power ?? 0),
      longMarketValue: Number(data.long_market_value ?? 0),
      feesTotal: Number(data.fees_total ?? 0),
      realizedPnl: Number(data.realized_pnl ?? 0),
      unrealizedPnl: Number(data.unrealized_pnl ?? 0),
      asOf: String(data.as_of ?? new Date().toISOString()),
    };
  }

  async getPositions(): Promise<PositionRecord[]> {
    const { data } = await this.request<{ items?: Record<string, unknown>[] }>('/v1/positions');
    const out: PositionRecord[] = [];
    for (const p of data.items ?? []) {
      const qty = Number(p.qty ?? 0);
      if (!Number.isFinite(qty) || qty <= 0) continue;
      out.push({
        symbol: String(p.symbol ?? ''),
        qty,
        qtyText: String(p.qty ?? '0'),
        avgCost: Number(p.avg_cost ?? 0),
        markPrice: Number(p.mark_price ?? p.avg_cost ?? 0),
        marketValue: Number(p.market_value ?? 0),
        unrealizedPnl: Number(p.unrealized_pnl ?? 0),
        eventId: String(p.event_id ?? ''),
        outcomeSide: String(p.outcome_side ?? '').toLowerCase(),
        resolutionStatus: String(p.resolution_status ?? 'open'),
        weight: Number(p.weight ?? 0),
      });
    }
    return out;
  }

  async getOpenOrders(): Promise<ActiveOrder[]> {
    const { data } = await this.request<{ items?: Record<string, unknown>[] }>('/v1/orders?status=open&limit=250');
    const items: ActiveOrder[] = [];
    for (const o of data.items ?? []) {
      const cid = String(o.client_order_id ?? '');
      items.push({
        id: String(o.id ?? ''),
        clientOrderId: cid,
        symbol: String(o.symbol ?? ''),
        assetClass: String(o.asset_class ?? ''),
        side: String(o.side ?? 'buy') === 'sell' ? 'sell' : 'buy',
        type: String(o.type ?? 'limit'),
        limitPrice: Number(o.limit_price ?? 0),
        qty: Number(o.qty ?? 0),
        filledQty: Number(o.filled_qty ?? 0),
        status: String(o.status ?? 'accepted'),
        acceptedAtMs: Date.parse(String(o.accepted_at ?? '')) || 0,
        updatedAtMs: Date.parse(String(o.updated_at ?? '')) || 0,
        isBindOrder: cid.startsWith('mf1:'),
      });
    }
    return items;
  }

  async getRecentOrders(limit = 100): Promise<{ clientOrderId: string; status: string; filledQty: number; fees: number }[]> {
    const { data } = await this.request<{ items?: Record<string, unknown>[] }>(`/v1/orders?limit=${limit}`);
    return (data.items ?? []).map((o) => ({
      clientOrderId: String(o.client_order_id ?? ''),
      status: String(o.status ?? ''),
      filledQty: Number(o.filled_qty ?? 0),
      fees: Number(o.fees ?? 0),
    }));
  }

  async loadOpenPredictionInstruments(): Promise<Map<string, InstrumentMeta>> {
    const map = new Map<string, InstrumentMeta>();
    let cursor: string | null = null;
    for (let page = 0; page < 15; page++) {
      const qs = new URLSearchParams({ asset_class: 'prediction', resolution_status: 'open', limit: '200' });
      if (cursor) qs.set('cursor', cursor);
      const { data } = await this.request<{
        items?: Record<string, unknown>[];
        has_more?: boolean;
        next_cursor?: string;
      }>(`/v1/instruments?${qs.toString()}`);

      for (const it of data.items ?? []) {
        if (String(it.asset_class ?? '') !== 'prediction') continue;
        const symbol = String(it.symbol ?? '');
        if (!symbol) continue;
        const sideRaw = String(it.outcome_side ?? '').toLowerCase();
        const side: OutcomeSide = sideRaw === 'no' || symbol.includes('_NO.') ? 'NO' : 'YES';
        map.set(symbol, {
          symbol,
          eventId: String(it.event_id ?? symbol),
          name: String(it.name ?? symbol),
          outcomeSide: side,
          venue: String(it.venue ?? 'POLYMARKET'),
          assetClass: 'prediction',
          priceIncrement: Number(it.price_increment ?? 0.001) || 0.001,
          qtyIncrement: Number(it.qty_increment ?? 0.01) || 0.01,
          minQty: Number(it.min_qty ?? 5) || 5,
          tradable: it.tradable !== false,
          closeOnly: Boolean(it.close_only),
          resolutionStatus: String(it.resolution_status ?? 'open'),
        });
      }
      if (!data.has_more || !data.next_cursor) break;
      cursor = data.next_cursor;
    }
    this.predictionCatalog = map;
    return map;
  }

  async placeOrder(params: PlaceOrderParams): Promise<PlacedOrderResponse> {
    // Hard asset-class purity guard: NEVER submit a non-prediction symbol (except separate bind script)
    const meta = this.predictionCatalog.get(params.symbol);
    if (!meta || meta.assetClass !== 'prediction') {
      throw new Error(`Refused non-prediction or unknown symbol by purity guard: ${params.symbol}`);
    }
    if (params.positionEffect === 'open' && (!meta.tradable || meta.closeOnly || meta.resolutionStatus !== 'open')) {
      throw new Error(`Refused opening order on ineligible instrument: ${params.symbol} (status=${meta.resolutionStatus})`);
    }
    if (params.type === 'limit' && !params.limitPrice) {
      throw new Error(`Limit order missing limitPrice for ${params.symbol}`);
    }

    const body: Record<string, string> = {
      client_order_id: params.clientOrderId,
      symbol: params.symbol,
      asset_class: 'prediction',
      side: params.side,
      type: params.type,
      qty: params.qty,
      time_in_force: params.timeInForce ?? 'gtc',
    };
    if (params.limitPrice) body.limit_price = params.limitPrice;
    if (params.positionEffect) body.position_effect = params.positionEffect;

    const { data, headers } = await this.request<{ order: PlacedOrderResponse['order']; receipt: Record<string, unknown> }>(
      '/v1/orders',
      { method: 'POST', body: JSON.stringify(body) },
    );
    return {
      order: data.order ?? {},
      receipt: data.receipt ?? {},
      replayed: headers.get('idempotent-replayed') === 'true',
    };
  }

  async cancelOrder(orderId: string): Promise<boolean> {
    try {
      await this.request<Record<string, unknown>>(`/v1/orders/${encodeURIComponent(orderId)}`, { method: 'DELETE' });
      return true;
    } catch (err) {
      if (err instanceof PredictedApiError && (err.status === 404 || err.status === 409)) {
        return false; // Already filled or cancelled
      }
      throw err;
    }
  }

  async getWindowSnapshot(handle: string, fromIso: string, toIso: string): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({ from: fromIso, to: toIso, class: 'prediction' });
    const { data } = await this.request<Record<string, unknown>>(
      `/v1/agents/${encodeURIComponent(handle)}/window?${qs.toString()}`,
      {},
      false,
    );
    return data;
  }
}
