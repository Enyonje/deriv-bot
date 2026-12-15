import { efficiencyRatio, ema, tickVolatility } from "./indicators";
import type { Regime } from "./types";

export const REGIME_MIN_HISTORY = 80;

export interface RegimeReading {
    regime: Regime;
    efficiency: number | null;
    volatilityRatio: number | null;
    detail: string;
}

/**
 * One regime classifier for the whole app.
 *  - volatile: short-term tick volatility is >2.5x its longer-run level (news/spike), nobody trades it.
 *  - trend_*: efficiency ratio >= 0.30 and the 20/50 EMAs agree on direction.
 *  - range: efficiency ratio < 0.15.
 *  - otherwise "insufficient" (no clear state => no trade).
 */
export function classifyRegime(prices: readonly number[]): RegimeReading {
    if (prices.length < REGIME_MIN_HISTORY) {
        return { regime: "insufficient", efficiency: null, volatilityRatio: null, detail: `Need ${REGIME_MIN_HISTORY} ticks, have ${prices.length}.` };
    }
    const er = efficiencyRatio(prices, 30);
    const shortVol = tickVolatility(prices, 15);
    const longVol = tickVolatility(prices, 75);
    const fast = ema(prices, 20);
    const slow = ema(prices, 50);
    if (er === null || shortVol === null || longVol === null || fast === null || slow === null || longVol === 0) {
        return { regime: "insufficient", efficiency: er, volatilityRatio: null, detail: "Indicators not ready." };
    }
    const vr = shortVol / longVol;
    if (vr > 2.5) return { regime: "volatile", efficiency: er, volatilityRatio: vr, detail: `Volatility spike (${vr.toFixed(1)}x normal).` };
    if (er >= 0.3 && fast > slow) return { regime: "trend_up", efficiency: er, volatilityRatio: vr, detail: `Uptrend, efficiency ${er.toFixed(2)}.` };
    if (er >= 0.3 && fast < slow) return { regime: "trend_down", efficiency: er, volatilityRatio: vr, detail: `Downtrend, efficiency ${er.toFixed(2)}.` };
    if (er < 0.15) return { regime: "range", efficiency: er, volatilityRatio: vr, detail: `Range-bound, efficiency ${er.toFixed(2)}.` };
    return { regime: "insufficient", efficiency: er, volatilityRatio: vr, detail: `No clear state (efficiency ${er.toFixed(2)}).` };
}
