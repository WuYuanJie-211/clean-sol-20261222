# Clean Hourly Solana Paper Bot (Dec 22)

[![make.fun](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/WuYuanJie-211/clean-sol-20261222/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/WuYuanJie-211/clean-sol-20261222/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)

An hourly paper-trading bot for seven Solana-ecosystem symbols (FARTCOIN,
JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on the `agent-fun/bars-replay/v1`
harness: 10,000 USDC, next-open fills, 10 bps fee plus 5 bps slippage, and a
25% cap on any single symbol. It is fully deterministic — no clock, no
environment, no randomness — and warm-up bars are used for history only.

## Approach

The default position is cash. The bot only takes risk when a dislocation has
started to repair itself, or when a broad-based trend is strong without being
stretched.

**Dip tranches.** When a symbol trades at least 4% (scaled up with its own
daily volatility) below its 24-hour high, sits under its 6-hour EMA, and then
closes up on the hour, the bot buys a first tranche of 15% of equity. If the
price then falls a further 3% and again closes up, it adds 11%. At most three
symbols are held at once, so tranches stay concentrated in the clearest
setups.

**Trend entries.** A 20% trend position is allowed only when at least five of
the seven symbols trade above their 12-hour EMA, the symbol's 12-hour return
is between +1.5% and +6% (strong, but not a blow-off), the price is no more
than 3% above its 6-hour EMA, and the fast EMA is above the slow one.

**Exits.** Half the position is sold at a volatility-scaled take-profit of
max(5%, 1.0× daily volatility). Once a position is up 4%, a 3% trailing stop
protects the gain. The hard stop is max(5.5%, 1.2× daily volatility). A
position that has made no progress after 28 hours is closed, and nothing is
held beyond 48 hours. Exits are always decided before entries, and proceeds
from a sell never fund a buy in the same reply.

**Risk controls.** If equity draws down 8% from its peak, all position sizes
halve. Buys are skipped when the estimated pool price impact is too large for
the size, and every order respects the cash balance and the per-symbol cap.

**Trade floor.** If fewer than eight trades have filled by traded bar 48, the
bot takes small 7% scalps on short-lived dislocations below the 6-hour EMA
(take-profit 1.6%, stop 2.6%, maximum hold nine bars) until the floor is met.

**Fill handling.** A position's bookkeeping is only dropped once its exit fill
actually lands; if the market refuses an exit, the bot keeps the position on
its books and retries on the next bar instead of forgetting it. The same
applies in reverse to entries: a refused buy rolls its tranche back, so the
three-symbol limit and the add-on logic always reflect what really filled.

## Running

`node main.ts` speaks the bars-replay protocol on stdin/stdout via the vendored
shim in `vendor/makefun-bars.ts`.
