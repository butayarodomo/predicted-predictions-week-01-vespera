// Causal Walk-Forward Out-of-Sample Backtest & Stress Test Suite.
// Uses historical hourly price series (diagnostic only; zero ML training!) with
// strict t -> t+1 causal execution, Polymarket fee curve, spread slippage, and stress shocks.

import { computeMaxDrawdown, computeMppm, DEFAULT_DAILY_RF } from './mppm.ts';
import { estimateTakerFeePerShare, logit, sigmoid } from './probability.ts';

interface HistSeries {
  slug: string;
  side: 'YES' | 'NO';
  points: { atMs: number; price: number }[];
  endOutcome: number | null; // 1 = YES resolved, 0 = NO resolved, null = unresolved mark
}

export interface BacktestMetrics {
  label: string;
  marketsUsed: number;
  dailySplits: number;
  startEquity: number;
  endEquity: number;
  totalReturnPct: number;
  maxDrawdownPct: number;
  mppmGamma10: number;
  mppmGamma3: number;
  trades: number;
  feesPaidUsd: number;
  winRatePct: number;
}

const SAMPLE_MARKETS: { slug: string; theme: string; endOutcome: number | null }[] = [
  { slug: 'will-the-us-invade-cuba-in-2026', theme: 'cuba', endOutcome: null },
  { slug: 'cuban-regime-falls-in-2026', theme: 'cuba', endOutcome: null },
  { slug: 'will-the-us-invade-iran-before-2027', theme: 'iran', endOutcome: null },
  { slug: 'will-china-invade-taiwan-before-2027', theme: 'china', endOutcome: null },
  { slug: 'putin-out-before-2027', theme: 'ru_ua', endOutcome: null },
  { slug: 'russia-x-ukraine-ceasefire-by-december-31-2026', theme: 'ru_ua', endOutcome: null },
  { slug: 'will-bitcoin-dip-to-40000-by-december-31-2026', theme: 'btc', endOutcome: null },
  { slug: 'will-bitcoin-dip-to-35000-by-december-31-2026', theme: 'btc', endOutcome: null },
  { slug: 'will-openai-have-the-best-ai-model-at-the-end-of-december-2026', theme: 'ai', endOutcome: null },
  { slug: 'us-x-iran-effective-ceasefire-continues-through-december-31-2026', theme: 'iran', endOutcome: null },
  { slug: 'will-variational-launch-a-token-by-december-31-2026', theme: 'crypto', endOutcome: null },
  { slug: 'will-satoshi-move-any-bitcoin-in-2026', theme: 'btc', endOutcome: null },
];

