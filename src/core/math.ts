/** Statistics used to decide whether a strategy has a *measured* edge. */

/** Profit per unit stake when a contract wins (e.g. payout 1.95 on stake 1 => 0.95). */
export function payoutRatioFromQuote(stake: number, payout: number): number {
    if (!(stake > 0) || !(payout > stake)) throw new Error("Invalid quote: payout must exceed stake.");
    return (payout - stake) / stake;
}

/** Win rate at which a fixed-payout contract has zero expected profit. */
export function breakevenWinRate(payoutRatio: number): number {
    if (!(payoutRatio > 0)) throw new Error("payoutRatio must be positive.");
    return 1 / (1 + payoutRatio);
}

/** Expected profit per unit stake at win rate p. */
export function expectancy(p: number, payoutRatio: number): number {
    return p * payoutRatio - (1 - p);
}

/** Inverse standard normal CDF (Acklam's approximation, |error| < 1.2e-9). */
export function normInv(p: number): number {
    if (!(p > 0 && p < 1)) throw new Error("p must be in (0,1).");
    const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
    const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
    const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
    const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
    const lo = 0.02425;
    if (p < lo) {
        const q = Math.sqrt(-2 * Math.log(p));
        return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
    }
    if (p > 1 - lo) return -normInv(1 - p);
    const q = p - 0.5;
    const r = q * q;
    return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/** One-sided z for a confidence level, e.g. 0.95 -> 1.645. */
export const zOneSided = (confidence: number): number => normInv(confidence);

/** Wilson score bounds for a win rate. `z` is the (two-sided-equivalent) normal quantile. */
export function wilson(wins: number, n: number, z: number): { lower: number; upper: number } | null {
    if (n <= 0) return null;
    const p = wins / n;
    const z2 = z * z;
    const denom = 1 + z2 / n;
    const centre = (p + z2 / (2 * n)) / denom;
    const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
    return { lower: Math.max(0, centre - half), upper: Math.min(1, centre + half) };
}

/**
 * Confidence needed after testing `m` candidates (Bonferroni). Picking the best of many strategies
 * on the same data otherwise "finds" edges that are pure luck.
 */
export function adjustedConfidence(baseConfidence: number, m: number): number {
    const alpha = (1 - baseConfidence) / Math.max(1, m);
    return 1 - alpha;
}

/**
 * Fraction of bankroll to stake. Uses the *lower bound* of the win rate (not the point estimate),
 * a fractional-Kelly multiplier and a hard cap, so size only grows with proven edge.
 */
export function cappedKellyFraction(lowerWinRate: number, payoutRatio: number, kellyMultiplier: number, cap: number): number {
    const f = (lowerWinRate * (1 + payoutRatio) - 1) / payoutRatio;
    if (!(f > 0)) return 0;
    return Math.min(cap, f * kellyMultiplier);
}
