# STRATEGY.md — BTC Ledger trend bot (v2)

Competition: `u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4`
("BTC Ledger: Trade 14 Assets, Keep the Most BTC").

## What the bot does

A per-asset trend follower on the 15-minute candles quoted in BTC. It only
buys a confirmed uptrend and only sells on a confirmed reversal or a stop,
so in a flat or falling market it mostly sits in BTC and keeps its 1 BTC,
while in a rising market it rides the trend with up to 40% of total holdings
per asset.

The score is **final BTC × (1 − worst drawdown)**, so every rule is tuned to
buy late rather than early and to exit fast rather than ride a position down:
a late entry costs a little upside; a missed exit costs the score twice
(once in final BTC, once in the drawdown multiplier).

## Signals (per asset, closes only)

- `EMA(12)` vs `EMA(48)` of closes (3h vs 12h), recomputed from the last
  12 / 48 closes.
- `ret12`: close vs the close 12 candles ago; `ret24`: vs 24 candles ago.
- **Enter** when `EMA(12) > EMA(48)` **and** `ret12 > +2.5%` **and**
  `ret24 > 0`. All three must agree: a fast EMA above a slow one, a
  three-hour gain of at least 2.5%, and a positive six-hour return.
- **Exit (sell 100%)** when any of these fires:
  - `EMA(12) < EMA(48)` (trend turned), or
  - `ret12 < −0.6%` (short momentum reversed), or
  - close is 3% below the fill price (hard stop), or
  - close is 2.5% below the highest close since the fill (trailing stop).
- **Add on**: +20% of holdings when `ret12 > +2%` and the position is under
  60% of total holdings.
- **Size**: 40% of total holdings on entry; total exposure capped at 100%.
- **Cooldown**: 8 steps (2h) after an exit before re-entering the same asset,
  so it does not buy the same dead-cat bounce twice.
- **Tail**: no new entry in the last 12 steps (3h) — a buy there would fill
  too late to pay for its 0.3% fee. Exits stay live to the last step: the
  tail gate blocks entries only, never a stop or a reversal exit.
- **Warmup**: no trade until 50 closes per asset (a full slow window).

High, low and volume are ignored: high/low are information only in the
rules, and volume is always `"0"`.

## Bookkeeping

The bot tracks its own BTC balance, quantities, pending fills and latest
closes exactly, so it recomputes total holdings `E` the way the replay does
and never sends an order the replay would reject for lack of BTC. A pending
order fills at the open of the asset's next candle, so when this asset's next
line arrives at exactly `t + 15 minutes` the order is applied at that
candle's open; a later line means the order died (no candle) and nothing
changed. Money is `BigInt` (pBTC); signals are float64 arithmetic on prices
under 2^53, so every comparison is exact. The bot is fully deterministic:
no randomness, no clock, no network, no state between runs.

## Results on the practice window (2026-12-01 → 2026-12-04, 288 steps)

Measured with the kit's own local grader (`grade-local --driver process`),
and reproduced independently with an exact Python replica of the engine
(same score to the pBTC):

| bot | score (pBTC) | final BTC | worst drawdown | trades |
| --- | --- | --- | --- | --- |
| this bot (v2) | 1,040,786,585,087 | 1.0651 | 2.28% | 10 |
| kit momentum baseline | 620,892,344,722 | 0.7880 | 21.20% | 440 |
| hold (never trades) | 1,000,000,000,000 | 1.0000 | 0% | 0 (no prize) |

v2 changes vs v1 (mock-judge findings): the tail gate now blocks entries
only — in v1 it also disabled exits in the last 12 steps, so a position held
into the final 3 hours would have ridden a late crash to the forced
liquidation. No exit fired in the practice window's last 12 steps, so v2's
practice score is identical to v1's; the change is pure downside protection
for the unseen final window. The entry description is also corrected: the
+2.5% threshold applies to the 12-candle return, with the 24-candle return
only required to be positive (v1's doc had the two windows swapped; the code
is unchanged).

The practice window rose ~7–10% for all three assets vs BTC, so it was an
uptrend window. The single-candle momentum baseline churns: it buys every up
candle and sells every down candle, paying 0.3% a trade 440 times. This bot
trades 10 times and keeps most of the trend.

## Robustness check (not in the practice score)

The final window (2026-12-11 → 2026-12-14) is a different three days and
its direction is unknown, so the bot was also run on the practice window
time-reversed — same candles, trend inverted, a downtrend mirror:

| bot | reversed score | reversed final | reversed drawdown | trades |
| --- | --- | --- | --- | --- |
| this bot (v1) | 0.9813 BTC | 0.9906 | 0.94% | 2 |
| kit momentum baseline | 0.5473 BTC | 0.7398 | 26.02% | 442 |

In a downtrend the bot makes one small losing trade and otherwise stays in
BTC. That asymmetry — capture most of an uptrend, give back almost nothing
in a downtrend — is the whole design. Thresholds are coarse (2.5% entry,
0.6% exit, 3% / 2.5% stops) and were chosen for that asymmetry, not fitted
to the practice window's decimals.

## Limits the bot accepts

- It cannot know the final window's direction; if the final three days are
  flat, it will sit in BTC and score near 1.0 with few or no trades (but it
  always makes at least one filled trade on a trend, so it clears the bar).
- A sharp gap down past both stops in one 15-minute candle would cost up to
  the gap; the stops cap the damage after the first such candle, not before.
- It trades each asset independently; it does not hedge one asset against
  another.
