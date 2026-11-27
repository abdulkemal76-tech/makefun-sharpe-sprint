[![make.fun bounty](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/abdulkemal76-tech/makefun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/abdulkemal76-tech/makefun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

# Sharpe-first paper bot — Pump.fun Sharpe Sprint

One strategy program, `main.ts` (Node 22, TypeScript run as-is, no external
dependencies beyond the kit's vendored shim in `vendor/makefun-bot.ts`).
It trades paper money on a 6-hour pump.fun forward replay. Places go by
**hourly Sharpe ratio**, best first, and a place needs net PnL above holding
cash — so this bot is built for steady, controlled gains, not a moonshot.

## Strategy

Two entry regimes, both gated by a dual filter: the short-term trend and the
volume must agree.

**Sniper leg (fresh launches, the guardrail filler).** A coin is bought in its
first 3 slots only when its first two trades are buys, at most 2 distinct
non-creator buyers piled in, the creator has not sold, the creator's own buy
is at most 2.5 SOL, buys are at least 60% of the tape's volume, and the price
has not already run more than +15% over its create price — never chase a
launch that already pumped. Volatility-scaled sizing: the wilder the opening
run-up, the smaller the ticket (1.0x under +5%, 0.7x under +15%). Base ticket
0.02 SOL, topped up toward 0.04 SOL.

**Dip leg (older coins, the profit engine).** A coin that fell 30–45% off its
recent high, holds at least 10 SOL of real reserves (deep enough that our
orders do not move its price), and shows renewed buying: of its last 6 trades
at least 3 are buys, the last one is a buy, and net flow is non-negative.
Base ticket 0.06 SOL, topped up toward 0.09 SOL with at most one add.

**Scale-ins.** A position may be topped up in chunks of at least 0.005 SOL
only while the price sits under +50% of average cost, the last 10 slots'
flow is still non-negative, and the creator has not sold. Adds are what lift
a round trip over the 0.01 SOL guardrail floor on coins whose 1%-of-real
reserve cap starts small.

## Risk caps (the Sharpe part)

- Take-profit +40% over cost; stop-loss −10% under cost (basis = buy spend +
  tx fees paid).
- Trailing stop: arms at +15%, exits on an 8% fall from the position's peak
  value.
- Mean-reversion exit: when the move overextends to +40% and the last
  10 slots' flow turned negative.
- Max hold 30,000 slots; stale exit after 20,000 slots without a trade;
  exit at once when the creator sells after we opened.
- Sells always use wide-open slippage (10,000 bps) so an exit never gets
  stranded by a price jump in the 2-slot latency; buys use 500 bps so a buy
  whose price ran away in the latency is refused instead of chased.
- At most 5 open positions, at most 16 orders per batch, every buy capped at
  1% of the coin's real SOL reserve. No partial take-profit: backtests showed
  selling half at +12% and stopping the rest at breakeven earned less than
  letting the whole position run to +40% or the trailing stop.
- Deterministic: no clock, no environment, no randomness — every decision is
  a pure function of the hello, the batches and the slots seen, so the two
  grading executions produce identical action logs.

## Local grade (dev window, 24 h)

```
node cli/makefun.mjs grade-local --kit . --bot <this dir> --driver process
```

Result: **net PnL +0.044 SOL, hourly Sharpe +0.106, max drawdown 1.0%,
402 fills over 139 coins, 123 coins with a round trip ≥ 0.01 SOL
(guardrail: 20), guardrails met.** The two executions reproduce byte for
byte. On 6-hour slices of the dev window the bot clears the 20-coin
guardrail on every slice (23–46 counted coins) with slice PnL between
−0.09 and +0.08 SOL — the first slice is a hard regime, the other three
are positive.

Honest caveat — the dev score leans on a few coins: the top 3 coins made
37% of the gains (without them net PnL would be −0.084 SOL), and the
`--stress` run over 20 rebuilt copies of the dev window came back median
−0.132 SOL (p10 −0.219, p90 −0.067), all 20 copies below zero, dev rank
20/20. The edge is real on the dev window but concentrated; a fresh
6-hour window could go either way.

## Files

- `main.ts` — the strategy (written originally for this entry).
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied unchanged.
