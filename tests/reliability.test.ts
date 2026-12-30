import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import { OrderManager } from '../src/orderManager.ts';
import { PredictedClient } from '../src/predictedClient.ts';
import { StateStore } from '../src/stateStore.ts';
import type { ActiveOrder, AllocationPlan, InstrumentMeta, MarketSnapshot } from '../src/types.ts';

function startMockServer(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((res) => srv.close(() => res())),
      });
    });
  });
}

function sampleMarket(symbol: string): MarketSnapshot {
  const inst: InstrumentMeta = {
    symbol,
    eventId: 'evt_rel',
    name: symbol,
    outcomeSide: 'NO',
    venue: 'POLYMARKET',
    assetClass: 'prediction',
    priceIncrement: 0.001,
    qtyIncrement: 0.01,
    minQty: 5,
    tradable: true,
    closeOnly: false,
    resolutionStatus: 'open',
  };
  return {
    symbol,
    instrument: inst,
    slug: 'rel-test',
    question: 'Reliability test?',
    side: 'NO',
    token: '1',
    theme: 'other',
    endDateMs: Date.now() + 86_400_000,
    daysToEnd: 1,
    fetchedAtMs: Date.now(),
    volume24h: 100_000,
    volume1wk: 500_000,
    liquidity: 50_000,
    oneHourPriceChange: 0,
    oneDayPriceChange: 0,
    oneWeekPriceChange: 0,
    lastTradePrice: 0.94,
    gammaMid: 0.94,
    bestBid: 0.938,
    bestAsk: 0.942,
    mid: 0.94,
    microprice: 0.94,
    spread: 0.004,
    bids: [{ price: 0.938, size: 10000 }],
    asks: [{ price: 0.942, size: 10000 }],
    bidDepthUsd: 9380,
    askDepthUsd: 9420,
    topBidUsd: 9380,
    topAskUsd: 9420,
    imbalance: 0.5,
    realizedVol24h: 0.01,
    monotonicityAdjustment: 0,
    monotonicityNote: null,
  };
}

function samplePlan(symbol: string): AllocationPlan {
  return {
    action: 'open',
    symbol,
    side: 'buy',
    positionEffect: 'open',
    sleeve: 'carry',
    limitPrice: 0.939,
    qty: '100.00',
    targetNotionalUsd: 93.9,
    mode: 'passive_limit',
    fairProb: 0.96,
    netEdge: 0.021,
    uncertainty: 0.005,
    confidence: 0.8,
    kellyFull: 0.34,
    kellyApplied: 0.1,
    eventId: 'evt_rel',
    theme: 'other',
    endDateMs: Date.now() + 86_400_000,
    signals: ['event_resolution_carry', 'mispricing', 'liquidity_execution'],
    reasons: ['test'],
  };
}

test('client retries HTTP 429 (Retry-After) and HTTP 503 signing_unavailable seamlessly', async () => {
  let calls = 0;
  const mock = await startMockServer((req, res) => {
    calls += 1;
    if (calls === 1) {
      res.writeHead(429, { 'Retry-After': '0.1', 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'rate_limited' } }));
      return;
    }
    if (calls === 2) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'signing_unavailable', details: { reason: 'signing_key_retired' } } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ equity: '100000', cash: '50000', buying_power: '50000', as_of: new Date().toISOString() }));
  });
  try {
    const client = new PredictedClient({ baseUrl: mock.url, apiKey: 'dummy', maxRetries: 3 });
    const acct = await client.getAccount();
    assert.equal(calls, 3);
    assert.equal(acct.equity, 100000);
  } finally {
    await mock.close();
  }
});

test('purity guard refuses non-prediction symbol before hitting network', async () => {
  let hit = false;
  const mock = await startMockServer((_req, res) => {
    hit = true;
    res.writeHead(200);
    res.end('{}');
  });
  try {
    const client = new PredictedClient({ baseUrl: mock.url, apiKey: 'dummy' });
    await assert.rejects(
      () => client.placeOrder({ clientOrderId: 'mf1.abcdef12.1', symbol: 'BTC-USD', side: 'buy', type: 'limit', qty: '0.01', limitPrice: '1' }),
      /purity guard/,
    );
    assert.equal(hit, false);
  } finally {
    await mock.close();
  }
});

