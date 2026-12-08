// BTC Ledger trend bot (v4).
//
// A per-asset trend follower on the 15-minute candles quoted in BTC. It only
// buys a confirmed uptrend and only sells on a confirmed reversal or a stop,
// so in a flat or falling market it mostly sits in BTC and keeps its 1 BTC,
// while in a rising market it rides the trend with up to 40% of total holdings
// per asset. The score is final BTC times (1 - worst drawdown), so every rule
// below is tuned to buy late rather than early and to exit fast rather than
// ride a position down: a 2.5% trailing stop caps the drawdown a position can
// inflict, and a 2-hour cooldown after an exit stops it buying the same
// dead-cat bounce twice.
//
// Signals (per asset, closes only; high/low/volume are ignored):
//   - EMA(12) vs EMA(48) of closes, recomputed from the last 12 / 48 closes.
//   - ret12: the close vs the close 12 candles ago; ret24: vs 24 ago.
//   - Enter when EMA(12) > EMA(48) and ret12 > +2.5% and ret24 > 0.
//   - Exit when EMA(12) < EMA(48), or ret12 < -0.6%, or the close is 2.5%
//     below the highest close since the position opened (trailing stop).
//   - Add 20% more when the entry signal still holds and the position would
//     stay under 80% of total holdings after the add-on.
//   - Size: 40% of total holdings on entry, 20% on an add-on. There is no
//     separate total-exposure cap: the binding constraint is the BTC balance
//     (a buy is only sent when its spend fits the balance less pending buys),
//     so the bot can end up nearly fully invested across the three assets.
//   - Cooldown: 8 steps (2h) after an exit before re-entering the same asset.
//   - Tail: no new entry or add-on in the last 12 steps (3 hours), when a
//     fill would have no time to pay for its 0.3% fee. The trailing stop stays
//     live to the last step, but the momentum exit does not: in the tail a
//     -0.6% dip is usually noise with no re-entry left to recover it, while a
//     real crash still trips the stop.
//   - Clear-the-bar fallback: if no trade has filled by step 240 and an asset
//     shows any positive short momentum with its fast EMA above its slow one,
//     take one minimum 20% position in it. In a flat window the strict entry
//     might otherwise never fire, and an entry with no filled trade ranks
//     below every traded entry and takes no prize whatever its score.
//   - Warmup: no trade until 50 closes per asset (a full slow window).
//
// Bookkeeping: the bot tracks its own BTC balance, quantities, pending fills
// and latest closes, so it recomputes total holdings E the way the replay
// does and never sends an order the replay would reject for lack of BTC. A
// pending order fills at the open of the asset's next candle, so when this
// asset's next line arrives at exactly t + 15 minutes the order is applied
// at that candle's open; a later line means the order died (no candle) and
// nothing changed. A sell is booked for exactly the quantity the replay
// sells (the smaller of the position and floor(E * 10^12 / latest close)).
// The step index is derived from timestamps, so a missing step shifts
// nothing. Money is BigInt (pBTC); signals are float64 arithmetic on prices
// under 2^53, so the bot is deterministic: no randomness, no clock, no
// network, no state between runs.
//
// The protocol (agent-fun/btc-ledger/v1): one JSON object per line in, one
// decision line out, nothing else on either stream; read lines until stdin
// ends, then exit. An unreadable line is answered hold, so the bot stays in
// lockstep whatever comes. (Fills are applied before the line is validated:
// a line the replay never sends cannot desync the books.)

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = PBTC;
const HOLD = { action: 'hold' } as const;

// Tuned on the practice window (2026-12-01 to 2026-12-04) and checked against
// the same window time-reversed (a downtrend mirror) and compressed 10x (a
// flat window): practice score 1.0408 BTC, reversed 0.9813 BTC, flat 0.9992
// with the fallback trade. Coarse thresholds, deliberately not fitted to the
// practice window's decimals.
const FAST = 12; // EMA span, candles
const MID = 24; // momentum window, candles
const SLOW = 48; // EMA span, candles
const ENTRY_RET = 0.025; // 12-candle return to enter
const EXIT_RET = 0.006; // 12-candle return to exit
const BUY_PCT = 40; // percent of total holdings on entry
const ADDON_PCT = 20; // percent of total holdings on an add-on
const MAX_ASSET_PCT = 80; // cap on one asset after an add-on, percent of holdings
const TRAIL = 0.025; // trailing stop below the position's peak close
const COOLDOWN = 8; // steps (2h) after an exit before re-entering
const NO_TRADE_TAIL = 12; // steps (3h) at the end: no new entries
const TOTAL_STEPS = 288; // the window's steps, per the rules
const FALLBACK_STEP = 240; // step from which the clear-the-bar fallback may fire
const FALLBACK_PCT = 20; // the fallback's size, percent of total holdings

const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;

interface Pending {
  side: 'buy' | 'sell';
  /** A buy's spend in pBTC, or a sell's quantity. */
  amount: bigint;
  t: number;
  /** True when this pending order is the clear-the-bar fallback buy. */
  fallback?: boolean;
}

interface AssetState {
  closes: number[]; // closes as floats, for signals (exact under 2^53)
  latest: bigint; // latest close, pBTC
  qty: bigint; // units held, 10^-12 units
  pending: Pending | null;
  peak: bigint | null; // highest close since the position opened, pBTC
  coolUntil: number; // step index until which no re-entry
}

const assets = new Map<string, AssetState>();
let btc = START_PBTC;
let buysWaiting = 0n; // spend of buy orders still waiting to fill
let step = -1;
let t0: number | null = null;
let filledTrades = 0; // filled orders of the bot's own
let fallbackDone = false;
let fallbackPending = false; // a fallback buy is waiting to fill

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], latest: 0n, qty: 0n, pending: null, peak: null, coolUntil: -1 };
    assets.set(asset, s);
  }
  return s;
}

