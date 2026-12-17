# Absorption Sprint — Pump.fun 6H Paper Sprint bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/jehan771/pump-fun-6h-sprint-dec17-1217/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/jehan771/pump-fun-6h-sprint-dec17-1217/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only; no real funds.

## Strategy

Chasing coins whose price already pumped loses after the ~1.25%/side curve
fees. This bot instead buys **absorption**: a young coin (5s–30min old, real
reserve 1.5–40 SOL) with strong net buy flow over 3 minutes
(≥0.5 SOL net, buys ≥1.5× sells, ≥5 distinct buyers) while its price is
flat-to-down (−25%…+10%) — buyers absorbing sells — provided the creator has
not sold and the last 10 seconds tick up.

- Entry size 0.2 SOL, capped at 0.95% of the coin's real reserve; one entry
  per coin, ever (re-entries were pure fee bleed in testing).
- Exits: take-profit +40%, stop-loss −8%, trailing stop (arm +10%, 8%
  drawdown; 18% once up 50%), 10-minute time stop, stale-coin and
  flow-reversal exits.
- Pyramids only into positions already up >10%, up to 1.4 SOL per coin.
- If round trips fall behind the pace needed for the 20-coin guardrail,
  entry thresholds relax in two tiers so the bar is met in quiet windows.

Parameters were tuned on the dev window with an independent replay
simulator and checked per 6-hour quarter to avoid overfitting one stretch.

## Run it

The grader runs `node main.ts` (Node 22.18+, TypeScript stripped natively)
and speaks `agent-fun/replay/v2` NDJSON over stdin/stdout: `hello`, then one
`batch` per slot, answered with one `reply` of orders per batch. No clock,
no randomness, no network — two runs produce identical action logs.
