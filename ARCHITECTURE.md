# Deriv Bot v2: Evidence-First Architecture

## 1. Audit of v1 (what was wrong)

| Finding | Evidence |
|---|---|
| **No measured edge.** Four overlapping decision paths (`strategy/strategy.ts`, the `strategies.ts` pool, `agents/strategy-agent.ts`, `agents/unified-analyst.ts`) stack heuristic scores (+6, -12, thresholds 68/74/78). None is calibrated to a win probability. | Replaying v1's own `backtestAnalyst` on 5,398 simulated trades: **50.4%** win rate, every run's 95% interval includes 50%. Rise/Fall break-even at a 1.95x payout is **51.3%**, so expectancy is slightly negative. |
| **Break-even hard-coded at 55%.** Real break-even depends on the live payout quote. | `DEFAULT_BREAKEVEN_PCT = 55`, `breakevenPct: 55` |
| **Backtest ignores payout and has no held-out data.** | `agents/backtest.ts` |
| **4 copies of EMA/RSI, 3 copies of `MarketRegime`.** Different smoothing => the same market gets different answers in different panels. | `indicators.ts`, `technicals.ts`, `market-intelligence.ts`, `strategies.ts` |
| **Risk state lives in the browser tab.** Reload resets loss counters (stated in README). | `RiskManager` in `strategy/risk.ts` |
| **Drift.** 6 of 62 tests fail; `worker/server.ts` is referenced by `package.json` but missing from the repo. | `npm test`, `ls worker` |
| **UI complexity.** `BotPanel.tsx` is 1,057 lines with ~25 raw settings; a new user cannot tell why the bot did or didn't trade. | |

The mess is a symptom. The bot "can't make a winning decision" because on a fair or near-fair market there is nothing to find, and v1 hides that behind scores.

## 2. Hard truth the product is built on

- Fixed-payout contracts are priced with a house margin. To profit you need a win rate **above `1/(1+payout)`**.
- Deriv synthetic indices are random by design. No chart pattern predicts them. On real markets (forex, commodities) any edge on 1-5 minute contracts is small and decays.
- Therefore no honest bot can promise wins. What it **can** do better than anyone: refuse to trade without proof, never risk more than a tiny fixed fraction, never chase losses, and show the trader the evidence.

That is the product: **"The bot that only trades when it can prove it should."**

## 3. New core (`src/core`, built, tested, 25 tests)

```
types.ts        Side, Regime, Strategy, Tally
math.ts         break-even from payout, Wilson bounds, Bonferroni, capped Kelly
indicators.ts   the only EMA / RSI(Wilder) / z-score / efficiency ratio
regime.ts       one regime classifier (trend_up/down, range, volatile)
strategies/     pure strategies with explicit regime whitelist (3 to start; registry is open)
backtest.ts     payout-aware, chronological, held-out OOS, embargo, multiple-testing correction
edge-book.ts    unproven -> proving -> proven -> retired (auto-retire on decay)
risk.ts         RiskGuard: daily loss, drawdown halt, streak pause, NO martingale, serialisable
decision.ts     decide(): the single path, returns an explainable checklist
presets.ts      Cautious / Balanced / Active replace ~25 raw settings
```

### Decision pipeline (one function)
`data -> payout sanity -> regime -> setups -> agreement -> EVIDENCE GATE -> risk limits -> stake`

- **Live money requires status `proven`:** an out-of-sample backtest pass **and** >=100 forward paper trades whose win-rate lower bound beats break-even for the *current* quote.
- Status is recomputed per quote: if the payout worsens, the bar rises automatically.
- A strategy whose recent 100 trades are statistically below break-even is **retired** automatically.
- Stake = minimum until proven; then quarter-Kelly on the *lower bound*, capped at the preset's % of balance. Stake never rises after a loss.

### Verified behaviour
- Fair random walks: **0 / 60** false positives (strategy x seed).
- Injected learnable edge (a hidden drift that persists ~300 ticks): detected (trend strategies 59-61% out-of-sample, pass), so the gate is not just "always no". Fills are modelled the way Deriv fills them: the order enters on the tick AFTER the signal, so one-tick "momentum" is correctly NOT exploitable.
- A strategy that looks great in-sample (55.1%) but fails OOS (48.9%) is rejected. That is the failure mode that burns retail bots.

## 4. Strategy plan (how a trader can actually get an edge)

