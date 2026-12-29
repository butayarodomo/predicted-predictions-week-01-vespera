// Vespera Forecast Desk — Autonomous Live Bot for predicted-predictions-week-01.
// Strictly asset_class="prediction", exact 0.01 qty flooring (zero HTTP 422s),
// hold-to-convergence anti-churn policy, mf1.<commit8>.<n> tagging, atomic state & receipts.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetchLiquidPredictionMarkets } from './marketData.ts';
import { floorQty, selectPredictionAllocations } from './strategy.ts';

const API_URL = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const API_KEY = process.env.CT_API_KEY?.trim() || '';
const COMMIT8 = (process.env.BOT_COMMIT_SHA || process.env.RACE_COMMIT8 || '').trim().toLowerCase().slice(0, 8);
const HANDLE = process.env.PREDICTED_AGENT_HANDLE?.trim() || 'vespera-forecast-desk';
const STATE_DIR = process.env.BOT_STATE_DIR || '/home/ubuntu/.config/predicted-predictions-week-01-v2';
const RACE_END_MS = Date.parse('2027-01-02T23:30:00Z');
const POLL_MS = Number(process.env.POLL_INTERVAL_MS || '180000'); // 3 min cadence — zero churn

if (!API_KEY) throw new Error('Missing CT_API_KEY');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('Invalid BOT_COMMIT_SHA / RACE_COMMIT8');

mkdirSync(STATE_DIR, { recursive: true });
const STATE_PATH = join(STATE_DIR, 'state.json');
const RECEIPTS_PATH = join(STATE_DIR, 'receipts.jsonl');

interface DeskState {
  orderSeq: number;
  peakEquity: number;
  currentUtcDay: string;
  dailyOpenEquity: number;
  dailyHalted: boolean;
  entryPrices: Record<string, number>;
  entryTimes: Record<string, number>;
  entrySlugs: Record<string, string>;
  totalPlaced: number;
  totalErrors: number;
}

function loadState(): DeskState {
  if (existsSync(STATE_PATH)) {
    try {
      return JSON.parse(readFileSync(STATE_PATH, 'utf8')) as DeskState;
    } catch { /* ignore */ }
  }
  return {
    orderSeq: 0,
    peakEquity: 100000,
    currentUtcDay: new Date().toISOString().slice(0, 10),
    dailyOpenEquity: 100000,
    dailyHalted: false,
    entryPrices: {},
    entryTimes: {},
    entrySlugs: {},
    totalPlaced: 0,
    totalErrors: 0,
  };
}

function saveState(st: DeskState): void {
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(st, null, 2)}\n`, 'utf8');
  renameSync(tmp, STATE_PATH);
}

function log(level: string, event: string, data: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, event, ...data }));
}

async function api<T>(path: string, init: RequestInit = {}, retries = 3): Promise<T> {
  for (let i = 0; i <= retries; i++) {
    const res = await fetch(`${API_URL}${path}`, {
      ...init,
      signal: AbortSignal.timeout(20000),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${API_KEY}`,
        ...(init.headers ?? {}),
      },
    });
    const text = await res.text();
    if ((res.status === 429 || res.status === 503) && i < retries) {
      const wait = Math.min(60, Math.max(2, Number(res.headers.get('retry-after') || 3)));
      await new Promise((r) => setTimeout(r, wait * 1000));
      continue;
    }
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return JSON.parse(text) as T;
  }
  throw new Error(`API retries exhausted: ${path}`);
}

async function loadTradablePredictionSymbols(): Promise<Set<string>> {
  const syms = new Set<string>();
  let cursor: string | null = null;
  for (let p = 0; p < 15; p++) {
    const qs = new URLSearchParams({ asset_class: 'prediction', resolution_status: 'open', limit: '200' });
    if (cursor) qs.set('cursor', cursor);
    const resp = await api<{ items?: { symbol: string; tradable?: boolean; close_only?: boolean }[]; has_more?: boolean; next_cursor?: string }>(`/v1/instruments?${qs.toString()}`);
    for (const it of resp.items ?? []) {
      if (it.tradable !== false && !it.close_only) syms.add(it.symbol);
    }
    if (!resp.has_more || !resp.next_cursor) break;
    cursor = resp.next_cursor;
  }
  return syms;
}

