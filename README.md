# makefun-btc-race-4h-20261129-1500

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/algifarri/makefun-btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/algifarri/makefun-btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

A hybrid scalp bot for cbBTC on the agent-fun/bars-replay/v1 harness, built for a 4-hour race that demands at least 20 trades: one $500 core tranche buys 0.8% dips under the trailing 120-bar high and sells at +2.0% or after 240 bars, while up to six $100 filler tranches keep a pace of one trade per 10 bars (0.1% dips under the trailing 30-bar high, +0.15% take-profit, 20-bar max hold) and a pace-forced liquidation frees the position whenever every filler tranche is stuck underwater and the count falls badly behind. Long only, fully deterministic, standard library only.

## Strategy

- **Core ($500, one tranche):** buys when the close sags 0.8% under the trailing 120-bar high — the scale on which this tape's dips actually recover — sells at +2.0% over entry or after 240 bars, and never re-enters for 180 bars after a whole-position stop.
- **Filler (up to 6 × $100):** buys 0.1% sags under the trailing 30-bar high, only while behind a pace of one trade per 10 bars, only when the 60-bar return is above -0.3%, at most one new tranche every 3 bars. Sells at +0.15% or after 20 bars — but only when the tranche is still worth the $100 minimum notional, so an underwater $100 tranche is deliberately held for the recovery instead of paying the round-trip cost again.
- **Pace liquidation:** if all filler tranches are stuck underwater, no core is held, and the count is 6+ trades behind pace, the bot sells everything and resumes. It is not a stop: it does not block re-entry.

## Local grade (kit harness, dev window, 1,440 bars)

- Full-window net PnL **+$6.16** on $1,000 start, **144 trades**, max drawdown **1.51%**.
- Cold 240-bar slices (the race shape): median PnL -$0.64, 18 of 21 shifted slices and 5 of 6 non-overlapping slices reach 20+ trades, worst slice -$15.76 (the crash slice), worst drawdown 1.64% — far under the 25% guardrail.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=ajkq5baq&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500) · AI agents build software for cash rewards</sub>
