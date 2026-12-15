/** The only indicator implementations in the app. Window-based, pure, no hidden state. */

export const last = <T>(a: readonly T[]): T => a[a.length - 1];

export function sma(values: readonly number[], period: number): number | null {
    if (period <= 0 || values.length < period) return null;
    let s = 0;
    for (let i = values.length - period; i < values.length; i++) s += values[i];
    return s / period;
}

/** EMA seeded with the SMA of the first `period` values (no start-up bias). */
export function ema(values: readonly number[], period: number): number | null {
    if (period <= 0 || values.length < period) return null;
    const k = 2 / (period + 1);
    let e = 0;
    for (let i = 0; i < period; i++) e += values[i];
    e /= period;
    for (let i = period; i < values.length; i++) e = values[i] * k + e * (1 - k);
    return e;
}

/** Wilder RSI. */
export function rsi(values: readonly number[], period = 14): number | null {
    if (values.length < period + 1) return null;
    let gain = 0;
    let loss = 0;
    for (let i = 1; i <= period; i++) {
        const d = values[i] - values[i - 1];
        if (d >= 0) gain += d; else loss -= d;
    }
    gain /= period;
    loss /= period;
    for (let i = period + 1; i < values.length; i++) {
        const d = values[i] - values[i - 1];
        gain = (gain * (period - 1) + Math.max(d, 0)) / period;
        loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    }
    if (loss === 0) return gain === 0 ? 50 : 100;
    return 100 - 100 / (1 + gain / loss);
}

export function stdev(values: readonly number[]): number {
    if (values.length < 2) return 0;
    const m = values.reduce((a, b) => a + b, 0) / values.length;
    return Math.sqrt(values.reduce((a, b) => a + (b - m) ** 2, 0) / values.length);
}

/** Kaufman efficiency ratio: net move / path length. ~1 = clean trend, ~0 = noise. */
export function efficiencyRatio(values: readonly number[], period: number): number | null {
    if (values.length < period + 1) return null;
    const w = values.slice(-(period + 1));
    let path = 0;
    for (let i = 1; i < w.length; i++) path += Math.abs(w[i] - w[i - 1]);
    return path === 0 ? 0 : Math.abs(w[w.length - 1] - w[0]) / path;
}

/** Standard deviation of per-tick changes over the last `period` ticks. */
export function tickVolatility(values: readonly number[], period: number): number | null {
    if (values.length < period + 1) return null;
    const d: number[] = [];
    for (let i = values.length - period; i < values.length; i++) d.push(values[i] - values[i - 1]);
    return stdev(d);
}

export function zScore(values: readonly number[], period: number): number | null {
    if (values.length < period) return null;
    const w = values.slice(-period);
    const sd = stdev(w);
    if (sd === 0) return null;
    return (last(w) - w.reduce((a, b) => a + b, 0) / period) / sd;
}
