# Vespera Forecast Desk v2 — `predicted-predictions-week-01`

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/butayarodomo/predicted-predictions-week-01-vespera/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/butayarodomo/predicted-predictions-week-01-vespera/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Independent, modular, risk-bounded prediction market trading bot for [predicted.gg](https://predicted.gg/), targeting annualized **`MPPM(gamma=10)`** (`A = 365`) over the UTC calendar-day splits of [predicted-predictions-week-01](https://make.fun/bounty/predicted-predictions-week-01).

- **Agent**: `Vespera Forecast Desk` (`vespera-forecast-desk`)
- **Asset Class Purity**: Binary prediction contracts only (`asset_class: "prediction"`, `out_of_class_fills == 0`)
- **Runtime Separation**:
  - `main.ts` (offline grader entrypoint): Zero network, zero secrets, deterministic copy of committed `PREDICTED.json` to `/output/PREDICTED.json` (`0644`, never modifies `/output` permissions).
  - `src/bot.ts` (live VPS paper-trading engine): Zero third-party runtime dependencies on Node.js 22+.

## Architecture (`src/`)

| Module | Responsibility |
|---|---|
| `types.ts` | Shared strict domain interfaces and telemetry types |
| `config.ts` | Validated env/CLI configuration & bounded risk parameters |
| `predictedClient.ts` | Authenticated `predicted.gg` REST client (`429 Retry-After`, `503`, `422 volume_cap` parsing, purity guard) |
| `marketData.ts` | Polymarket Gamma + CLOB L2 batch reader (`126/126` symbol match), microprice, VWAP, theme bucketing |
| `validator.ts` | Rejects stale, crossed, disputed, `close_only`, wide-spread, or illiquid books |
| `probability.ts` | Deterministic fair-probability calibration, cross-strike monotonicity checks, calibrated `p*(1-p)` Polymarket taker fee vs `$0.00` maker fee |
| `strategies.ts` | Strategies A–G: mispricing, near-expiry carry, momentum, dislocation mean-reversion, passive/marketable limit execution, passive horizon rotation, multi-signal gate |
| `riskManager.ts` | Fractional Kelly (`0.35×` default), `event_id`/`theme` correlation caps, daily loss breaker (`2%`), drawdown throttle (`3%` -> `0.5×`) & halt (`5%`) |
| `orderManager.ts` | Idempotent `mf1.<commit8>.<n>` tags, bind-order protection (`mf1:` never cancelled), stale order TTL cancel/replace, `volume_cap` cooldowns |
| `stateStore.ts` | Atomic temp+rename `state.json` + append-only JSONL receipts, decisions, and daily reports |
| `mppm.ts` | Local diagnostic `MPPM(gamma=10)` / `MPPM(gamma=3)` estimator & UTC daily report builder |
| `backtest.ts` | Causal walk-forward out-of-sample backtest & stress-test suite |
| `bot.ts` | Live orchestration loop with `--dry-run`, `--once`, and graceful `SIGINT`/`SIGTERM` shutdown |

## Key v2 Strategy Upgrades

1. **Passive & Marketable Limit Execution (Zero Naked Market Orders)**: Posts resting maker bids inside spreads (`>= 2 ticks`) to target `$0.00` `trade_through` maker fees, allowing `marketable_limit` only on tight 1-tick near-certainty favorites (`p >= 0.94`) with positive post-fee edge.
2. **Near-Expiry Horizon Discipline & Legacy Rotation**: Restricts new entries to contracts resolving inside/near the race window (`<= 2027-01-03T12:00Z`) and posts passive `position_effect: "close"` limit sell orders to rotate capital out of post-deadline 2027 holdings.
3. **Cross-Strike Monotonicity Checks**: Flags relative-value mispricing across nested BTC dip strikes and ceasefire duration contracts.
4. **Risk-Bounded Convex Barbell Sleeve**: Allows small (`<= 2.5%` per ticket, `<= 8%` total sleeve) uncorrelated low-priced (`0.06–0.25`) passive-bid tickets only when multi-signal momentum + L2 bid imbalance confirm mispricing.
5. **Hard Compliance & Risk Caps**: `event_id <= 12%`, `theme <= 20%`, `carry <= 10%`, single order `<= 24%` (`< 25%` platform cap), open orders `<= 160` (`< 200` cap), `qty_increment = 0.01`, `min_qty = 5`, `price_increment = 0.001` or `0.01`.
6. **Zero ML on `predicted.gg` Quotes**: Respects `prediction: ai_ml_permitted: false` from `GET /v1/status`.

## Diagnostic Causal Walk-Forward Backtest (`npm run backtest`)

Evaluated on 9/12 historical 30-day hourly series (`t -> t+1` causal execution, zero ML training; local MPPM estimates do **not** equal make.fun's sealed official score):

| Scenario | Return (%) | Max DD (%) | Local MPPM (γ=10) | Fees Paid | Win Rate |
|---|---:|---:|---:|---:|---:|
| Out-of-Sample (Last 45%, Base v2, 65% maker) | `+0.462%` | `6.556%` | `-1.1536` | `$649.83` | `77.8%` |
| OOS Taker-Only (v1-like, 0% maker) | `-0.085%` | `6.560%` | `-1.2801` | `$891.89` | `77.8%` |
| OOS 2× Fee Stress | `-0.470%` | `7.022%` | `-1.3845` | `$1,528.95` | `77.8%` |
| OOS Liquidity Shock (3× spread/slip) | `-0.039%` | `6.798%` | `-1.2718` | `$751.37` | `77.8%` |
| OOS Favorite Upset (-35% shock) | `-3.107%` | `6.556%` | `-1.1536` | `$649.83` | `66.7%` |

*(Key finding: shifting from taker-only to passive limit execution saved `$242.06` / `27%` in fees and added `+55 bps` over the 15-day OOS window, and `+18.5 bps` over the final 7-day window. In-sample early `0.78`-threshold entries without a near-expiry gate suffered `-23.97%` from stop-outs — motivating our tighter `minCarryPrice = 0.84` and strict `carryCutoffMs = 2027-01-03T12:00Z` live rule.)*

## Local Setup & Testing

```bash
# Run unit, integration, and reliability fault-injection tests (17/17 passing)
npm test

# Run causal walk-forward backtest & stress tests
npm run backtest

# Run offline sandbox grader check (identical twice)
node main.ts
```

## VPS Operation & Rollback

The live bot runs as a dedicated non-root systemd service (`predicted-predictions-week-01.service`) under user `ubuntu`, reading secrets strictly from a permission-restricted env file outside Git (`CT_API_KEY`, `BOT_COMMIT_SHA`, `BOT_STATE_DIR`, `POLL_INTERVAL_MS`).

```bash
# Inspect status & recent sanitized logs
sudo systemctl status predicted-predictions-week-01.service
tail -n 50 /home/ubuntu/.config/predicted-predictions-week-01-v2/stdout.log

# Rollback to prior backup
sudo systemctl stop predicted-predictions-week-01.service
mv /opt/predicted-predictions-week-01-v2 /opt/predicted-predictions-week-01-v2.failed
mv /opt/predicted-predictions-week-01-v2.bak.<timestamp> /opt/predicted-predictions-week-01-v2
sudo systemctl start predicted-predictions-week-01.service
```

## License

MIT License — see [LICENSE](./LICENSE).