async function fetchSeries(slug: string): Promise<HistSeries | null> {
  try {
    const res = await fetch(`https://api.predicted.gg/v1/assets/prediction/${encodeURIComponent(slug)}/prices?window=30d`, {
      headers: { accept: 'application/json', 'user-agent': 'vespera-backtest/2.0' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { points?: { at: string; price: string }[] };
    const pts = (data.points ?? [])
      .map((p) => ({ atMs: Date.parse(p.at), price: Number(p.price) }))
      .filter((p) => Number.isFinite(p.atMs) && Number.isFinite(p.price) && p.price > 0.001 && p.price < 0.999)
      .sort((a, b) => a.atMs - b.atMs);
    if (pts.length < 48) return null;
    return { slug, side: 'YES', points: pts, endOutcome: null };
  } catch {
    return null;
  }
}

export function simulateCausalWalkForward(
  seriesList: HistSeries[],
  options: {
    label: string;
    startIdxFrac?: number;
    endIdxFrac?: number;
    makerShare?: number; // fraction of entries filled passively at $0 fee
    feeMultiplier?: number;
    slippageBps?: number;
    upsetShock?: boolean; // force 1 held favorite to drop -35% during stress test
    spreadAdd?: number;
    kellyFraction?: number;
    maxPerMarketPct?: number;
  },
): BacktestMetrics {
  const startEquity = 100_000;
  let cash = startEquity;
  const positions = new Map<string, { qty: number; avg: number; side: 'YES' | 'NO'; entryIdx: number }>();
  const makerShare = options.makerShare ?? 0.65;
  const feeMult = options.feeMultiplier ?? 1.0;
  const slip = (options.slippageBps ?? 15) / 10_000;
  const spreadAdd = options.spreadAdd ?? 0.004;
  const kellyFrac = options.kellyFraction ?? 0.35;
  const maxPerMkt = options.maxPerMarketPct ?? 0.10;

  // Align common hourly timestamps across available series
  const mapBySeries = seriesList.map((s) => new Map(s.points.map((p) => [p.atMs, p.price])));
  const allTs = [...new Set(seriesList.flatMap((s) => s.points.map((p) => p.atMs)))].sort((a, b) => a - b);
  const sIdx = Math.max(24, Math.floor(allTs.length * (options.startIdxFrac ?? 0.5)));
  const eIdx = Math.min(allTs.length - 1, Math.floor(allTs.length * (options.endIdxFrac ?? 1.0)));

  let trades = 0;
  let feesPaid = 0;
  let wins = 0;
  let closed = 0;

  const dailyOpen = new Map<string, number>();
  const dailyClose = new Map<string, number>();
  const equitySeries: number[] = [];

  const getPrice = (i: number, ts: number, prev: number | null): number | null => {
    const v = mapBySeries[i].get(ts);
    return v !== undefined ? v : prev;
  };

  const lastPrices: (number | null)[] = seriesList.map(() => null);
  for (let t = 0; t < sIdx; t++) {
    for (let i = 0; i < seriesList.length; i++) {
      lastPrices[i] = getPrice(i, allTs[t], lastPrices[i]);
    }
  }

  for (let t = sIdx; t < eIdx; t++) {
    const ts = allTs[t];
    const nextTs = allTs[t + 1];
    const day = new Date(ts).toISOString().slice(0, 10);

    // Update current prices (causal: only <= ts visible)
    const curPrices: (number | null)[] = lastPrices.map((lp, i) => {
      const p = getPrice(i, ts, lp);
      lastPrices[i] = p;
      return p;
    });

    // Portfolio mark-to-market equity
    let mktVal = 0;
    for (const [slug, pos] of positions) {
      const idx = seriesList.findIndex((s) => s.slug === slug);
      const yesPx = curPrices[idx] ?? 0.5;
      let sidePx = pos.side === 'YES' ? yesPx : 1 - yesPx;
      if (options.upsetShock && idx === 0 && t === Math.floor((sIdx + eIdx) / 2)) {
        sidePx = Math.max(0.05, sidePx * 0.65);
      }
      mktVal += pos.qty * sidePx;
    }
    const equity = cash + mktVal;
    equitySeries.push(equity);
    if (!dailyOpen.has(day)) dailyOpen.set(day, equity);
    dailyClose.set(day, equity);

    // Evaluate causal entry & stop signals using price at t, executing at t+1!
    for (let i = 0; i < seriesList.length; i++) {
      const yesNow = curPrices[i];
      if (yesNow === null) continue;
      const slug = seriesList[i].slug;
      const held = positions.get(slug);
      const side: 'YES' | 'NO' = yesNow >= 0.5 ? 'YES' : 'NO';
      const pNow = side === 'YES' ? yesNow : 1 - yesNow;

      // Look back 24 hours causally
      const prevTs = allTs[Math.max(0, t - 24)];
      const yesPrev = mapBySeries[i].get(prevTs) ?? yesNow;
      const pPrev = side === 'YES' ? yesPrev : 1 - yesPrev;
      const d1d = pNow - pPrev;

      // Next-bar execution price (prevents look-ahead bias!)
      const yesNext = mapBySeries[i].get(nextTs);
      if (yesNext === undefined) continue;
      let pNext = side === 'YES' ? yesNext : 1 - yesNext;
      if (options.upsetShock && i === 0 && t >= Math.floor((sIdx + eIdx) / 2)) {
        pNext = Math.max(0.05, pNext * 0.65);
      }

      if (held) {
        const curSidePx = held.side === 'YES' ? yesNow : 1 - yesNow;
        const execExitPx = Math.max(0.01, (held.side === 'YES' ? yesNext : 1 - yesNext) * (1 - slip) - spreadAdd * 0.5);
        // Stop-loss on -18% thesis invalidation
        if (curSidePx <= held.avg * 0.82) {
          const fee = held.qty * estimateTakerFeePerShare(execExitPx) * feeMult;
          cash += held.qty * execExitPx - fee;
          feesPaid += fee;
          trades += 1;
          closed += 1;
          if (execExitPx > held.avg) wins += 1;
          positions.delete(slug);
        }
        continue;
      }

      // Deterministic Vespera v2 carry rule (no lookahead)
      if (pNow >= 0.78 && pNow <= 0.995 && d1d >= -0.05 && cash >= 500) {
        const fairProb = Math.min(0.9985, sigmoid(logit(pNow) + 0.36 + Math.max(0, d1d) * 0.8));
        const edge = fairProb - pNow;
        if (edge < 0.003) continue;
        const kellyFull = Math.max(0, edge / Math.max(0.01, 1 - pNow));
        const alloc = Math.min(equity * maxPerMkt, equity * kellyFull * kellyFrac, cash * 0.95);
        if (alloc < 300) continue;

        const isMaker = (i + t) % 100 < makerShare * 100;
        const entryPx = isMaker
          ? Math.max(0.01, pNext - spreadAdd * 0.25)
          : Math.min(0.999, pNext * (1 + slip) + spreadAdd * 0.5);
        const qty = Math.floor((alloc / entryPx) * 100) / 100;
        if (qty < 5) continue;
        const fee = isMaker ? 0 : qty * estimateTakerFeePerShare(entryPx) * feeMult;
        if (qty * entryPx + fee > cash) continue;
        cash -= qty * entryPx + fee;
        feesPaid += fee;
        trades += 1;
        positions.set(slug, { qty, avg: entryPx, side, entryIdx: t });
      }
    }
  }

  // Final mark
  let endMktVal = 0;
  for (const [slug, pos] of positions) {
    const idx = seriesList.findIndex((s) => s.slug === slug);
    const yesPx = lastPrices[idx] ?? 0.5;
    let sidePx = pos.side === 'YES' ? yesPx : 1 - yesPx;
    if (options.upsetShock && idx === 0) sidePx = Math.max(0.05, sidePx * 0.65);
    endMktVal += pos.qty * sidePx;
    if (sidePx >= pos.avg) wins += 1;
    closed += 1;
  }
  const endEquity = cash + endMktVal;
  const splits = [...dailyOpen.keys()].sort().map((d) => {
    const o = dailyOpen.get(d)!;
    const c = dailyClose.get(d)!;
    return { returnPct: o > 0 ? (c - o) / o : 0, rf: DEFAULT_DAILY_RF };
  });

  return {
    label: options.label,
    marketsUsed: seriesList.length,
    dailySplits: splits.length,
    startEquity,
    endEquity: Number(endEquity.toFixed(2)),
    totalReturnPct: Number((((endEquity - startEquity) / startEquity) * 100).toFixed(3)),
    maxDrawdownPct: Number((computeMaxDrawdown([startEquity, ...equitySeries, endEquity]) * 100).toFixed(3)),
    mppmGamma10: Number(computeMppm(splits, 10).toFixed(4)),
    mppmGamma3: Number(computeMppm(splits, 3).toFixed(4)),
    trades,
    feesPaidUsd: Number(feesPaid.toFixed(2)),
    winRatePct: closed > 0 ? Number(((wins / closed) * 100).toFixed(1)) : 0,
  };
}

async function runCli(): Promise<void> {
  console.log('Fetching historical hourly price series for diagnostic causal walk-forward evaluation...');
  const fetched = (await Promise.all(SAMPLE_MARKETS.map((m) => fetchSeries(m.slug)))).filter(
    (x): x is HistSeries => x !== null,
  );
  if (fetched.length < 3) {
    console.error(`Insufficient historical series fetched (${fetched.length})`);
    process.exit(1);
  }
  console.log(`Loaded ${fetched.length}/${SAMPLE_MARKETS.length} series.\n`);

  const scenarios: BacktestMetrics[] = [
    simulateCausalWalkForward(fetched, { label: 'In-Sample (First 50%)', startIdxFrac: 0.1, endIdxFrac: 0.55, makerShare: 0.65 }),
    simulateCausalWalkForward(fetched, { label: 'Out-of-Sample (Last 45%, Base v2)', startIdxFrac: 0.55, endIdxFrac: 1.0, makerShare: 0.65 }),
    simulateCausalWalkForward(fetched, { label: 'OOS Taker-Only (v1-like, 0% maker)', startIdxFrac: 0.55, endIdxFrac: 1.0, makerShare: 0.0 }),
    simulateCausalWalkForward(fetched, { label: 'OOS 2x Fee Stress', startIdxFrac: 0.55, endIdxFrac: 1.0, makerShare: 0.50, feeMultiplier: 2.0 }),
    simulateCausalWalkForward(fetched, { label: 'OOS Liquidity Shock (3x spread/slip)', startIdxFrac: 0.55, endIdxFrac: 1.0, makerShare: 0.40, slippageBps: 45, spreadAdd: 0.012 }),
    simulateCausalWalkForward(fetched, { label: 'OOS Favorite Upset (-35% shock)', startIdxFrac: 0.55, endIdxFrac: 1.0, makerShare: 0.65, upsetShock: true }),
  ];

  console.table(scenarios);
  console.log('\nNote: Diagnostic historical evaluation only (zero ML training). Local MPPM estimates != sealed official make.fun score.');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runCli().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
