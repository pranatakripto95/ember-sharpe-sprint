# Ember Sharpe Sprint

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![Rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/pranatakripto95/ember-sharpe-sprint/rank.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![Reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/pranatakripto95/ember-sharpe-sprint/reward.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A paper-trading bot for the [Pump.fun Sharpe Sprint](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) on make.fun: it trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve activity. No real funds, no real trades — the house replay scorer runs this bot over recorded chain data. Places go by **hourly Sharpe ratio**, not raw PnL, so this bot is built for clean, consistent returns: small bounded bets, tight exits, and only proven coins.

## The idea

The final window ranks by hourly Sharpe ratio — mean hourly return divided by the standard deviation of hourly returns — with PnL above 0 only as a qualifier. One 5x runner followed by five -20% losers can win a PnL race and still lose a Sharpe race, because the hourly equity curve is jagged.

Twelve variants were graded on the dev window (1,223 coins, ~128k trades) **and** on rebuilt stress copies of it. The lesson was sharp: loose entries add coins that each lose money, while a strict pullback entry is the only one whose dev Sharpe came close to zero. Fast scalps (TP +12% / SL -6%) graded Sharpe -0.32 — capping winners kills the edge, which lives in the fat tail of runners.

## Strategy

**Entry** — all must hold:

- real SOL reserve at least 20 SOL (proven liquidity and demand)
- at least 30 trades, with buys at least 55% of traded SOL
- the coin has peaked at least +50% over its first price — it proved it can run
- price has since retraced to at most 85% of that peak — buy the dip on a proven runner, not the top
- one buy per mint, ever — breadth beats doubling down

Stake is 0.05 SOL per coin.

**Exits** — checked every batch for every held position:

- stop loss at -10% of cost — cut the loser
- take profit at +35% of cost — let the tail pay
- trailing stop: once a position peaks at +20%, sell if it falls to 88% of that peak — runners are banked, not capped
- stall exit: held over ~6 minutes and still under water — sell and free the slot for the next coin
- no position squats longer than ~16 minutes below +15%

A buy counts only when it fills; a rejected or failed buy is retried after a short cooldown while the entry window is still open. Sells use wide slippage so exits execute; buys use 30% slippage so fast movers are not rejected for moving in the 2-slot latency.

Round-trip cost is ~1.25% curve fees each way plus 0.000105 SOL in transaction fees per order. The guardrail needs at least 20 coins round-tripped at 0.01 SOL or more, with max drawdown under 50%.

## Results — chosen for robustness and guardrail safety, not the luckiest dev score

| variant | dev Sharpe | dev net PnL | stress median (10 copies) | coins | win rate | max drawdown |
|---|---|---|---|---|---|---|
| V1 scalp TP+12/SL-6 | -0.322 | -0.082 SOL | — | 103 | 34.9% | 0.89% |
| V2 pullback TP+15/SL-7 | -0.225 | -0.036 SOL | — | 71 | 28.2% | 0.49% |
| V3 pullback TP+35/SL-10 | -0.021 | -0.013 SOL | -0.08 SOL | 71 | 33.8% | 1.34% |
| V5 strictest entry | +0.014 | +0.003 SOL | — | 17 | 35.3% | 0.75% |
| V11 younger coins | -0.053 | -0.043 SOL | -0.30 SOL | 99 | 32.3% | 1.10% |
| **V12 (this bot)** | **-0.084** | **-0.043 SOL** | **-0.15 SOL** | **84** | **39.3%** | **1.83%** |

V5 has the best dev Sharpe but only 17 coins in the 24h dev window — about 4 in a 6h final window, far under the 20-coin guardrail. V3 has the best stress median but 71 dev coins project to ~18 in the final, just under the guardrail. V12 (retrace <= 85% instead of 80%) trades a little Sharpe for 84 dev coins (~21 in the final) and the best upside tail of the high-trip variants (stress p90 +0.04 SOL). The two grading executions reproduce byte for byte.

## Determinism

Every decision is pure integer (BigInt) math on the replay state. No clock, no environment, no randomness — the two grading runs agree byte for byte.

## Layout

- `main.ts` — the whole strategy (hand-written, zero dependencies)
- `vendor/makefun-bot.ts` — the kit's replay shim, copied byte-identical from the competition kit (`sdk/ts/makefun-bot.ts`)

Run locally with the kit's grader:

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot . --driver process
```
