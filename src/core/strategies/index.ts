import { ema, last, rsi, stdev, zScore } from "../indicators";
import type { Signal, Strategy } from "../types";

/**
 * Strategy registry. Rules for adding a strategy:
 *  1. It must be a pure function of the price window.
 *  2. It declares the regimes it may trade in.
 *  3. It has NO effect on live trading until the EdgeBook says it has a measured edge.
 */

/** Trend pullback: in an established trend, buy the dip toward the 20-EMA once price turns back. */
export const trendPullback: Strategy = {
    id: "trend_pullback",
    label: "Trend Pullback",
    description: "Joins an established trend after a small dip, once price turns back in the trend's direction.",
    regimes: ["trend_up", "trend_down"],
    minHistory: 80,
    signal(prices): Signal | null {
        const e20 = ema(prices, 20);
        const e50 = ema(prices, 50);
        if (e20 === null || e50 === null) return null;
        const p = last(prices);
        const prev = prices[prices.length - 2];
        const band = stdev(prices.slice(-30)) * 0.5;
        if (e20 > e50 && Math.abs(prices[prices.length - 4] - e20) <= band * 3 && prev < p && prices[prices.length - 3] > prev && p >= e20 - band && p <= e20 + band * 2) {
            return { side: "CALL", reason: "Uptrend pullback to the 20-EMA has turned back up." };
        }
        if (e20 < e50 && prev > p && prices[prices.length - 3] < prev && p <= e20 + band && p >= e20 - band * 2) {
            return { side: "PUT", reason: "Downtrend rally to the 20-EMA has turned back down." };
        }
        return null;
    },
};

/** Momentum breakout: price closes beyond the prior 20-tick range while the trend is clean. */
export const momentumBreakout: Strategy = {
    id: "momentum_breakout",
    label: "Momentum Breakout",
    description: "Trades a clean break of the last 20 ticks' high or low when the market is trending.",
    regimes: ["trend_up", "trend_down"],
    minHistory: 80,
    signal(prices): Signal | null {
        const p = last(prices);
        const window = prices.slice(-21, -1);
        const hi = Math.max(...window);
        const lo = Math.min(...window);
        if (p > hi) return { side: "CALL", reason: "Price broke above the prior 20-tick high." };
        if (p < lo) return { side: "PUT", reason: "Price broke below the prior 20-tick low." };
        return null;
    },
};

/** Range reversion: fade a 2-sigma stretch only after price starts to come back and RSI confirms. */
export const rangeReversion: Strategy = {
    id: "range_reversion",
    label: "Range Reversion",
    description: "In a sideways market, fades a stretched move after price starts returning to the average.",
    regimes: ["range"],
    minHistory: 80,
    signal(prices): Signal | null {
        const z = zScore(prices, 30);
        const zPrev = zScore(prices.slice(0, -1), 30);
        const r = rsi(prices, 14);
        if (z === null || zPrev === null || r === null) return null;
        if (zPrev <= -2 && z > -2 && r < 40) return { side: "CALL", reason: `Price re-entered from -2σ (RSI ${r.toFixed(0)}).` };
        if (zPrev >= 2 && z < 2 && r > 60) return { side: "PUT", reason: `Price re-entered from +2σ (RSI ${r.toFixed(0)}).` };
        return null;
    },
};

export const STRATEGIES: readonly Strategy[] = [trendPullback, momentumBreakout, rangeReversion];

export const strategyById = (id: string): Strategy | undefined => STRATEGIES.find((s) => s.id === id);
