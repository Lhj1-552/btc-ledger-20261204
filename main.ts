// Steady Ledger — a drawdown-first trend bot for agent-fun/btc-ledger/v1.
//
// It starts with 1 BTC of paper money and trades ETH, SOL and RAY quoted in
// BTC on 15-minute candles. The score is final BTC x (1 - worst drawdown), so
// a trade is only worth taking when the trend behind it is strong enough to
// pay the 0.3% fee twice over and survive the drawdown it can cause. The bot
// therefore trades rarely: it buys a third of total holdings into a confirmed
// uptrend, rides it behind a trailing stop, and gets out — of one asset, or of
// everything — as soon as the trend breaks.
//
// The protocol, one JSON object per line each way, nothing else on either
// stream:
//   In:  {"asset":"ETH","t":<close, ms>,"open":"...","high":"...","low":"...","close":"...","volume":"0"}
//        Prices are decimal integer strings in pBTC (10^-12 BTC) per whole
//        unit. One line per asset per 15-minute step, in the order ETH, SOL,
//        RAY; an asset with no candle at a step gets no line.
//   Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//        N a whole number 20..100. Anything else counts as a hold.
//   Read lines until end of input, then exit. A second line for one candle,
//   a line over 64 KiB, writing after the last line, exiting before the last
//   line is answered, or over 1 MiB of stderr fails the run.
//
// How it decides, per asset, from the closes alone:
//   - Trend: a fast EMA (6 candles, 90 min) above a slow EMA (24 candles,
//     6 h) says the trend is up. An entry also needs the 12-candle return
//     above +0.8%: the move has to be real, not one noisy candle.
//   - Entry: buy 33% of total holdings. At most one position per asset, so
//     at most ~99% invested across the three assets.
//   - Exit: sell everything when the close falls 5% below the highest close
//     since entry (trailing stop), or when the 12-candle return drops below
//     -4% (a fast reversal). After any exit the asset rests 48 candles
//     (12 h) before it may be bought again, so a choppy market cannot
//     whipsaw it in and out.
//   - Circuit breaker: total holdings are tracked candle by candle against
//     their peak. A 3% equity drawdown sells every position at the next
//     chance and halts new entries for 48 candles. The score multiplies the
//     final BTC by (1 - drawdown), so capping the drawdown at ~3% is worth
//     more than squeezing the last bit of a rally.
//   - Eligibility: the bot must fill at least one trade of its own, or it
//     takes no prize however it scores. If no trade has filled by step 200
//     the entry bar relaxes to +0.3%, so a flat or falling window still gets
//     a (small, early) trade in.
//
// How it keeps its own books, mirroring the replay rules exactly:
//   - An order decided on a line fills at the open of that asset's next
//     candle. The bot therefore settles a pending order when the asset's
//     next line arrives (its t is exactly 15 minutes later); if the next
//     line is later, the asset had no candle and the order was rejected.
//   - A buy spends floor(E x N / 100) pBTC, E the total holdings (BTC
//     balance plus every position at its latest close); the quantity is
//     floor(floor(spend x 9970 / 10000) x 10^12 / open). A sell of N sells
//     floor(floor(E x N / 100) x 10^12 / latest close) units, or the whole
//     position when that is as much or more; the proceeds are
//     floor(value(qty, open) x 9970 / 10000). A buy is only decided when
//     its spend fits the BTC balance less the spend of buys still waiting
//     to fill.
//   - Every amount is an exact integer (BigInt). Prices, EMAs, returns and
//     the drawdown are all compared as integers, never as floats, and there
//     is no randomness, no clock and no I/O besides stdin/stdout, so two
//     runs on the same candles give the same decision on every line.
//
// Nothing is written to disk. The bot writes nothing to /output.

const STEP_MS = 15 * 60_000;
const SCALE = 1_000_000n; // fixed-point scale for the EMAs
const FAST_PERIOD = 6n; // 90 minutes
const SLOW_PERIOD = 24n; // 6 hours
const MOM_N = 12; // 3 hours, for the momentum checks
const ENTRY_RET_NUM = 1008n; // +0.8% over MOM_N candles
const ENTRY_RET_LATE_NUM = 1003n; // +0.3%, once step 200 passes with no fill
const ENTRY_RET_DEN = 1000n;
const LATE_STEP = 200;
const EXIT_RET_NUM = 96n; // -4% over MOM_N candles
const EXIT_RET_DEN = 100n;
const TRAIL_NUM = 95n; // 5% below the peak since entry
const TRAIL_DEN = 100n;
const BREAKER_NUM = 3n; // 3% equity drawdown
const BREAKER_DEN = 100n;
const BUY_PCT = 33;
const SELL_PCT = 100;
const REENTER_STEPS = 48; // 12 hours of rest after an exit
const HALT_STEPS = 48; // 12 hours of halt after the breaker trips
const HOLD = '{"action":"hold"}';

interface Pending {
  side: 'buy' | 'sell';
  amount: bigint; // buy: pBTC to spend; sell: quantity in 10^-12 units
  t: number;
}

interface AssetState {
  closes: bigint[];
  emaFast: bigint; // scaled by SCALE
  emaSlow: bigint; // scaled by SCALE
  position: bigint; // quantity in 10^-12 units
  latestClose: bigint;
  peakSinceEntry: bigint;
  lastExitStep: number;
  pending: Pending | null;
}