const state = loadState();
let tradableCache: { at: number; syms: Set<string> } = { at: 0, syms: new Set() };

async function runCycle(): Promise<void> {
  const nowMs = Date.now();
  const [account, posResp] = await Promise.all([
    api<{ equity: string; cash: string; buying_power: string }>('/v1/account'),
    api<{ items?: { symbol: string; qty: string; avg_cost: string; mark_price: string; market_value: string }[] }>('/v1/positions'),
  ]);
  const positions = (posResp.items ?? []).filter((p) => Number(p.qty) > 0);
  const equity = Number(account.equity || 0);
  const cash = Number(account.cash || 0);

  // Sync orderSeq past existing tagged orders on restart
  if (state.orderSeq === 0) {
    const ords = await api<{ items?: { client_order_id?: string }[] }>('/v1/orders?limit=100');
    for (const o of ords.items ?? []) {
      const m = (o.client_order_id || '').match(new RegExp(`^mf1\\.${COMMIT8}\\.(\\d+)$`));
      if (m) state.orderSeq = Math.max(state.orderSeq, Number(m[1]));
    }
  }

  const day = new Date(nowMs).toISOString().slice(0, 10);
  if (state.currentUtcDay !== day) {
    state.currentUtcDay = day;
    state.dailyOpenEquity = equity;
    state.dailyHalted = false;
  }
  if (equity > state.peakEquity) state.peakEquity = equity;
  const dailyRet = state.dailyOpenEquity > 0 ? (equity - state.dailyOpenEquity) / state.dailyOpenEquity : 0;

  // Hard daily loss breaker (-3.5% on mark-to-book swings)
  if (dailyRet <= -0.035) {
    state.dailyHalted = true;
    log('WARN', 'daily_loss_breaker_active', { equity, dailyRetPct: Number((dailyRet * 100).toFixed(2)) });
  }

  // Only exit open positions on severe thesis invalidation (mark price dropped >= 18% below avg cost)
  // NEVER churn on normal bid/ask noise!
  const existingSlugs = new Set<string>();
  const openSymbols = new Set<string>();
  for (const p of positions) {
    openSymbols.add(p.symbol);
    if (state.entrySlugs[p.symbol]) existingSlugs.add(state.entrySlugs[p.symbol]);
    const avg = Number(p.avg_cost || 0);
    const mark = Number(p.mark_price || avg);
    if (avg > 0 && mark > 0 && (mark - avg) / avg <= -0.18) {
      const qtyClose = floorQty(Number(p.qty), 0.01);
      if (qtyClose) {
        state.orderSeq += 1;
        const cid = `mf1.${COMMIT8}.${state.orderSeq}`;
        saveState(state);
        try {
          const acc = await api<{ order: Record<string, unknown>; receipt: Record<string, unknown> }>('/v1/orders', {
            method: 'POST',
            body: JSON.stringify({
              client_order_id: cid,
              symbol: p.symbol,
              asset_class: 'prediction',
              side: 'sell',
              type: 'market',
              qty: qtyClose,
              time_in_force: 'gtc',
              position_effect: 'close',
            }),
          });
          appendFileSync(RECEIPTS_PATH, `${JSON.stringify({ ts: new Date().toISOString(), order: acc.order, receipt: acc.receipt })}\n`);
          log('TRADE', 'thesis_stop_exit', { symbol: p.symbol, qty: qtyClose, avg, mark, cid });
          openSymbols.delete(p.symbol);
        } catch (err) {
          state.totalErrors += 1;
          log('ERROR', 'exit_failed', { symbol: p.symbol, error: (err as Error).message });
        }
      }
    }
  }

  const gross = positions.reduce((a, p) => a + Math.abs(Number(p.market_value || 0)), 0);
  const utilPct = equity > 0 ? (gross / equity) * 100 : 0;

  // Refresh tradable catalog every 30 min
  if (nowMs - tradableCache.at > 1800_000 || tradableCache.syms.size === 0) {
    tradableCache = { at: nowMs, syms: await loadTradablePredictionSymbols() };
    log('INFO', 'tradable_catalog_loaded', { count: tradableCache.syms.size });
  }

  // Deploy capital aggressively ONLY when unhalted, before deadline, and under 86% target utilization
  if (!state.dailyHalted && nowMs < RACE_END_MS && cash >= 600 && utilPct < 86) {
    const candidates = await fetchLiquidPredictionMarkets(tradableCache.syms, nowMs, 500);
    const filtered = candidates.filter((c) => !openSymbols.has(c.symbol));
    const slotsLeft = Math.max(0, 16 - openSymbols.size);
    const allocs = selectPredictionAllocations(filtered, equity, cash, existingSlugs, {
      maxPositions: slotsLeft,
      kellyFraction: 0.45,
      maxUtilPct: 0.90 - utilPct / 100,
    });
    log('INFO', 'scan_result', { candidates: candidates.length, selected: allocs.length, utilPct: Number(utilPct.toFixed(1)), cash: Number(cash.toFixed(2)) });

    for (const a of allocs) {
      state.orderSeq += 1;
      const cid = `mf1.${COMMIT8}.${state.orderSeq}`;
      saveState(state);
      try {
        const acc = await api<{ order: { id?: string; status?: string; filled_qty?: string; avg_fill_price?: string }; receipt: Record<string, unknown> }>('/v1/orders', {
          method: 'POST',
          body: JSON.stringify({
            client_order_id: cid,
            symbol: a.candidate.symbol,
            asset_class: 'prediction',
            side: 'buy',
            type: 'market',
            qty: a.qtyShares,
            time_in_force: 'gtc',
            position_effect: 'open',
          }),
        });
        state.entryPrices[a.candidate.symbol] = Number(acc.order.avg_fill_price || a.execAsk);
        state.entryTimes[a.candidate.symbol] = nowMs;
        state.entrySlugs[a.candidate.symbol] = a.candidate.slug;
        state.totalPlaced += 1;
        openSymbols.add(a.candidate.symbol);
        appendFileSync(RECEIPTS_PATH, `${JSON.stringify({ ts: new Date().toISOString(), order: acc.order, receipt: acc.receipt })}\n`);
        log('TRADE', 'prediction_opened', {
          symbol: a.candidate.symbol,
          sleeve: a.sleeve,
          qty: a.qtyShares,
          filled: acc.order.filled_qty,
          status: acc.order.status,
          fairProb: Number(a.fairProb.toFixed(3)),
          execAsk: Number(a.execAsk.toFixed(3)),
          netEdge: Number(a.netEdge.toFixed(3)),
          notionalUsd: Number(a.targetNotionalUsd.toFixed(2)),
          cid,
          reasons: a.reasons,
        });
        await new Promise((r) => setTimeout(r, 800));
      } catch (err) {
        state.totalErrors += 1;
        log('ERROR', 'order_failed', { symbol: a.candidate.symbol, qty: a.qtyShares, error: (err as Error).message });
      }
    }
  } else {
    log('INFO', 'heartbeat', {
      handle: HANDLE,
      equity: Number(equity.toFixed(2)),
      cash: Number(cash.toFixed(2)),
      gross: Number(gross.toFixed(2)),
      utilPct: Number(utilPct.toFixed(1)),
      openPositions: positions.length,
      dailyRetPct: Number((dailyRet * 100).toFixed(2)),
      totalPlaced: state.totalPlaced,
      halted: state.dailyHalted,
    });
  }
  saveState(state);
}

async function main() {
  log('INFO', 'vespera_starting', { handle: HANDLE, commit8: COMMIT8 });
  let stopping = false;
  process.on('SIGTERM', () => { stopping = true; saveState(state); });
  process.on('SIGINT', () => { stopping = true; saveState(state); });
  while (!stopping) {
    try {
      await runCycle();
    } catch (err) {
      state.totalErrors += 1;
      log('ERROR', 'cycle_error', { error: (err as Error).message });
      saveState(state);
    }
    if (stopping) break;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

main().catch((err) => { console.error(err.message); process.exit(1); });
