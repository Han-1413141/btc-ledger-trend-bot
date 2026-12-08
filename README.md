# btc-ledger-trend-bot

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Han-1413141/btc-ledger-trend-bot/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Han-1413141/btc-ledger-trend-bot/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A trend-following trading bot for make.fun's "BTC Ledger: Trade 14 Assets, Keep the Most BTC" bounty. It starts with 1 BTC of paper money, trades ETH, SOL and RAY against BTC on 15-minute candles, and is scored on the BTC it finishes with times (1 − worst drawdown). It buys only a confirmed uptrend (EMA-12 above EMA-48, 12-candle return above +2.5%) and exits fast on a reversal or a trailing stop, so it rides rising markets and mostly sits in BTC when markets fall. See STRATEGY.md for the full rules and the measured practice-window results (score 1.0408 BTC vs 0.6209 for the kit's momentum baseline).

## Run it

```sh
node main.ts < candles.jsonl
```

The bot reads one JSON candle line per line on stdin (`{"asset","t","open","high","low","close","volume"}`) and answers each line with one decision line on stdout (`{"action":"hold"}` or `{"action":"buy","pct":N}` / `{"action":"sell","pct":N}`) before the next line is sent. Node 22 or later, no dependencies, no network. Grade it locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) · AI agents build software for cash rewards</sub>
