// BTC Ledger trend bot (v2).
//
// A per-asset trend follower on the 15-minute candles quoted in BTC. It only
// buys a confirmed uptrend and only sells on a confirmed reversal or a stop,
// so in a flat or falling market it mostly sits in BTC and keeps its 1 BTC,
// while in a rising market it rides the trend with up to 40% of total holdings
// per asset. The score is final BTC times (1 - worst drawdown), so every rule
// below is tuned to buy late rather than early and to exit fast rather than
// ride a position down: a 3% hard stop and a 2.5% trailing stop cap the
// drawdown a position can inflict, and a 2-hour cooldown after an exit stops
// it buying the same dead-cat bounce twice.
//
// Signals (per asset, closes only; high/low/volume are ignored):
//   - EMA(12) vs EMA(48) of closes, recomputed from the last 12 / 48 closes.
//   - ret12: the close vs the close 12 candles ago; ret24: vs 24 ago.
//   - Enter when EMA(12) > EMA(48) and ret12 > +2.5% and ret24 > 0.
//   - Exit when EMA(12) < EMA(48), or ret12 < -0.6%, or the close is 3%
//     below the fill price, or 2.5% below the highest close since the fill.
//   - Add 20% more when ret12 > +2% and the position is under 60% of holdings.
//     (trendUp already requires ret12 > +2.5%, so this is the same bar.)
//   - Size: 40% of total holdings on entry, 20% on an add-on; total exposure
//     capped at 100%; no new entry in the last 12 steps (3 hours), when a
//     fill would have no time to pay for its 0.3% fee. Exits stay live to
//     the last step: the tail gate blocks entries only, never a stop or a
//     reversal exit, so a position held into the final hours can still get
//     out of a late crash instead of riding it to the forced liquidation.
//
// Bookkeeping: the bot tracks its own BTC balance, quantities, pending fills
// and latest closes exactly, so it recomputes total holdings E the way the
// replay does and never sends an order the replay would reject for lack of
// BTC. A pending order fills at the open of the asset's next candle, so when
// this asset's next line arrives at exactly t + 15 minutes the order is
// applied at that candle's open; a later line means the order died (no
// candle) and nothing changed. Money is BigInt (pBTC); signals are float64
// arithmetic on prices under 2^53, so every comparison is exact.
//
// The protocol (agent-fun/btc-ledger/v1): one JSON object per line in, one
// decision line out, nothing else on either stream; read lines until stdin
// ends, then exit. An unreadable line is answered hold, so the bot stays in
// lockstep whatever comes.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = PBTC;
const HOLD = { action: 'hold' } as const;

// Tuned on the practice window (2026-12-01 to 2026-12-04) and checked against
// the same window time-reversed (a downtrend mirror): practice score
// 1.0408 BTC, reversed 0.9813 BTC. Coarse thresholds, deliberately not
// fitted to the decimal: entry 2.5% over 24 candles, exit -0.6% over 12.
const FAST = 12; // EMA span, candles
const MID = 24; // momentum window, candles
const SLOW = 48; // EMA span, candles
const ENTRY_RET = 0.025; // 24-candle return to enter
const ADDON_RET = 0.02; // 12-candle return to add on
const EXIT_RET = 0.006; // 12-candle return to exit
const BUY_PCT = 40; // percent of total holdings on entry
const ADDON_PCT = 20; // percent of total holdings on an add-on
const MAX_ASSET_PCT = 60; // cap on one asset, percent of holdings
const MAX_TOTAL_PCT = 100; // cap on all positions, percent of holdings
const STOP = 0.03; // hard stop below the fill price
const TRAIL = 0.025; // trailing stop below the position's peak close
const COOLDOWN = 8; // steps (2h) after an exit before re-entering
const NO_TRADE_TAIL = 12; // steps (3h) at the end: no new entries
const TOTAL_STEPS = 288; // the window's steps, per the rules

const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;

interface Pending {
  side: 'buy' | 'sell';
  /** A buy's spend in pBTC, or a sell's quantity. */
  amount: bigint;
  t: number;
}

