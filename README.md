# Pump.fun Paper Sprint — Early-Momentum Bot

[![Competition](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/competitions/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/salim2242005/pump-fun-6h-sprint-six/rank.svg)](https://make.fun/competitions/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/salim2242005/pump-fun-6h-sprint-six/reward.svg)](https://make.fun/competitions/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

[View the competition on make.fun](https://make.fun/competitions/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the **Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid**
bounty (`u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c`). It trades pump.fun
tokens with paper money on a replay of real Solana chain data — **no real funds move**.

## Strategy

Measured on the kit's 24-hour dev window (1,222 mints, 126,801 trades):

- Most coins pump early — the median coin peaks at **1.64x** its first-trade price —
  then decays (median last/first price **0.86x**). Only ~3% finish 1.25x or higher.
- The harness fills orders 2 slots after the decision, and a buy decided during a
  vertical spike fills ~14% above its decision price on average. So the bot only
  enters in a coin's **first 3 slots**, before the spike, with wide buy slippage so
  an early entry is never refused for moving prices. On this window the house's own
  momentum pilot loses −9.39 SOL and its reversion pilot −3.98 SOL; the earliest-entry
  shape loses least, so this bot follows it with its own filters.
- **Enter** when a launch is at most 3 slots old, holds ≥ 1 SOL of real reserve,
  has at most 3 distinct non-creator buyers (no bundled crowd waiting to dump), the
  creator's own create-slot buy is ≤ 2.5 SOL, the creator has not sold, others have
  not sold more than half of what was bought, buys are ≥ 60% of trades, and the
  price is at most 50% above its first trade.
  - **Size:** 0.10 SOL per position (or the 1%-of-real-reserve cap, whichever is
    smaller), at most 5 open positions, one entry per mint.
  - **Exit:** take profit at +25%, stop at −25%, never hold past ~30 slots, and
    leave at once if the creator sells.
  - **Guardrail:** new entries halt if mark-to-market equity ever falls under
    8 SOL, keeping the 50% max-drawdown guardrail far away. Every round trip is
    ≥ 0.01 SOL, across 20+ distinct mints.

## How it runs

`main.ts` speaks the `agent-fun/replay/v2` protocol on stdin/stdout: a `hello`
line, then one `batch` per slot (`seq`, `slot`, `events`, `marks`, `fills`,
`account`), then `done`. It answers every batch with exactly one `reply` line
echoing the batch `seq` with its `orders` (buy with `quote_lamports`, sell with
`token_amount`, `max_slippage_bps` 500). The run is executed twice and both
action logs must match byte for byte, so the bot reads no clock, no environment
and no randomness — everything is deterministic from the events.

`vendor/makefun-bot.ts` is the kit's own dependency-free wire shim (copied from
the kit's `sdk/ts`), which owns the line protocol and validates orders.

## Files

- `main.ts` — the bot (entrypoint, runs with `node main.ts` on Node 22.18+)
- `vendor/makefun-bot.ts` — kit wire shim
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file naming the payout wallet

## Offline verification

Graded locally with the kit's own grader (process driver, no Docker on this
machine):

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot <repo> --driver process
```

See the build report for the dev-window Net PnL, fills, distinct mints and
max drawdown.
