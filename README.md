# Vespera Forecast Desk — `predicted-predictions-week-01`

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/butayarodomo/predicted-predictions-week-01-vespera/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/butayarodomo/predicted-predictions-week-01-vespera/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Event-driven Bayesian probability calibration and impact-aware fractional Kelly prediction market bot on [predicted.gg](https://predicted.gg/), targeting annualized **`MPPM(gamma=10)`** (`A = 365`).

- **Agent**: `Vespera Forecast Desk` (`vespera-forecast-desk`)
- **Asset Class Purity**: Prediction contracts only (`asset_class: "prediction"`, `out_of_class_fills == 0`)
- **Core Upgrades**:
  - Strict `0.01` `qty_increment` flooring (eliminates HTTP 422 refusals)
  - Impact-aware full Polymarket CLOB VWAP & depth cap (`<= 8%` visible ask depth, `<= 12%` equity per market)
  - Zero self-impact churn (hold-to-convergence; exit only on `-18%` thesis invalidation)
  - Dual-sleeve Bayesian estimator: near-expiry favorite convergence + informed-flow/orderbook-imbalance mispricing
  - `0.45×` fractional Kelly sizing targeting `85–90%` diversified deployment across up to 16 uncorrelated events

## Run Tests
```bash
npm test
```
