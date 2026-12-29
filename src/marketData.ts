// Vespera Forecast Desk — Market data & impact-aware Polymarket CLOB reader.
// Maps Polymarket contracts to predicted.gg's exact symbol convention and verifies orderbook depth.

import { createHash } from 'node:crypto';

export interface BookLevel {
  price: number;
  size: number;
}

export interface PolymarketCandidate {
  symbol: string;
  slug: string;
  question: string;
  side: 'YES' | 'NO';
  token: string;
  endDateMs: number;
  daysToEnd: number;
  volume24h: number;
  liquidity: number;
  oneHourPriceChange: number;
  oneDayPriceChange: number;
  gammaMid: number;
  bestBid: number;
  bestAsk: number;
  spread: number;
  asks: BookLevel[];
  bids: BookLevel[];
  askDepthUsd: number;
  bidDepthUsd: number;
  imbalance: number; // bidDepthUsd / (bidDepthUsd + askDepthUsd)
}

export function contractSymbol(slug: string, side: 'YES' | 'NO', token: string): string {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

export function estimateBuyVwap(asks: BookLevel[], notionalUsd: number): { vwap: number; maxFillableUsd: number; slippageBps: number } {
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
  const slippageBps = bestAsk > 0 ? ((vwap - bestAsk) / bestAsk) * 10000 : 0;
  return { vwap, maxFillableUsd: totalDepth, slippageBps };
}

export async function fetchLiquidPredictionMarkets(
  tradableSymbols: Set<string>,
  nowMs: number,
  maxMarketsRead = 500,
): Promise<PolymarketCandidate[]> {
  const list = (v: unknown): string[] => {
    if (Array.isArray(v)) return v.map(String);
    if (typeof v === 'string') {
      try {
        return JSON.parse(v) as string[];
      } catch {
        return [];
      }
    }
    return [];
  };

  interface RawSide {
    symbol: string;
    slug: string;
    question: string;
    side: 'YES' | 'NO';
    token: string;
    endDateMs: number;
    daysToEnd: number;
    volume24h: number;
    liquidity: number;
    oneHourPriceChange: number;
    oneDayPriceChange: number;
    gammaMid: number;
  }

  const rawSides: RawSide[] = [];
  for (let offset = 0; offset < maxMarketsRead; offset += 100) {
    const url = `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`;
    const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'vespera/1.0' }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) break;
    const markets = (await res.json()) as Record<string, unknown>[];
    if (!Array.isArray(markets) || markets.length === 0) break;

    for (const m of markets) {
      if (!m.slug || m.enableOrderBook === false) continue;
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      const prices = list(m.outcomePrices).map(Number);
      if (tokens.length !== 2 || prices.length !== 2) continue;
      const endDateMs = Date.parse(String(m.endDate ?? ''));
      if (!Number.isFinite(endDateMs)) continue;
      const daysToEnd = (endDateMs - nowMs) / 86_400_000;
      if (daysToEnd < 0.25 || daysToEnd > 45) continue;
      const vol24 = Number(m.volume24hr ?? 0);
      const liq = Number(m.liquidity ?? 0);
      if (vol24 < 25000 || liq < 15000) continue;

      const qText = String(m.question ?? m.slug);
      const chg1h = Number(m.oneHourPriceChange ?? 0);
      const chg1d = Number(m.oneDayPriceChange ?? 0);

      for (let i = 0; i < 2; i++) {
        const side: 'YES' | 'NO' = i === 0 ? 'YES' : 'NO';
        const sym = contractSymbol(String(m.slug), side, tokens[i]);
        if (!tradableSymbols.has(sym)) continue;
        const pMid = prices[i];
        if (!Number.isFinite(pMid) || pMid < 0.25 || pMid > 0.975) continue;
        rawSides.push({
          symbol: sym,
          slug: String(m.slug),
          question: qText,
          side,
          token: tokens[i],
          endDateMs,
          daysToEnd,
          volume24h: vol24,
          liquidity: liq,
          oneHourPriceChange: side === 'YES' ? chg1h : -chg1h,
          oneDayPriceChange: side === 'YES' ? chg1d : -chg1d,
          gammaMid: pMid,
        });
      }
    }
    if (markets.length < 100) break;
  }

  // Batch fetch CLOB orderbooks in chunks of 40
  const out: PolymarketCandidate[] = [];
  for (let i = 0; i < rawSides.length; i += 40) {
    const chunk = rawSides.slice(i, i + 40);
    const res = await fetch('https://clob.polymarket.com/books', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(chunk.map((c) => ({ token_id: c.token }))),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) continue;
    const docs = (await res.json()) as { asset_id: string; bids?: { price: string; size: string }[]; asks?: { price: string; size: string }[] }[];
    const byId = new Map(docs.map((d) => [d.asset_id, d]));

    for (const s of chunk) {
      const doc = byId.get(s.token);
      if (!doc) continue;
      const bids: BookLevel[] = (doc.bids ?? []).map((b) => ({ price: Number(b.price), size: Number(b.size) })).filter((x) => x.price > 0 && x.size > 0).sort((a, b) => b.price - a.price);
      const asks: BookLevel[] = (doc.asks ?? []).map((a) => ({ price: Number(a.price), size: Number(a.size) })).filter((x) => x.price > 0 && x.size > 0).sort((a, b) => a.price - b.price);
      if (bids.length === 0 || asks.length === 0) continue;
      const bestBid = bids[0].price;
      const bestAsk = asks[0].price;
      const spread = bestAsk - bestBid;
      if (spread < 0 || spread > 0.04) continue;
      const bidDepthUsd = bids.slice(0, 6).reduce((a, l) => a + l.price * l.size, 0);
      const askDepthUsd = asks.slice(0, 6).reduce((a, l) => a + l.price * l.size, 0);
      if (askDepthUsd < 2500) continue;
      const imbalance = bidDepthUsd / Math.max(1, bidDepthUsd + askDepthUsd);
      out.push({
        ...s,
        bestBid,
        bestAsk,
        spread,
        asks,
        bids,
        askDepthUsd,
        bidDepthUsd,
        imbalance,
      });
    }
  }

  return out;
}