test('OrderManager handles 422 volume_cap cooldown, protects mf1: bind order, and avoids duplicates on restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vespera-rel-'));
  const cancelledIds: string[] = [];
  let postCount = 0;

  const mock = await startMockServer((req, res) => {
    if (req.method === 'DELETE' && req.url?.startsWith('/v1/orders/')) {
      cancelledIds.push(req.url.split('/').pop()!);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/v1/orders?limit=')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          items: [{ client_order_id: 'mf1.abcdef12.19', status: 'filled', filled_qty: '50.00', fees: '0' }],
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/orders') {
      postCount += 1;
      if (postCount === 1) {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'order_refused', details: { reason: 'volume_cap', max_qty: '25.5' } } }));
        return;
      }
      res.writeHead(202, { 'content-type': 'application/json', 'Idempotent-Replayed': 'true' });
      res.end(JSON.stringify({ order: { id: 'ord_dup', status: 'accepted', filled_qty: '0' }, receipt: { sig: 'ok' } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    process.env.DRY_RUN = '1';
    const cfg = { ...loadConfig(['--dry-run']), apiUrl: mock.url, apiKey: 'dummy', commit8: 'abcdef12', stateDir: dir, dryRun: false };
    delete process.env.DRY_RUN;

    const client = new PredictedClient({ baseUrl: mock.url, apiKey: 'dummy', maxRetries: 1 });
    const sym = 'TEST_MKT_NO.POLYMARKET';
    const mkt = sampleMarket(sym);
    client.setCatalog(new Map([[sym, mkt.instrument]]));
    const store = new StateStore(dir);
    const state = store.load();
    const mgr = new OrderManager(client, store, cfg);

    // 1) Restart sync jumps past seq 19 -> next order is 20
    await mgr.syncOrderSequence(state);
    assert.equal(state.orderSeq, 19);

    // 2) 422 volume_cap records cooldown with maxQty 25.5
    const r1 = await mgr.executePlan(samplePlan(sym), mkt, state, Date.now());
    assert.equal(r1.accepted, false);
    assert.equal(r1.clientOrderId, 'mf1.abcdef12.20');
    assert.equal(state.volumeCooldowns[sym].maxQty, 25.5);

    // 3) Idempotent replay does NOT double-count totalAccepted
    const r2 = await mgr.executePlan(samplePlan(sym), mkt, state, Date.now());
    assert.equal(r2.accepted, true);
    assert.equal(state.totalAccepted, 0);

    // 4) Cancel stale race order, NEVER cancel mf1: bind order
    const now = Date.now();
    const openOrders: ActiveOrder[] = [
      {
        id: 'ord_bind',
        clientOrderId: 'mf1:oshuxqbpw2ytbohjrfyxuyef7pikng3fz754jbih',
        symbol: 'BTC-USD',
        assetClass: 'crypto',
        side: 'buy',
        type: 'limit',
        limitPrice: 1,
        qty: 0.0001,
        filledQty: 0,
        status: 'accepted',
        acceptedAtMs: now - 86_400_000,
        updatedAtMs: now - 86_400_000,
        isBindOrder: true,
      },
      {
        id: 'ord_stale',
        clientOrderId: 'mf1.abcdef12.18',
        symbol: sym,
        assetClass: 'prediction',
        side: 'buy',
        type: 'limit',
        limitPrice: 0.90,
        qty: 100,
        filledQty: 0,
        status: 'accepted',
        acceptedAtMs: now - 20 * 60_000,
        updatedAtMs: now - 20 * 60_000,
        isBindOrder: false,
      },
    ];
    const { cancelled, keptOpen } = await mgr.manageRestingOrders(openOrders, new Map([[sym, mkt]]), state, now);
    assert.equal(cancelled, 1);
    assert.deepEqual(cancelledIds, ['ord_stale']);
    assert.equal(keptOpen.length, 1);
    assert.equal(keptOpen[0].id, 'ord_bind');
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