1. **Cost first.** Prefer contracts and times with the lowest margin (v1's quote/margin checks are worth keeping). 1 point of payout = ~0.3 points of required win rate.
2. **Specialise per market.** A strategy is proven per `symbol | strategy | horizon`, not globally.
3. **Add strategies as hypotheses, not features.** Each new one must pass `backtestAll` on >=6 months of that market's ticks before it can reach paper trading. Candidate hypotheses: volatility-squeeze release, session-open momentum (forex/commodities), multi-timeframe trend agreement, Deriv Accumulators/Multipliers with fixed stop-loss (cap loss per trade rather than win rate).
4. **Never** add martingale, "recovery" staking, or a confidence score presented as a probability.

## 5. User experience (target flow)

1. **Connect** (existing onboarding) -> pick **Cautious / Balanced / Active** (one tap).
2. **Strategy Lab**: "Run Edge Report" on the chosen market (`npm run edge:report` today; browser version next). Shows each strategy with a plain verdict: *Proven / Proving / No edge / Retired*.
3. **Paper mode** is the default. A progress bar shows "62/100 paper trades, lower bound 52.9% vs break-even 51.3%".
4. **Go live** unlocks only for proven strategies; the button says exactly which and why.
5. **Every decision is explained**: the `checks[]` list from `decide()` rendered as a checklist ("Regime OK / Setup OK / Evidence FAIL: not proven yet"). Users trust a bot that says "no trade" and why.
6. **Daily summary**: P/L, drawdown, trades skipped and the reason. Stops (daily loss, drawdown) are visible, not hidden.

## 6. Migration plan

| Phase | Work | Status |
|---|---|---|
| 1 | `src/core` + tests + Edge Report CLI (`npm run edge:report`) | **Done** |
| 2 | `CoreEngine` (`src/strategy/coreEngine.ts`): same `BotEngine` contract as the legacy engines, decisions via `core.decide()`; loads up to 15k ticks of history, backtests every strategy at start, paper trading with backtest-identical fills, live trading gated on proof with quote re-validation before every buy; `/api/agents/decision` now previews `core.decide()` | **Done** |
| 3 | Persistence: `EdgeBook` in localStorage (per browser); `RiskGuard` snapshot per account (daily loss / drawdown halt survive reloads) | **Done (browser)**; server-side store is part of phase 5 |
| 4 | `SmartBotPanel` (mode + 3 presets + "why it traded / didn't" checklist + per-strategy proof meters) is the default terminal panel; the legacy `BotPanel` is the "Advanced" tab (locked while either bot runs) | **Done**; delete legacy modules after a soak period |
| 4b | **Market scanner** (`src/strategy/marketScan.ts`, `src/core/market-scan.ts`, `MarketScannerPanel`): quotes Higher and Lower for every market and contract length (worse side sets break-even), skips closed and no-tick-contract markets after two requests, pages tick history, backtests every strategy with confidence corrected for the TOTAL number of tests in the scan, ranks by evidence or by best payout, exports CSV, and hands a chosen market to the Smart bot ("Practice this") | **Done** |
| 5 | Rewrite `worker/` (missing from this repo) so paper + live run 24/7 server-side using `decide()` with a persistent EdgeBook | Next |
| 6 | Delete `agents/unified-analyst`, `strategy/strategies.ts`, `strategy/strategy.ts`, duplicate indicators, and the 6 stale legacy tests | After soak |

### How the scanner stays honest
Scanning 25 markets x 3 strategies is 75 chances to get lucky. Each backtest therefore uses a Bonferroni-adjusted confidence (e.g. 1 - 0.05/75), which keeps the chance that ANY market passes by luck at or below 5%. A pass is only a shortlist entry: the Smart bot still requires 100+ forward practice trades before live money, which also removes selection bias because those trades are new data.

### Known limits (be honest with users)
- The scanner covers tick contracts only (synthetic indices and anything else that offers tick durations). Minute-based contracts on forex and commodities need candle history and duration-unit support in the engine (next).
- Scans are rate-limited by Deriv; a Standard scan of the synthetic indices takes a few minutes.
- Paper evidence accrues only while the browser tab is open (until phase 5).
- Evidence is per symbol, strategy and contract length; changing market restarts the proof.
- Live mode records outcomes only for proven strategies, so evidence for the others grows only in Practice mode.
- Backtests use up to ~15k ticks (about 8 hours on a 2s-tick index). More history = more power; add `ticks_history` paging or a stored tick archive for longer windows.
- Paper fills assume Deriv's entry-on-next-tick rule; real fills can differ slightly in latency.

## 7. Marketing that survives scrutiny
Do not advertise win rates or profit. Advertise: "Proof before risk", "no martingale", "hard daily and drawdown stops", "every trade explained", "paper-trade free". Profit claims invite regulatory trouble (Kenya's CMA, and Deriv's own affiliate rules) and refund disputes; transparency is the differentiator no competitor offers.

## 8. Why there is no "winning strategy" in this repo (read before adding one)
`npm run demo:overfit` searches 280 strategy variants on fair random walks (no edge exists by construction). The best-looking variants "win" about 58% in the backtest, then 49-54% on fresh data (noise around 50%); the correct multiple-testing bar passes none. Any strategy that "passes" without that correction is a fluke that will lose live. Even a real 1-point edge over break-even would need ~15,000 trades to confirm and earns about 1 cent per $1 staked.

Parked work: the AI-trader foundation (`src/core/ai-advisor.ts`, `/api/ai/advise`, forward-only proof in `EdgeBook`) is built and tested but not yet wired into the engine or UI.
