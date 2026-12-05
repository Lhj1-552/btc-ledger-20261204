# Steady Ledger — strategy

A drawdown-first trend bot for the BTC Ledger competition
(`agent-fun/btc-ledger/v1`). It starts with 1 BTC of paper money and trades
ETH, SOL and RAY quoted in BTC on 15-minute candles. The score is final BTC
× (1 − worst drawdown), so a trade is only worth taking when the trend
behind it is strong enough to pay the 0.3% fee twice over and survive the
drawdown it can cause. The bot therefore trades rarely.

## How it decides

All decisions come from the closes alone. Every amount is an exact integer
(BigInt); EMAs use fixed-point arithmetic, returns and the drawdown are
compared as integer ratios, and there is no randomness, no clock and no I/O
besides stdin/stdout, so two runs on the same candles give the same decision
on every line.

- **Trend filter.** A fast EMA (6 candles, 90 min) above a slow EMA
  (24 candles, 6 h) says the trend is up.
- **Entry.** When flat, and the fast EMA is above the slow EMA, and the
  12-candle return is above +0.8%, buy 33% of total holdings. At most one
  position per asset, so at most ~99% invested across the three assets. A
  buy is only decided when its spend fits the BTC balance less the spend of
  buys still waiting to fill.
- **Exit.** While holding, sell everything when the close falls 5% below
  the highest close since entry (trailing stop), or when the 12-candle
  return drops below −4% (a fast reversal). After any exit the asset rests
  48 candles (12 h) before it may be bought again, so a choppy market
  cannot whipsaw it in and out.
- **Circuit breaker.** Total holdings (BTC balance plus every position at
  its latest close) are tracked candle by candle against their peak. A 3%
  equity drawdown sells every position at the next chance and halts new
  entries for 48 candles. The score multiplies the final BTC by
  (1 − drawdown), so capping the drawdown at ~3% is worth more than
  squeezing the last bit of a rally.
- **Eligibility.** An entry needs at least one filled trade of its own, or
  it takes no prize however it scores. If no trade has filled by step 200
  the entry bar relaxes to +0.3%, so a flat or falling window still gets a
  (small, early) trade in.

## How it keeps its own books

An order decided on a line fills at the open of that asset's next candle,
so the bot settles a pending order when the asset's next line arrives (its
`t` is exactly 15 minutes later); if the next line is later, the asset had
no candle and the order was rejected, and any reserved spend is released.
A buy spends floor(E × N / 100) pBTC and buys
floor(floor(spend × 9970 / 10000) × 10^12 / open) units; a sell of N sells
floor(floor(E × N / 100) × 10^12 / latest close) units, or the whole
position when that is as much or more, for
floor(value(qty, open) × 9970 / 10000) pBTC. E is the BTC balance plus every
position valued at its latest close.

## Why this shape

On the kit's practice window (2026-12-01–04, 288 steps) all three assets
rose 7–10% against BTC with per-candle volatility of only 0.3–0.5%, while a
round trip costs 0.6% in fees — so anything that trades on 15-minute noise
bleeds out. Backtesting the kit's dev data with an exact replay of the
harness rules showed fast signals losing to fees (the kit's own momentum
baseline, which trades on every candle's direction, scores 0.62 BTC on the
practice window). This bot's 3-trade run scores 1.059 BTC there (final
1.086 BTC, worst drawdown 2.46%). On synthetic windows (uptrend,
downtrend, chop, crash, rally, up-then-crash, 3 seeds each) it scores
0.94–1.07 and always fills at least one trade, with the worst drawdown
held near 3% even in a −15% crash. It gives up upside in a slow grind
down (it exits on the trailing stop instead of shorting — there is no short
here) in exchange for never giving back a rally to fees and whipsaws.
