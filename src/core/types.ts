/**
 * Core types. Everything in `src/core` is pure (no I/O, no React, no clocks except where passed in),
 * so the same code runs in the browser, in the server worker and in tests.
 */

export type Side = "CALL" | "PUT";

export type Regime = "trend_up" | "trend_down" | "range" | "volatile" | "insufficient";

export interface Signal {
    side: Side;
    /** Human-readable reason shown to the trader. */
    reason: string;
}

export interface Strategy {
    readonly id: string;
    readonly label: string;
    /** One plain-language sentence for the UI. */
    readonly description: string;
    /** Regimes this strategy is allowed to trade in. */
    readonly regimes: readonly Regime[];
    /** Ticks of history required before the strategy can speak. */
    readonly minHistory: number;
    /**
     * True for strategies that cannot be replayed on history (e.g. the AI trader). They skip the backtest stage
     * and must instead earn a longer forward track record before they may trade real money.
     */
    readonly forwardOnly?: boolean;
    /** Pure function of the price window (oldest first, last = current tick). */
    signal(prices: readonly number[]): Signal | null;
}

/** Win/loss tally measured against the real payout. `units` is profit in multiples of stake. */
export interface Tally {
    n: number;
    wins: number;
    units: number;
}

export const emptyTally = (): Tally => ({ n: 0, wins: 0, units: 0 });
