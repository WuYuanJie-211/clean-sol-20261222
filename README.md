# Clean Hourly Solana — dip-tranche paper bot

[![make.fun](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/WuYuanJie-211/clean-sol-20261222/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/WuYuanJie-211/clean-sol-20261222/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)

Deterministic hourly paper-trading bot for the `agent-fun/bars-replay/v1`
harness (7 Solana symbols, 10,000 USDC, next-open fills, 10 bps fee +
5 bps slippage, 25% per-symbol cap).

## Strategy

Cash by default; capital is only risked on confirmed dislocations.

- **Dip tranches** — when a symbol sits at least 4% (volatility-scaled)
  below its 24h high, below its EMA6, and closes up on the bar (reclaim
  filter), buy a 15% first tranche. A further 3% drop with another up
  close adds an 11% second tranche. At most 3 symbols held.
- **Trend add-on** — only when breadth is strong (>=5 of 7 symbols above
  EMA12) and a symbol's 12h return is >=1.5% (but not a >6% blow-off,
  nor >3% stretched above EMA6) with EMA6 > EMA12: 20%.
- **Exits** — sell half at a volatility-scaled take-profit
  (max of 5%, 1.0x daily vol), trail 3% once up 4%, stop at
  max(5.5%, 1.2x daily vol), stale exit after 28h without progress,
  hard max hold 48h.
- **Drawdown guard** — position sizes halve after an 8% equity drawdown.
- **Trade floor** — from traded bar 48, if fewer than 8 trades are on
  track, small 7% EMA6-dislocation scalps (TP 1.6%, stop 2.6%, max
  hold 9 bars) keep the minimum-trade guardrail satisfied.

Warm-up bars (if the harness sends them) are used for history only.
No clock, randomness, network, or environment reads: two runs on the
same bars produce byte-identical order logs.

## Layout

- `main.ts` — the strategy (entrypoint).
- `vendor/makefun-bars.ts` — the kit's bars-replay shim, vendored as-is.
- `.makefun/owner.json` — wallet claim file.
