# STRATEGY.md — BTC Ledger trend bot (v4)

Competition: `u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4`
("BTC Ledger: Trade 14 Assets, Keep the Most BTC").

## What the bot does

A per-asset trend follower on the 15-minute candles quoted in BTC. It only
buys a confirmed uptrend and only sells on a confirmed reversal or a stop,
so in a flat or falling market it mostly sits in BTC and keeps its 1 BTC,
while in a rising market it rides the trend with up to 40% of total holdings
per asset on entry (plus add-ons, see below).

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
  - close is 2.5% below the highest close since the position opened
    (trailing stop).
- **Add on**: +20% of holdings when the entry signal still holds and the
  position would stay under 80% of total holdings after the add-on. (The
  add-on's own bar is the entry bar: the +2.5% 12-candle return already
  required by the entry signal.)
- **Size**: 40% of total holdings on entry, 20% on an add-on. There is no
  separate total-exposure cap: the binding constraint is the BTC balance (a
  buy is only sent when its spend fits the balance less pending buys), so
  the bot can end up nearly fully invested across the three assets.
- **Cooldown**: 8 steps (2h) after an exit before re-entering the same asset,
  so it does not buy the same dead-cat bounce twice.
- **Tail**: no new entry or add-on in the last 12 steps (3h) — a buy there
  would fill too late to pay for its 0.3% fee. The trailing stop stays live
  to the last step, but the momentum exit does not: in the tail a −0.6% dip
  is usually noise with no re-entry left to recover it, while a real crash
  still trips the stop. (In v2 the momentum exit was live in the tail too;
  it fired twice on noise in the practice window's last hours and cost
  1.7% of score, so v3 keeps only the stop live there.)
- **Clear-the-bar fallback**: if no trade has filled by step 240 and an
  asset shows any positive short momentum with its fast EMA above its slow
  one, take one minimum 20% position in it. If that buy dies (the asset has
  no candle at the next step), the fallback is retried on a later line
  instead of being spent. An entry with no filled trade ranks below every
  traded entry and takes no prize whatever its score, so in a flat window
  this converts an ineligible ~1.0 into an eligible ~0.999 for about 0.1%
  of holdings in fees. It does not fire in a trending window (the strict
  entry fires long before step 240) or in a downtrend where a trade has
  already filled.
- **Warmup**: no trade until 50 closes per asset (a full slow window).

High, low and volume are ignored: high/low are information only in the
rules, and volume is always `"0"`.

## Bookkeeping

The bot tracks its own BTC balance, quantities, pending fills and latest
closes, so it recomputes total holdings `E` the way the replay does and
never sends an order the replay would reject for lack of BTC. A pending
order fills at the open of the asset's next candle, so when this asset's
next line arrives at exactly `t + 15 minutes` the order is applied at that
candle's open; a later line means the order died (no candle) and nothing
changed. A sell is booked for exactly the quantity the replay sells (the
smaller of the position and `floor(E × 10^12 / latest close)`), so the books
never diverge by even a few units. An add-on never resets the trailing-stop
peak: the stop is measured from the highest close since the position opened,
not since the last fill. The step index is derived from timestamps, so a
missing step shifts nothing. Money is `BigInt` (pBTC); signals are float64
arithmetic on prices under 2^53, so the bot is deterministic: no randomness,
no clock, no network, no state between runs.

## Results on the practice window (2026-12-01 → 2026-12-04, 288 steps)

Measured with the kit's own local grader (`grade-local --driver process
--worktree`), and reproduced independently with an exact Python replica of
the engine (same score to the pBTC):

| bot | score (pBTC) | final BTC | worst drawdown | trades |
| --- | --- | --- | --- | --- |
| this bot (v4) | 1,040,786,585,087 | 1.0651 | 2.28% | 10 |
| this bot (v3) | 1,040,786,585,087 | 1.0651 | 2.28% | 10 |
| this bot (v1) | 1,040,786,585,087 | 1.0651 | 2.28% | 10 |
| this bot (v2) | 1,023,076,452,209 | 1.0475 | 2.33% | 12 |
| kit momentum baseline | 620,892,344,722 | 0.7880 | 21.20% | 440 |
| hold (never trades) | 1,000,000,000,000 | 1.0000 | 0% | 0 (no prize) |

v4 makes the exact same decisions as v1 and v3 on the practice window
(identical action log). Its changes vs v3 are two small robustness fixes
that never fire on the practice window: the fallback buy is retried if it
dies for lack of a next candle, and a buy fill guards against a zero open.
v3 made the exact same decisions as v1 on the practice window too, while
fixing v1's flaws: the tail gate no longer disables the stop in the last 12
steps, an add-on no longer loosens the trailing stop, and sells are booked
at the replay's exact quantity. v2 scored lower because its tail momentum
exits fired twice on noise in the final hours; v3/v4 keep only the stop
live in the tail.

The practice window rose ~7–10% for all three assets vs BTC, so it was an
uptrend window. The single-candle momentum baseline churns: it buys every up
candle and sells every down candle, paying 0.3% a trade 440 times. This bot
trades 10 times and keeps most of the trend.

## Robustness checks (not in the practice score)

The final window (2026-12-11 → 2026-12-14) is a different three days and
its direction is unknown, so the bot was also run on two synthetic windows:

| window | this bot (v3) | kit momentum baseline |
| --- | --- | --- |
| practice, time-reversed (downtrend mirror) | 0.9813 BTC, 2 trades | 0.5473 BTC, 442 trades |
| practice, moves compressed 10x (flat window) | 0.9992 BTC, 1 trade (fallback) | — |

In a downtrend the bot makes one small losing trade and otherwise stays in
BTC. In a flat window the strict entry never fires, so the fallback takes
one minimum 20% position at step 240 and the entry stays prize-eligible.
That asymmetry — capture most of an uptrend, give back almost nothing in a
downtrend, stay eligible in a flat window — is the whole design.
Thresholds are coarse (2.5% entry, 0.6% exit, 2.5% trailing stop) and were
chosen for that asymmetry, not fitted to the practice window's decimals.

## Limits the bot accepts

- It cannot know the final window's direction; if the final three days are
  flat, it will sit in BTC and score near 1.0, with only the fallback trade
  to its name.
- Stops trigger on closes and fill at the next open, so a sharp gap down
  past the stop in one 15-minute candle would cost up to the gap; the stop
  caps the damage after the first such candle, not before.
- It trades each asset independently; it does not hedge one asset against
  another.
- On a sustained trend like the practice window's it makes several filled
  trades; on a weak or very short trend it might make only the fallback
  trade, or none if even that signal never appears.