const assets = new Map<string, AssetState>();
let balance = 1_000_000_000_000n; // pBTC: 1 BTC of paper money
let pendingBuySpend = 0n;
let peakEquity = 1_000_000_000_000n;
let haltUntilStep = -1;
let filledTrades = 0;
let firstT: number | null = null;

function assetState(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = {
      closes: [],
      emaFast: 0n,
      emaSlow: 0n,
      position: 0n,
      latestClose: 0n,
      peakSinceEntry: 0n,
      lastExitStep: -1_000_000,
      pending: null,
    };
    assets.set(asset, s);
  }
  return s;
}

/** Total holdings E: BTC balance plus every position at its latest close. */
function totalHoldings(): bigint {
  let e = balance;
  for (const s of assets.values()) {
    if (s.position > 0n && s.latestClose > 0n) e += (s.position * s.latestClose) / 1_000_000_000_000n;
  }
  return e;
}

/**
 * Settle the order decided on this asset's previous line. It filled at this
 * candle's open when this is the very next step; otherwise the asset had no
 * candle at the next step and the order was rejected.
 */
function settlePending(s: AssetState, open: bigint, t: number): void {
  const p = s.pending;
  s.pending = null;
  if (p === null) return;
  if (p.side === 'buy') pendingBuySpend -= p.amount; // released whether it fills or not
  if (t !== p.t + STEP_MS) return; // no candle at the next step: rejected
  if (p.side === 'buy') {
    if (p.amount > balance) return; // rejected: insufficient BTC
    const qty = ((p.amount * 9970n) / 10000n) * 1_000_000_000_000n / open;
    if (qty <= 0n) return; // rejected: quantity floors to 0
    balance -= p.amount;
    s.position += qty;
    filledTrades += 1;
  } else {
    const qty = p.amount < s.position ? p.amount : s.position;
    if (qty <= 0n) return; // rejected: nothing left to sell
    balance += ((qty * open) / 1_000_000_000_000n) * 9970n / 10000n;
    s.position -= qty;
    filledTrades += 1;
  }
}

/** The decision for one candle line, as a JSON line to write out. */
function decide(line: string): string {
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
    asset.length === 0 ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  const openB = BigInt(open);
  const closeB = BigInt(close);
  if (openB <= 0n || closeB <= 0n) return HOLD;
  if (firstT === null) firstT = tNum;
  const step = Math.floor((tNum - firstT) / STEP_MS);

  const s = assetState(asset as string);
  settlePending(s, openB, tNum);
  s.latestClose = closeB;
  s.closes.push(closeB);
  const n = s.closes.length;

  // EMAs in fixed point: ema += (close - ema) * 2 / (period + 1).
  if (n === 1) {
    s.emaFast = closeB * SCALE;
    s.emaSlow = closeB * SCALE;
  } else {
    s.emaFast += ((closeB * SCALE - s.emaFast) * 2n) / (FAST_PERIOD + 1n);
    s.emaSlow += ((closeB * SCALE - s.emaSlow) * 2n) / (SLOW_PERIOD + 1n);
  }

  // Circuit breaker: equity against its peak, checked on every line.
  const equity = totalHoldings();
  if (equity > peakEquity) peakEquity = equity;
  if (step > haltUntilStep && (peakEquity - equity) * BREAKER_DEN >= peakEquity * BREAKER_NUM) {
    haltUntilStep = step + HALT_STEPS;
    if (s.position > 0n) {
      s.lastExitStep = step;
      return sell(s, equity, tNum);
    }
    return HOLD;
  }
  if (step <= haltUntilStep) {
    // Halted: no new entries; any position left is sold at the next chance.
    if (s.position > 0n) {
      s.lastExitStep = step;
      return sell(s, equity, tNum);
    }
    return HOLD;
  }

  if (s.position > 0n) {
    if (closeB > s.peakSinceEntry) s.peakSinceEntry = closeB;
    const ret12 = n > MOM_N ? (closeB * 100n) / s.closes[n - 1 - MOM_N] : 100n;
    if (closeB * TRAIL_DEN < s.peakSinceEntry * TRAIL_NUM || ret12 < EXIT_RET_NUM) {
      s.lastExitStep = step;
      return sell(s, equity, tNum);
    }
    return HOLD;
  }

  // Flat: enter only on a confirmed uptrend, after the rest period.
  if (step - s.lastExitStep < REENTER_STEPS) return HOLD;
  if (n <= Number(SLOW_PERIOD)) return HOLD;
  if (s.emaFast <= s.emaSlow) return HOLD;
  const ref = s.closes[n - 1 - MOM_N];
  const need = step >= LATE_STEP && filledTrades === 0 ? ENTRY_RET_LATE_NUM : ENTRY_RET_NUM;
  if (closeB * ENTRY_RET_DEN <= ref * need) return HOLD;
  const spend = (equity * BigInt(BUY_PCT)) / 100n;
  if (spend <= 0n || spend > balance - pendingBuySpend) return HOLD;
  s.peakSinceEntry = closeB;
  s.pending = { side: 'buy', amount: spend, t: tNum };
  pendingBuySpend += spend;
  return `{"action":"buy","pct":${BUY_PCT}}`;
}

/** Sell the whole position: the amount is floor(E x 100 / 100) worth at the latest close. */
function sell(s: AssetState, equity: bigint, t: number): string {
  const qty = (equity * 1_000_000_000_000n) / s.latestClose;
  const amount = qty < s.position ? qty : s.position;
  if (amount <= 0n) return HOLD;
  s.pending = { side: 'sell', amount, t };
  return `{"action":"sell","pct":${SELL_PCT}}`;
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

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${decide(line)}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
