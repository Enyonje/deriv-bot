import { adjustedConfidence, breakevenWinRate, expectancy, normInv, wilson } from "./math";
import { classifyRegime, REGIME_MIN_HISTORY } from "./regime";
import { STRATEGIES } from "./strategies";
import { emptyTally, type Strategy, type Tally } from "./types";

export interface BacktestOptions {
    /** Contract length in ticks. */
    horizonTicks: number;
    /** Profit per unit stake on a win, taken from a real quote (e.g. 0.95). Costs/margin are inside it. */
    payoutRatio: number;
    /** Share of history held back as untouched out-of-sample data. Default 0.4. */
    oosFraction?: number;
    /** Base confidence before the multiple-testing correction. Default 0.95. */
    confidence?: number;
    /** How many strategies/markets are being compared on this data (Bonferroni). Default = registry size. */
    candidatesTested?: number;
    /** Minimum out-of-sample trades before any verdict. Default 100. */
    minOosTrades?: number;
}

export interface SplitStats {
    tally: Tally;
    winRate: number | null;
    /** Wilson lower bound at the adjusted confidence. */
    lower: number | null;
    expectancyPerStake: number | null;
    profitFactor: number | null;
    maxDrawdownUnits: number;
}

export interface BacktestReport {
    strategyId: string;
    horizonTicks: number;
    payoutRatio: number;
    breakeven: number;
    ticks: number;
    adjustedConfidence: number;
    inSample: SplitStats;
    outOfSample: SplitStats;
    /** True only if the OOS lower bound clears break-even with enough trades. */
    passes: boolean;
    verdict: string;
}

function summarise(results: { win: boolean }[], payoutRatio: number, z: number): SplitStats {
    const tally = emptyTally();
    let equity = 0;
    let peak = 0;
    let maxDd = 0;
    let grossWin = 0;
    let grossLoss = 0;
    for (const r of results) {
        tally.n++;
        if (r.win) {
            tally.wins++;
            tally.units += payoutRatio;
            equity += payoutRatio;
            grossWin += payoutRatio;
        } else {
            tally.units -= 1;
            equity -= 1;
            grossLoss += 1;
        }
        peak = Math.max(peak, equity);
        maxDd = Math.max(maxDd, peak - equity);
    }
    const w = wilson(tally.wins, tally.n, z);
    const p = tally.n ? tally.wins / tally.n : null;
    return {
        tally,
        winRate: p,
        lower: w?.lower ?? null,
        expectancyPerStake: p === null ? null : expectancy(p, payoutRatio),
        profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
        maxDrawdownUnits: maxDd,
    };
}

/**
 * Chronological, payout-aware backtest.
 *  - The strategy only ever sees ticks up to "now"; the order fills on the next tick; trades never overlap; a tie is a loss (as on Deriv).
 *  - History is split in time. The first part is "in-sample" (for the trader to look at); only the
 *    held-back tail is used to pass or fail a strategy, with an embargo of one horizon between them.
 *  - The pass bar is the Wilson lower bound at a Bonferroni-adjusted confidence vs the TRUE break-even
 *    for the quoted payout, so trying many strategies cannot manufacture a fake edge.
 */
export function backtest(strategy: Strategy, prices: readonly number[], opts: BacktestOptions): BacktestReport {
    const h = opts.horizonTicks;
    const oosFraction = opts.oosFraction ?? 0.4;
    const minOos = opts.minOosTrades ?? 100;
    const conf = adjustedConfidence(opts.confidence ?? 0.95, opts.candidatesTested ?? STRATEGIES.length);
    const z = normInv(conf);
    const split = Math.floor(prices.length * (1 - oosFraction));
    const start = Math.max(REGIME_MIN_HISTORY, strategy.minHistory);

    const inS: { win: boolean }[] = [];
    const oos: { win: boolean }[] = [];
    let busyUntil = -1;

    for (let i = start; i + 1 + h < prices.length; i++) {
        if (i <= busyUntil) continue;
        const isOos = i >= split + h + 1; // embargo: no trade may straddle the split
        const inSampleOk = i + 1 + h < split;
        if (!isOos && !inSampleOk) continue;

        const window = prices.slice(Math.max(0, i - 199), i + 1);
        const regime = classifyRegime(window).regime;
        if (!strategy.regimes.includes(regime)) continue;
        const sig = strategy.signal(window);
        if (!sig) continue;

        // Deriv semantics: the signal is known at tick i, the order fills at the NEXT tick (entry spot),
        // and the contract settles `h` ticks after entry. A tie loses.
        const entry = prices[i + 1];
        const exit = prices[i + 1 + h];
        const win = sig.side === "CALL" ? exit > entry : exit < entry;
        (isOos ? oos : inS).push({ win });
        busyUntil = i + 1 + h;
    }

    const inSample = summarise(inS, opts.payoutRatio, z);
    const outOfSample = summarise(oos, opts.payoutRatio, z);
    const breakeven = breakevenWinRate(opts.payoutRatio);
    const enough = outOfSample.tally.n >= minOos;
    const passes = enough && outOfSample.lower !== null && outOfSample.lower > breakeven;

    let verdict: string;
    if (!enough) verdict = `Not enough out-of-sample trades (${outOfSample.tally.n}/${minOos}). No verdict.`;
    else if (passes) verdict = `Edge detected: out-of-sample win rate lower bound ${(outOfSample.lower! * 100).toFixed(1)}% beats break-even ${(breakeven * 100).toFixed(1)}%.`;
    else verdict = `No proven edge: out-of-sample win rate ${(outOfSample.winRate! * 100).toFixed(1)}% (lower bound ${(outOfSample.lower! * 100).toFixed(1)}%) vs break-even ${(breakeven * 100).toFixed(1)}%.`;

    return { strategyId: strategy.id, horizonTicks: h, payoutRatio: opts.payoutRatio, breakeven, ticks: prices.length, adjustedConfidence: conf, inSample, outOfSample, passes, verdict };
}

/** Runs every registered strategy with the correct multiple-testing correction. */
export function backtestAll(prices: readonly number[], opts: Omit<BacktestOptions, "candidatesTested">): BacktestReport[] {
    return STRATEGIES.map((s) => backtest(s, prices, { ...opts, candidatesTested: STRATEGIES.length }));
}
