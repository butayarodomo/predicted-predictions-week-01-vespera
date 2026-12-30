// Market Data Validation Engine: rejects stale, disputed, incomplete, crossed, or illiquid books.

import type { BotConfig, MarketSnapshot, ValidationResult } from './types.ts';

export function validateMarketSnapshot(
  m: MarketSnapshot,
  cfg: BotConfig,
  nowMs: number,
  options: { forExit?: boolean } = {},
): ValidationResult {
  const reasons: string[] = [];

  if (!m.instrument) {
    reasons.push('missing_instrument_meta');
    return { valid: false, reasons };
  }
  if (m.instrument.assetClass !== 'prediction') reasons.push('non_prediction_asset_class');
  if (!m.instrument.tradable) reasons.push('instrument_not_tradable');
  if (!options.forExit && m.instrument.closeOnly) reasons.push('instrument_close_only');
  if (!options.forExit && m.instrument.resolutionStatus !== 'open') {
    reasons.push(`resolution_status_${m.instrument.resolutionStatus}`);
  }
  if (nowMs - m.fetchedAtMs > cfg.maxPriceAgeMs) reasons.push('stale_quote');
  if (!Number.isFinite(m.bestBid) || !Number.isFinite(m.bestAsk)) reasons.push('nan_bbo');
  if (m.bestBid <= 0 || m.bestBid >= 1 || m.bestAsk <= 0 || m.bestAsk >= 1) reasons.push('bbo_out_of_bounds');
  if (m.bestBid >= m.bestAsk) reasons.push('crossed_or_locked_book');
  if (!Number.isFinite(m.endDateMs)) reasons.push('missing_end_date');
  if (!options.forExit && m.daysToEnd < 0.08) reasons.push('too_close_to_expiry');

  const spread = m.bestAsk - m.bestBid;
  if (!options.forExit && spread > cfg.maxBookSpread) reasons.push(`wide_spread_${spread.toFixed(3)}`);
  if (m.bids.length === 0 || m.asks.length === 0) reasons.push('empty_book_side');
  if (!options.forExit && m.askDepthUsd < cfg.minAskDepthUsd) reasons.push(`thin_ask_depth_${m.askDepthUsd.toFixed(0)}`);
  if (!options.forExit && m.bidDepthUsd < cfg.minBidDepthUsd) reasons.push(`thin_bid_depth_${m.bidDepthUsd.toFixed(0)}`);

  return { valid: reasons.length === 0, reasons };
}