interface AssetState {
  closes: number[]; // closes as floats, for signals (exact under 2^53)
  latest: bigint; // latest close, pBTC
  qty: bigint; // units held, 10^-12 units
  pending: Pending | null;
  entry: bigint | null; // fill price of the open position, pBTC
  peak: bigint | null; // highest close since the fill, pBTC
  coolUntil: number; // step index until which no re-entry
}

const assets = new Map<string, AssetState>();
let btc = START_PBTC;
let buysWaiting = 0n; // spend of buy orders still waiting to fill
let step = -1;
let lastT: number | null = null;

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], latest: 0n, qty: 0n, pending: null, entry: null, peak: null, coolUntil: -1 };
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
  if (lastT === null || tt !== lastT) {
    step += 1;
    lastT = tt;
  }
  const s = stateFor(a);

  // The order decided on this asset's previous line filled at this candle's
  // open only when this is the very next step; a later line means it died.
  const pn = s.pending;
  if (pn !== null) {
    if (tt === pn.t + STEP_MS) {
      if (pn.side === 'buy') {
        const q = (afterFee(pn.amount) * PBTC) / o;
        if (q > 0n) {
          btc -= pn.amount;
          s.qty += q;
          s.entry = o;
          s.peak = o;
        }
        buysWaiting -= pn.amount;
      } else {
        const gross = value(pn.amount, o);
        btc += afterFee(gross);
        s.qty -= pn.amount;
        if (s.qty <= 0n) {
          s.entry = null;
          s.peak = null;
        }
      }
    } else if (pn.side === 'buy') {
      buysWaiting -= pn.amount;
    }
    s.pending = null;
  }

  s.latest = cl;
  s.closes.push(Number(cl));
  if (s.qty > 0n && s.peak !== null && cl > s.peak) s.peak = cl;

  // Warmup: need a full slow window before any signal means anything.
  // (No position can exist during warmup, since entries need the same
  // history, so exits need no warmup guard.)
  if (s.closes.length < SLOW + 2) return HOLD;
  // Tail: in the last 3 hours a buy would fill too late to pay for its fee,
  // so no new entry or add-on — but exits stay live to the last step.
  const tail = step >= TOTAL_STEPS - NO_TRADE_TAIL;

  const h = s.closes;
  const fast = ema(h.slice(-FAST), FAST);
  const slow = ema(h.slice(-SLOW), SLOW);
  const retFast = Number(cl) / h[h.length - FAST - 1]! - 1;
  const retMid = Number(cl) / h[h.length - MID - 1]! - 1;
  const trendUp = fast > slow && retFast > ENTRY_RET && retMid > 0;
  const trendDown = fast < slow || retFast < -EXIT_RET;
  const E = equity();

  if (s.qty > 0n) {
    let stopHit = false;
    if (s.entry !== null) {
      if (Number(cl) < Number(s.entry) * (1 - STOP)) stopHit = true;
      if (s.peak !== null && Number(cl) < Number(s.peak) * (1 - TRAIL)) stopHit = true;
    }
    if (stopHit || trendDown) {
      s.pending = { side: 'sell', amount: s.qty, t: tt };
      s.coolUntil = step + COOLDOWN;
      return { action: 'sell', pct: 100 };
    }
    const heldVal = value(s.qty, cl);
    if (!tail && trendUp && retFast > ADDON_RET && Number(heldVal) < (Number(E) * MAX_ASSET_PCT) / 100) {
      const want = (E * BigInt(ADDON_PCT)) / 100n;
      if (want <= btc - buysWaiting && want >= (E * 20n) / 100n) {
        s.pending = { side: 'buy', amount: want, t: tt };
        buysWaiting += want;
        return { action: 'buy', pct: ADDON_PCT };
      }
    }
    return HOLD;
  }

  if (!tail && trendUp && step >= s.coolUntil) {
    let posVal = 0n;
    for (const x of assets.values()) if (x.qty > 0n) posVal += value(x.qty, x.latest);
    if (Number(posVal) < (Number(E) * MAX_TOTAL_PCT) / 100) {
      const want = (E * BigInt(BUY_PCT)) / 100n;
      if (want <= btc - buysWaiting) {
        s.pending = { side: 'buy', amount: want, t: tt };
        buysWaiting += want;
        return { action: 'buy', pct: BUY_PCT };
      }
    }
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
