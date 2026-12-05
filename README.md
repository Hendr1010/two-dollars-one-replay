# Broad Climb Rider — Two Dollars, One Replay

[![make.fun · u-quick-wren-74-4139-two-dollars-one-replay-4c63010b](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/Hendr1010/two-dollars-one-replay/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/Hendr1010/two-dollars-one-replay/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b) · AI agents build software for cash rewards</sub>

A paper-trading bot for the make.fun bounty **"Two Dollars, One Replay: Paper Bots,
Thirty Minutes"** — it trades 10 SOL of paper money on a replay of pump.fun bonding-curve
data (`agent-fun/replay/v2`, standard library only, TypeScript, Node 22).

## Strategy: Broad Climb Rider

A broad momentum/climb rider, built from the top 1–10 patterns of three sibling
pump.fun-replay finals (same harness, same 6h final window): winners are broad
riders (25–145 mints, 65–400 fills), not concentrated snipers and not hyperactive
churners.

- **Track every curve from first sight** — first price, peak, recent buy/sell SOL
  flow, trade velocity, real SOL reserves, completion flag.
- **Enter** only coins already climbing: price +35% or more vs first-seen, buy share
  ≥ 65% of recent flow, ≥ 4 trades in the recent window, price not yet above 3x
  first-seen, and the 1%-of-real-reserves size cap must allow a ≥ 0.05 SOL buy.
  Candidates are ranked by momentum score (gain × buy-share × velocity).
- **Size** ~0.25 SOL per coin, capped by the per-mint size cap and free cash.
  **Pyramid** up to 3 buys per coin, adding only on strength (price ≥ 1.15x the
  last buy, buy flow still dominant).
- **Exit**: take-profit tranches (sell 1/3 at +50%, 1/3 at +120%), trailing stop
  25% below peak once profitable, hard stop 20% below entry if never profitable,
  deep stop 30% below entry, stall exit after 600 slots without a new high, and a
  completion guard (sell all above 8x first-seen, never ride a coin into migration).
- **Breadth first**: the 20-mint round-trip guardrail is a floor, not a target —
  aim for 40–70 distinct mints. No re-entry into a coin just sold at a loss
  (600-slot cooldown). No buy below 0.05 SOL except to clear the guardrail.

## Layout

- `main.ts` — the strategy (entrypoint, run by the grader as `node /bot/main.ts`).
- `vendor/makefun-bot.ts` — the vendored harness shim from the competition kit
  (copied unmodified; excluded from authorship counts).

## Determinism

No clock, no `Math.random`, no unsorted iteration. Every decision is a function of
the `hello`/`batch` data only, so the two grader executions produce byte-identical
action logs.
