# Deriv Bot — Market Intelligence Upgrade

This package contains the complete Next.js application plus a conservative revision of the deterministic market-analysis and signal modules.

## Build locally

Requirements: Node.js 20.9+ (Node 22 recommended).

```bash
npm ci
npm run build
npm run dev
```

## What changed

- EMA now uses an SMA seed rather than starting at the first tick.
- RSI now uses Wilder smoothing.
- Market analysis requires at least 50 observations before a market regime can qualify.
- Volatility, trend efficiency and directional alignment are considered before a signal is produced.
- Trend signals require agreement across two lookback windows and avoid stretched RSI conditions.
- RSI-only and Bollinger-only reversal entries are disabled; they were too permissive without validated market-structure confirmation.
- Confidence is explicitly a heuristic ranking score, **not** a calibrated probability of winning.
- Invalid decision configuration fails closed.
- Risk checks validate trade side and duration unit in addition to existing loss/stake limits.

## Live account controls

- Real-account onboarding remains gated by `DERIV_ALLOW_REAL=true` on the deployment.
- The terminal requires one explicit real-money acknowledgement before the bot can start. The duplicate second acknowledgement inside the bot panel has been removed; it previously made live startup unnecessarily confusing.
- `Auto-select` is only the optional multi-market scanner. The bot executes automatically after **Start bot**; single-market automated trading does not require Auto-select.
- The existing trading engine applies its configured stake, session-loss, take-profit, consecutive-loss, trade-count, cooldown, quote and slippage checks. Keep conservative limits and supervise the browser session.

## Important safety and accuracy notes

This is a more conservative signal engine, not a guarantee of profitability or a verified 60%+ win rate. No source code change can establish predictive accuracy without representative historical data and out-of-sample testing.

The terminal now defaults to the **Smart bot** (`src/core`, `src/strategy/coreEngine.ts`; see `ARCHITECTURE.md`). The **Market scanner** tab ranks every market by best payout and by out-of-sample evidence, and hands a market to the Smart bot for forward practice. The previous engines remain under the **Advanced** tab. The `/api/agents/decision` endpoint is a **preview-only** endpoint that runs `core.decide()` statelessly in practice mode (it ignores the old risk-policy fields). It returns `execution: "not_requested"` and initializes example risk state for each request. It does not persist account P/L, consecutive losses, daily limits, or trade counts across requests, and it does not place Deriv orders. Do not connect this preview endpoint directly to live execution.

Before real-money use:
1. Persist risk state server-side per account/session. The current browser trading engine keeps risk state in its running session, so a reload or a new browser session can reset those counters; this package does not claim that server-side persistence is implemented.
2. Build a historical candle/tick dataset for each instrument and contract duration.
3. Backtest chronologically, then run walk-forward and untouched out-of-sample tests.
4. Include actual contract payout, spread/fees where applicable, and execution latency in expectancy calculations.
5. Paper trade the exact deployed build and require positive out-of-sample expectancy with controlled drawdown.
6. Keep real-account execution disabled until independently reviewed.

Never treat the `confidence` field as a win probability. It is only a rule-based score used to rank candidates.

## Existing Deriv onboarding

The project retains the existing Deriv onboarding/session routes and encrypted-cookie design. Copy `.env.example` to `.env.local` for local development and set the required secrets. For deployment, add the same variables in your hosting provider dashboard. Keep `DERIV_ALLOW_REAL=false` until you have independently validated the exact deployed build. Never commit PATs, API tokens, or production secrets.

## Unified analyst, live chart and background mode

- `src/agents/unified-analyst.ts` merges the market-analysis agent and the strategy agent into one decision. A trade needs a strategy signal, a tradable regime, 1-minute trend agreement (EMA20/50), MACD agreement, room before the nearest swing support/resistance, and a score above the selected profile threshold (Strict 78, Balanced 70).
- Feedback loop: every settled trade is written to a per-strategy ledger (saved in the browser). A strategy whose 95% upper bound sits below break-even after 20 trades is vetoed; a proven one earns a small score bonus. The single-market bot also halts after 30 trades if the session is statistically below break-even.
- Multi-market scanner mode keeps its own strategies and adds the analyst as a second opinion that can veto a signal it has evidence against.
- `LiveMarketPanel` replaces the old manual trade panel: live candles (1m to 4h), EMA, Bollinger, RSI, MACD, support/resistance, hover OHLC, and a market-watch table that analyses six markets with the same analyst.
- "Test on last 5,000 ticks" runs a walk-forward backtest and reports the win rate with a 95% interval, so any win-rate claim is measured rather than assumed.
- Background mode: screen wake-lock, tab-title status, close-tab warning, and notifications while the tab is hidden. A browser cannot run once the tab is closed or the device sleeps; 24/7 operation needs a server-side runner.
- `npx tsx --test tests/*.test.ts` runs the suite.

## Background worker

`worker/server.ts` plus `/api/worker/*` let the adaptive scanner run on a server. See `worker/README.md` for setup.