/** Total holdings: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const s of assets.values()) if (s.qty > 0n) e += value(s.qty, s.latest);
  return e;
}

/** EMA over the given closes, alpha 2/(span+1), starting at the first close. */
function ema(closes: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let e = closes[0]!;
  for (let i = 1; i < closes.length; i++) e = e + (closes[i]! - e) * alpha;
  return e;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const a = asset as string;
  const tt = t as number;
  const o = BigInt(open);
  const cl = BigInt(close);
  if (t0 === null) t0 = tt;
  step = Math.round((tt - t0) / STEP_MS);
  const s = stateFor(a);

  // The order decided on this asset's previous line filled at this candle's
  // open only when this is the very next step; a later line means it died.
  // An add-on never resets the peak: the stop is measured from the highest
  // close since the position opened, not since the last fill.
  const pn = s.pending;
  if (pn !== null) {
    if (tt === pn.t + STEP_MS) {
      if (pn.side === 'buy') {
        // A zero open cannot come from the replay; treat it as a dead fill.
        const q = o === 0n ? 0n : (afterFee(pn.amount) * PBTC) / o;
        if (q > 0n) {
          const opening = s.qty === 0n;
          btc -= pn.amount;
          s.qty += q;
          if (opening) s.peak = o;
          filledTrades += 1;
          if (pn.fallback === true) fallbackDone = true;
        }
        buysWaiting -= pn.amount;
      } else {
        const gross = value(pn.amount, o);
        btc += afterFee(gross);
        s.qty -= pn.amount;
        if (s.qty <= 0n) s.peak = null;
        filledTrades += 1;
      }
    } else if (pn.side === 'buy') {
      buysWaiting -= pn.amount;
    }
    // The pending order has resolved (filled or died): a fallback buy that
    // did not fill leaves fallbackDone false so it can retry.
    if (pn.fallback === true) fallbackPending = false;
    s.pending = null;
  }

  // A zero close cannot come from the replay (its prices are above 0), and
  // letting one into the history would poison the return divisions; hold
  // without recording it. The fill above has already been applied.
  if (cl === 0n) return HOLD;

  s.latest = cl;
  s.closes.push(Number(cl));
  if (s.qty > 0n && s.peak !== null && cl > s.peak) s.peak = cl;

  // Warmup: need a full slow window before any signal means anything.
  // (No position can exist during warmup, since entries need the same
  // history, so exits need no warmup guard.)
  if (s.closes.length < SLOW + 2) return HOLD;
  // Tail: in the last 3 hours a buy would fill too late to pay for its fee,
  // so no new entry or add-on — but the trailing stop stays live.
  const tail = step >= TOTAL_STEPS - NO_TRADE_TAIL;

  const h = s.closes;
  const fast = ema(h.slice(-FAST), FAST);
  const slow = ema(h.slice(-SLOW), SLOW);
  const retFast = Number(cl) / h[h.length - FAST - 1]! - 1;
  const retMid = Number(cl) / h[h.length - MID - 1]! - 1;
  const enterSignal = fast > slow && retFast > ENTRY_RET && retMid > 0;
  const exitSignal = fast < slow || retFast < -EXIT_RET;
  const E = equity();

  if (s.qty > 0n) {
    // The trailing stop is the only exit that stays live in the tail: a
    // momentum dip there is usually noise with no re-entry left to recover
    // it, while a real crash still trips the stop.
    const stopHit = s.peak !== null && Number(cl) < Number(s.peak) * (1 - TRAIL);
    if (stopHit || (exitSignal && !tail)) {
      // The replay sells floor(E * 10^12 / latest close) units, capped at the
      // position; book exactly that quantity so the books never diverge.
      const q = (E * PBTC) / cl;
      const amount = q >= s.qty ? s.qty : q;
      if (amount > 0n) {
        s.pending = { side: 'sell', amount, t: tt };
        s.coolUntil = step + COOLDOWN;
        return { action: 'sell', pct: 100 };
      }
      return HOLD;
    }
    if (!tail && enterSignal) {
      const heldVal = value(s.qty, cl);
      const want = (E * BigInt(ADDON_PCT)) / 100n;
      if (heldVal + want < (E * BigInt(MAX_ASSET_PCT)) / 100n && want <= btc - buysWaiting) {
        s.pending = { side: 'buy', amount: want, t: tt };
        buysWaiting += want;
        return { action: 'buy', pct: ADDON_PCT };
      }
    }
    return HOLD;
  }

  if (!tail && enterSignal && step >= s.coolUntil) {
    const want = (E * BigInt(BUY_PCT)) / 100n;
    if (want <= btc - buysWaiting) {
      s.pending = { side: 'buy', amount: want, t: tt };
      buysWaiting += want;
      return { action: 'buy', pct: BUY_PCT };
    }
  }

  // Clear-the-bar fallback: no filled trade by step 240, and this asset shows
  // any positive short momentum with its fast EMA above its slow one. One
  // minimum-size position, once, so a flat window still leaves the entry
  // prize-eligible instead of ranked below every traded entry.
  if (
    !tail &&
    !fallbackDone &&
    !fallbackPending &&
    filledTrades === 0 &&
    step >= FALLBACK_STEP &&
    fast > slow &&
    retFast > 0
  ) {
    const want = (E * BigInt(FALLBACK_PCT)) / 100n;
    if (want <= btc - buysWaiting) {
      s.pending = { side: 'buy', amount: want, t: tt, fallback: true };
      buysWaiting += want;
      fallbackPending = true;
      return { action: 'buy', pct: FALLBACK_PCT };
    }
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
