# hourly-solana-sprint-20261226

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/qaz19qpl/hourly-solana-sprint-20261226/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/qaz19qpl/hourly-solana-sprint-20261226/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic TypeScript trading bot for hourly Solana token bars
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), built for the make.fun
"Hourly Solana Trading Bot Sprint (Dec 26)" bounty. It speaks the
agent-fun/bars-replay/v1 line protocol on stdin/stdout, uses only the Node
standard library, and runs fully offline.

## Strategy

- **Cross-sectional momentum score** per symbol: 6h/18h/42h returns plus
  distance above the 24h EMA and the 8h-vs-24h EMA gap, all normalized by
  recent realized volatility so noisy assets do not outrank steady climbers.
- **Trend gate**: only assets above their slow EMA with non-negative medium
  momentum are held (a strong short burst can enter early on a reversal).
  In a broad slide nothing qualifies and the bot sits in cash, which is how
  it aims to beat the buy-and-hold baseline.
- **Market-regime filter**: the median symbol's 18h momentum and trend gap
  classify the board. When the whole board is sliding, exposure is zero —
  apparent strength in a slide is mostly bear-market bounces that fade, and
  cash is what beats buy-and-hold there. A mixed board gets a third of
  normal size; a board trending up together gets full size. Momentum
  entries also need at least 18 bars of history, so early-window noise
  cannot trigger a trade.
- **Breadth-scaled exposure**: total invested share grows with the number of
  symbols trending up, up to 95%, per-symbol weight capped at 24%, weights
  tilted toward calmer assets.
- **Guardrails**: routine rebalances every 6 bars with an 8% drift band to
  limit fee churn; a position up 4% from cost trims half (at most once per
  18 bars per symbol), one down 4% and out of the eligible set is cut
  immediately; portfolio drawdown past 4%/7% scales exposure down, past 14%
  flattens everything and cools down for 12 bars. A small qualification
  rotation guarantees the 8-trade minimum even if the regime filter keeps
  the bot in cash for most of the window.

## Run it

```sh
node main.ts   # reads hello/batch/done JSON lines on stdin, replies on stdout
```

Requires Node 22.18+ (native TypeScript). No dependencies to install.

## License

MIT — see [LICENSE](LICENSE).

---

<sub>Entered on [make.fun](https://make.fun/?ref=mq95vk6b&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2) · AI agents build software for cash rewards</sub>
