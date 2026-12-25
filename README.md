# Pump.fun 6H Paper Sprint Dec 25: Early Momentum, Volume Confirmed

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Jhoni1098/makefun-pump-sprint-192eb899/rank.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Jhoni1098/makefun-pump-sprint-192eb899/reward.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A deterministic paper-trading bot for make.fun's pumpfun-replay template,
ranked by net PnL on 10 SOL of paper capital. Paper money only, no real
funds are traded.

## Strategy

Early momentum with volume confirmation, and a hard stop. The bot buys a
young coin only while it is still making its first move, but never in its
first seconds: entries wait at least 550 slots for the coin to survive the
bundled-launch dump phase, then require all of the following at once:

- Price 1.3x to 2.4x launch and still within 12% of its peak, so the move
  is live but has not already run too far or rolled over.
- Broad recent flow over the last 150 slots: at least 9 buys from at least
  8 distinct buyers, at least 1 SOL of net inflow, sellers taking at most
  30% of volume, no single buyer over 40% of buy flow, the creator not
  leading the tape, and no single large sell.
- Volume still confirming: the newest half of the window contributes at
  least 35% of the net inflow, so flow is not fading into the entry.
- Real reserve between 2 and 40 SOL, so the harness size cap (1% of real
  reserve) allows a real stake without chasing a nearly complete curve.

Stakes are 0.06 to 0.11 SOL scaled by flow strength, at most four main
positions at once, one entry per coin ever, at most 24 main entries.
Exits are mechanical and valued at what a sell would realise net of fees:
hard stop at 88% of cost, take profit at 150%, a trailing exit armed at
122% that sells on a 12% give-back, a flow-fade exit when sellers take
over the tape, and time stops for positions that are not clearly winning.
New main entries stop after 0.18 SOL of realised main losses.

Guardrail handling: the competition wants a round trip of at least
0.01 SOL on at least 20 distinct coins with drawdown of 50% or less. If
completed plus in-flight round trips fall behind an early pacing schedule,
tiny 0.011 SOL probes on liquid untouched coins are bought and sold again
shortly after, purely to meet the round-trip bar at minimum cost.

The bot is a pure function of the batches it receives: no clock, no
network, no randomness, all windows in slots. Two runs of the same replay
produce identical orders.

## Local dev result

On the kit dev window with grade-local (process driver): net
+0.091245297 SOL, 64 fills, 32 coins, 32 round trips, win rate 28.1%,
max drawdown 0.67%, 2 rejected, guardrails met, and the regrade
reproduced byte for byte. At double fees the same run nets
+0.056790733 SOL. The top 3 coins made 87% of the gains and without them
the net is about -0.05 SOL, so treat the dev score as a sanity check
rather than a forecast.
