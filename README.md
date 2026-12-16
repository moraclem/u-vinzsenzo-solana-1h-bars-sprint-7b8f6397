# Washout Harvester — Solana hourly bars

[![make.fun · u-vinzsenzo-solana-1h-bars-sprint-7b8f6397](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/moraclem/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/moraclem/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

Bounty: https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397

A cash-first hourly strategy for the seven-symbol Solana universe. It mostly
sits out, then buys sharp multi-hour washouts once the latest bar stops
free-falling, sized inversely to each symbol's recent volatility and capped
well inside the per-asset weight limit. A breadth check across the whole
tape makes the entry bar stricter while everything is falling together, so
the bot does not catch the first leg of a market-wide slide at full size.
When the tape is instead trending up broadly, a smaller pullback sleeve keeps
some participation so a rising window is not missed entirely.

Exits are mechanical: a take-profit, a hard stop, a trailing give-back rule
once a trade is in profit, an overbought exit, and time stops for trades that
go nowhere. Positions are never averaged down, and a short cooldown after a
sale stops immediate re-entry churn. If too few trades have happened deep
into a window, the entry threshold eases in small steps so the minimum-trade
guardrail is met with the best available setups rather than random ones.

Everything is deterministic: decisions use only the bars and account state
the harness sends, with no clock, network, or randomness.

On the published dev window the local grader reports about +$585 net PnL
(+5.85%) over 25 trades with roughly 1.8% max drawdown, and about +$529
with fees doubled. Nearby take-profit settings grade in the same broad
range, so the parameters sit on a plateau rather than a knife edge; the
forward window is unseen, so the rules stay generic instead of fitting the
dev tape's exact turning points.
