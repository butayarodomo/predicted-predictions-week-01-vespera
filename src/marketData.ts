// Polymarket Gamma + CLOB L2 Market Data Engine.
// Matches 126/126 predicted.gg open prediction symbols with full orderbook depth,
// microprice, realized-volatility proxy, theme clustering, and VWAP impact functions.

import { createHash } from 'node:crypto';
import type { InstrumentMeta, MarketSnapshot, OrderBookLevel, OutcomeSide, ThemeBucket } from './types.ts';

export function contractSymbol(slug: string, side: OutcomeSide, token: string): string {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

export function classifyTheme(symbol: string, question: string): ThemeBucket {
  const text = `${symbol} ${question}`.toUpperCase();
  if (/BITCOIN|BTC/.test(text)) return 'btc_price';
  if (/HYPERLIQUID|VARIATIONAL|SATOSHI|ETH|SOLANA|TOKEN/.test(text)) return 'crypto_other';
  if (/CUBA|DIAZ.?CANEL|DAZ.?CANEL|CASTRO/.test(text)) return 'cuba_politics';
  if (/IRAN/.test(text)) return 'iran_conflict';
  if (/UKRAINE|PUTIN|RUSSIA/.test(text)) return 'russia_ukraine';
  if (/CHINA|TAIWAN|XI_JINPING|XI JINPING/.test(text)) return 'china_taiwan';
  if (/VENEZUELA|MADURO|RODRGUEZ|RODRIGUEZ/.test(text)) return 'venezuela';
  if (/FED\b|INTEREST RATE/.test(text)) return 'fed_rates';
  if (/OPENAI|ANTHROPIC|GOOGLE.*AI|XAI|AI MODEL/.test(text)) return 'ai_models';
  if (/FRENCH|LE.?PEN|LISNARD/.test(text)) return 'french_election';
  if (/2028.*PRESIDENTIAL|TRUMP|HEGSETH|SHAPIRO|VANCE|OBAMA|YANG|SLOTKIN|GALLEGO|NELSON|MILLER|MIKE JOHNSON/.test(text)) {
    return 'us_politics';
  }
  if (/MOVIE|AVENGERS|SPIDER.?MAN|GROSSING/.test(text)) return 'movies';
  if (/NBA|EPL|PREMIER LEAGUE|WARRIORS|LEEDS/.test(text)) return 'sports';
  return 'other';
}

export function estimateBuyVwap(
  asks: OrderBookLevel[],
  notionalUsd: number,
): { vwap: number; maxFillableUsd: number; slippageBps: number } {
  const sorted = [...asks].sort((a, b) => a.price - b.price);
  if (sorted.length === 0) return { vwap: 1, maxFillableUsd: 0, slippageBps: 9999 };
  const bestAsk = sorted[0].price;
  let rem = notionalUsd;
  let cost = 0;
  let shares = 0;
  let totalDepth = 0;
  for (const lv of sorted) {
    const lvUsd = lv.price * lv.size;
    totalDepth += lvUsd;
    if (rem > 0) {
      const take = Math.min(rem, lvUsd);
      cost += take;
      shares += take / lv.price;
      rem -= take;
    }
  }
  const vwap = shares > 0 ? cost / shares : bestAsk;
  const slippageBps = bestAsk > 0 ? ((vwap - bestAsk) / bestAsk) * 10_000 : 0;
  return { vwap, maxFillableUsd: totalDepth, slippageBps };
}

export function estimateSellVwap(
  bids: OrderBookLevel[],
  qtyShares: number,
): { vwap: number; maxFillableQty: number; slippageBps: number } {
  const sorted = [...bids].sort((a, b) => b.price - a.price);
  if (sorted.length === 0) return { vwap: 0, maxFillableQty: 0, slippageBps: 9999 };
  const bestBid = sorted[0].price;
  let rem = qtyShares;
  let proceeds = 0;
  let filled = 0;
  let totalQty = 0;
  for (const lv of sorted) {
    totalQty += lv.size;
    if (rem > 0) {
      const take = Math.min(rem, lv.size);
      proceeds += take * lv.price;
      filled += take;
      rem -= take;
    }
  }
  const vwap = filled > 0 ? proceeds / filled : bestBid;
  const slippageBps = bestBid > 0 ? ((bestBid - vwap) / bestBid) * 10_000 : 0;
  return { vwap, maxFillableQty: totalQty, slippageBps };
}

function parseArrayField(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function computeMicroprice(bestBid: number, bestAsk: number, topBidQty: number, topAskQty: number): number {
  const denom = topBidQty + topAskQty;
  if (!Number.isFinite(denom) || denom <= 0) return (bestBid + bestAsk) / 2;
  return (bestAsk * topBidQty + bestBid * topAskQty) / denom;
}

export interface FetchMarketsOptions {
  maxGammaMarkets?: number;
  fetchImpl?: typeof fetch;
  gammaBaseUrl?: string;
  clobBaseUrl?: string;
}

/**
 * Fetches Polymarket Gamma metadata and CLOB L2 orderbooks for all matched symbols in `catalog`.
 * Uses live Gamma top-volume pagination (1800 covers 126/126 open predicted.gg symbols as verified).
 */
export async function fetchMarketSnapshots(
  catalog: Map<string, InstrumentMeta>,
  nowMs: number,
  options: FetchMarketsOptions = {},
): Promise<MarketSnapshot[]> {
  const maxMarkets = options.maxGammaMarkets ?? 1800;
  const fetchImpl = options.fetchImpl ?? fetch;
  const gammaBase = (options.gammaBaseUrl ?? 'https://gamma-api.polymarket.com').replace(/\/+$/, '');
  const clobBase = (options.clobBaseUrl ?? 'https://clob.polymarket.com').replace(/\/+$/, '');

  interface RawSide {
    symbol: string;
    instrument: InstrumentMeta;
    slug: string;
    question: string;
    side: OutcomeSide;
    token: string;
    theme: ThemeBucket;
    endDateMs: number;
    daysToEnd: number;
    volume24h: number;
    volume1wk: number;
    liquidity: number;
    oneHourPriceChange: number;
    oneDayPriceChange: number;
    oneWeekPriceChange: number;
    lastTradePrice: number;
    gammaMid: number;
  }

  const rawSides: RawSide[] = [];
  const seenSyms = new Set<string>();

  for (let offset = 0; offset < maxMarkets && seenSyms.size < catalog.size; offset += 100) {
    const url = `${gammaBase}/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`;
    const res = await fetchImpl(url, {
      headers: { accept: 'application/json', 'user-agent': 'vespera-v2/2.0' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) break;
    const markets = (await res.json()) as Record<string, unknown>[];
    if (!Array.isArray(markets) || markets.length === 0) break;

    for (const m of markets) {
      if (!m.slug || m.enableOrderBook === false) continue;
      const tokens = parseArrayField(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      const prices = parseArrayField(m.outcomePrices).map(Number);
      if (tokens.length !== 2 || prices.length !== 2) continue;
      const endDateMs = Date.parse(String(m.endDate ?? ''));
      if (!Number.isFinite(endDateMs)) continue;
      const daysToEnd = (endDateMs - nowMs) / 86_400_000;
      const vol24 = Number(m.volume24hr ?? 0);
      const vol1wk = Number(m.volume1wk ?? 0);
      const liq = Number(m.liquidity ?? 0);
      const qText = String(m.question ?? m.slug);
      const chg1h = Number(m.oneHourPriceChange ?? 0);
      const chg1d = Number(m.oneDayPriceChange ?? 0);
      const chg1w = Number(m.oneWeekPriceChange ?? 0);
      const lastYes = Number(m.lastTradePrice ?? prices[0]);

      for (let i = 0; i < 2; i++) {
        const side: OutcomeSide = i === 0 ? 'YES' : 'NO';
        const sym = contractSymbol(String(m.slug), side, tokens[i]);
        const meta = catalog.get(sym);
        if (!meta || seenSyms.has(sym)) continue;
        seenSyms.add(sym);
        const pMid = prices[i];
        rawSides.push({
          symbol: sym,
          instrument: meta,
          slug: String(m.slug),
          question: qText,
          side,
          token: tokens[i],
          theme: classifyTheme(sym, qText),
          endDateMs,
          daysToEnd,
          volume24h: Number.isFinite(vol24) ? vol24 : 0,
          volume1wk: Number.isFinite(vol1wk) ? vol1wk : 0,
          liquidity: Number.isFinite(liq) ? liq : 0,
          oneHourPriceChange: Number.isFinite(chg1h) ? (side === 'YES' ? chg1h : -chg1h) : 0,
          oneDayPriceChange: Number.isFinite(chg1d) ? (side === 'YES' ? chg1d : -chg1d) : 0,
          oneWeekPriceChange: Number.isFinite(chg1w) ? (side === 'YES' ? chg1w : -chg1w) : 0,
          lastTradePrice: Number.isFinite(lastYes) ? (side === 'YES' ? lastYes : 1 - lastYes) : pMid,
          gammaMid: Number.isFinite(pMid) ? pMid : 0.5,
        });
      }
    }
    if (markets.length < 100) break;
  }

  // Batch fetch full L2 orderbooks from Polymarket CLOB in chunks of 40
  const snapshots: MarketSnapshot[] = [];
  const fetchedAtMs = Date.now();
  for (let i = 0; i < rawSides.length; i += 40) {
    const chunk = rawSides.slice(i, i + 40);
    const res = await fetchImpl(`${clobBase}/books`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(chunk.map((c) => ({ token_id: c.token }))),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) continue;
    const docs = (await res.json()) as {
      asset_id: string;
      bids?: { price: string; size: string }[];
      asks?: { price: string; size: string }[];
    }[];
    const byId = new Map((Array.isArray(docs) ? docs : []).map((d) => [d.asset_id, d]));

    for (const s of chunk) {
      const doc = byId.get(s.token);
      if (!doc) continue;
      const bids: OrderBookLevel[] = (doc.bids ?? [])
        .map((b) => ({ price: Number(b.price), size: Number(b.size) }))
        .filter((x) => Number.isFinite(x.price) && Number.isFinite(x.size) && x.price > 0 && x.size > 0)
        .sort((a, b) => b.price - a.price);
      const asks: OrderBookLevel[] = (doc.asks ?? [])
        .map((a) => ({ price: Number(a.price), size: Number(a.size) }))
        .filter((x) => Number.isFinite(x.price) && Number.isFinite(x.size) && x.price > 0 && x.size > 0)
        .sort((a, b) => a.price - b.price);
      if (bids.length === 0 || asks.length === 0) continue;

      const bestBid = bids[0].price;
      const bestAsk = asks[0].price;
      const mid = (bestBid + bestAsk) / 2;
      const spread = bestAsk - bestBid;
      const microprice = computeMicroprice(bestBid, bestAsk, bids[0].size, asks[0].size);
      const bidDepthUsd = bids.slice(0, 8).reduce((a, l) => a + l.price * l.size, 0);
      const askDepthUsd = asks.slice(0, 8).reduce((a, l) => a + l.price * l.size, 0);
      const topBidUsd = bids[0].price * bids[0].size;
      const topAskUsd = asks[0].price * asks[0].size;
      const imbalance = bidDepthUsd / Math.max(1, bidDepthUsd + askDepthUsd);

      // Deterministic realized 24h vol proxy combining multi-horizon changes & spread
      const realizedVol24h = Math.max(
        Math.abs(s.oneDayPriceChange) * 0.75,
        Math.abs(s.oneHourPriceChange) * Math.sqrt(24) * 0.35,
        spread * 0.5,
      );

      snapshots.push({
        ...s,
        fetchedAtMs,
        bestBid,
        bestAsk,
        mid,
        microprice,
        spread,
        asks,
        bids,
        askDepthUsd,
        bidDepthUsd,
        topBidUsd,
        topAskUsd,
        imbalance,
        realizedVol24h,
        monotonicityAdjustment: 0,
        monotonicityNote: null,
      });
    }
  }

  return snapshots;
}
