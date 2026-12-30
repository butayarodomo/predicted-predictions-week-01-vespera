// Atomic persistent state store & append-only audit logs.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DailyReport, PersistedState } from './types.ts';

export class StateStore {
  readonly stateDir: string;
  readonly statePath: string;
  readonly receiptsPath: string;
  readonly decisionsPath: string;
  readonly dailyReportsPath: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    mkdirSync(stateDir, { recursive: true });
    this.statePath = join(stateDir, 'state.json');
    this.receiptsPath = join(stateDir, 'receipts.jsonl');
    this.decisionsPath = join(stateDir, 'decisions.jsonl');
    this.dailyReportsPath = join(stateDir, 'daily-reports.jsonl');
  }

  static empty(nowMs = Date.now()): PersistedState {
    return {
      version: 2,
      orderSeq: 0,
      peakEquity: 100_000,
      currentUtcDay: new Date(nowMs).toISOString().slice(0, 10),
      dailyOpenEquity: 100_000,
      dailyHalted: false,
      entryPrices: {},
      entryTimes: {},
      entrySlugs: {},
      entrySleeves: {},
      entryThemes: {},
      entryEndDates: {},
      orders: {},
      volumeCooldowns: {},
      dailySplits: {},
      lastFeedCheckMs: 0,
      lastMarketDataMs: 0,
      lastEventCursor: null,
      totalAccepted: 0,
      totalTagged: 0,
      totalRejected: 0,
      totalCancelled: 0,
      totalErrors: 0,
      lastDailyReportDay: null,
    };
  }

  load(): PersistedState {
    const base = StateStore.empty();
    if (!existsSync(this.statePath)) return base;
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<PersistedState>;
      return {
        ...base,
        ...parsed,
        version: 2,
        entryPrices: parsed.entryPrices ?? {},
        entryTimes: parsed.entryTimes ?? {},
        entrySlugs: parsed.entrySlugs ?? {},
        entrySleeves: parsed.entrySleeves ?? {},
        entryThemes: parsed.entryThemes ?? {},
        entryEndDates: parsed.entryEndDates ?? {},
        orders: parsed.orders ?? {},
        volumeCooldowns: parsed.volumeCooldowns ?? {},
        dailySplits: parsed.dailySplits ?? {},
      };
    } catch {
      return base;
    }
  }

  save(state: PersistedState): void {
    const tmp = `${this.statePath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    renameSync(tmp, this.statePath);
  }

  appendReceipt(entry: Record<string, unknown>): void {
    appendFileSync(this.receiptsPath, `${JSON.stringify(entry)}\n`, 'utf8');
  }

  appendDecision(entry: Record<string, unknown>): void {
    appendFileSync(this.decisionsPath, `${JSON.stringify(entry)}\n`, 'utf8');
  }

  appendDailyReport(report: DailyReport): void {
    appendFileSync(this.dailyReportsPath, `${JSON.stringify(report)}\n`, 'utf8');
  }
}
