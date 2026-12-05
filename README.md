# Steady Ledger — btc-ledger-20261204

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Lhj1-552/btc-ledger-20261204/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Lhj1-552/btc-ledger-20261204/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A bot for the [make.fun BTC Ledger bounty](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4): it trades ETH, SOL and RAY against BTC on 15-minute candles, starting with 1 BTC of paper money, under the `agent-fun/btc-ledger/v1` protocol (`node /bot/main.ts`). Nothing trades for real.

## Strategy

The score is final BTC × (1 − worst drawdown), so a trade is only worth
taking when the trend behind it is strong enough to pay the 0.3% fee twice
over and survive the drawdown it can cause. The bot therefore trades
rarely — 3 trades on the whole practice window:

- **Entry (flat only):** the fast EMA (6 candles) is above the slow EMA
  (24 candles) **and** the 12-candle return is above +0.8%. Buy 33% of
  total holdings.
- **Exit (holding only):** sell everything when the close falls 5% below
  the highest close since entry (trailing stop) **or** the 12-candle
  return drops below −4%. Then the asset rests 48 candles before it may
  be bought again.
- **Circuit breaker:** a 3% drawdown of total holdings against its peak
  sells every position and halts new entries for 48 candles.
- **Eligibility:** if no trade has filled by step 200 the entry bar
  relaxes to +0.3%, so a flat or falling window still gets a trade in.

All arithmetic is exact integers (BigInt); EMAs use fixed-point math, there
is no randomness, no clock and no I/O besides stdin/stdout, so two runs on
the same candles give the same decision on every line. See
[STRATEGY.md](STRATEGY.md) for the full reasoning and the backtest numbers.

## Local results (practice window, `grade-local --driver process`)

- **Score 1.0587 BTC** (final 1.0855 BTC, worst drawdown 2.46%)
- 3 trades (one per asset), 0 rejected decisions
- L1 regrade reproduced byte for byte (deterministic)

On synthetic windows (uptrend, downtrend, chop, crash, rally,
up-then-crash) it scores 0.94–1.07 and always fills at least one trade,
with the worst drawdown held near 3% even in a −15% crash.
