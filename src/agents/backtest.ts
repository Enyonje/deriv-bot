import { analyseUnified, DEFAULT_BREAKEVEN_PCT, type Profile } from "./unified-analyst";
import { CandleBuilder, wilsonBoundsPct } from "./technicals";

export interface BacktestOptions {
  /** Contract length in ticks (rise/fall, entry on the signal tick). */
  horizonTicks: number;
  profile?: Profile;
  breakevenPct?: number;
  /** Ticks needed before the first evaluation. */
  warmup?: number;
}

export interface BacktestResult {
  ticksUsed: number;
  trades: number;
  wins: number;
  winRatePct: number | null;
  lowerPct: number | null;
  upperPct: number | null;
  breakevenPct: number;
  /** True only when the 95% lower bound clears break-even. */
  provenEdge: boolean;
  /** True only when the 95% lower bound clears 70%. */
  reaches70: boolean;
  byStrategy: Record<string, { trades: number; wins: number }>;
}

/**
 * Replays history tick by tick: the analyst only ever sees data up to the current tick, trades never overlap,
 * a signal must clear before it can fire again (same arming rule as the live engine), and a trade wins only
 * if the price after `horizonTicks` is strictly beyond the entry in the traded direction.
 */
export function backtestAnalyst(prices: number[], times: number[], opts: BacktestOptions): BacktestResult {
  const profile = opts.profile ?? "strict";
  const breakevenPct = opts.breakevenPct ?? DEFAULT_BREAKEVEN_PCT;
  const warmup = opts.warmup ?? 120;
  const builder = new CandleBuilder(60);
  const byStrategy: BacktestResult["byStrategy"] = {};
  let trades = 0;
  let wins = 0;
  let armed = true;
  let busyUntil = -1;

  for (let i = 0; i < prices.length; i++) {
    builder.push(times[i], prices[i]);
    if (i < warmup || i + opts.horizonTicks >= prices.length) continue;

    const v = analyseUnified({
      symbol: "BACKTEST",
      ticks: prices.slice(Math.max(0, i - 199), i + 1),
      candles: builder.candles.slice(),
      profile,
      breakevenPct,
      now: times[i] * 1000,
    });

    if (v.verdict === "WAIT") {
      armed = true;
      continue;
    }
    if (!armed || i <= busyUntil) continue;
    armed = false;

    const exit = prices[i + opts.horizonTicks];
    const entry = prices[i];
    const won = v.verdict === "CALL" ? exit > entry : exit < entry;
    trades++;
    if (won) wins++;
    const row = (byStrategy[v.strategyId ?? "unknown"] ??= { trades: 0, wins: 0 });
    row.trades++;
    if (won) row.wins++;
    busyUntil = i + opts.horizonTicks;
  }

  const b = trades > 0 ? wilsonBoundsPct(wins, trades) : null;
  return {
    ticksUsed: prices.length,
    trades,
    wins,
    winRatePct: trades ? (wins / trades) * 100 : null,
    lowerPct: b?.lower ?? null,
    upperPct: b?.upper ?? null,
    breakevenPct,
    provenEdge: b !== null && b.lower > breakevenPct,
    reaches70: b !== null && b.lower >= 70,
    byStrategy,
  };
}
