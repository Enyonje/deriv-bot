import type { MarketAnalysis, StrategySignal } from "./types";

const MIN_TREND_STRENGTH = 0.30;
const MIN_EMA_SPREAD_PCT = 0.00025; // 0.025% minimum separation
const MAX_EMA_SPREAD_PCT = 0.0022;  // 0.22% cap to avoid chasing parabolic blow-offs
const MAX_PRICE_EXTENSION_PCT = 0.0018; // Max distance price can be stretched from fast EMA

/**
 * Conservative deterministic signal generator.
 * `confidence` is a heuristic ranking score (0-100), NOT a probability of winning.
 */
export function evaluateStrategies(m: MarketAnalysis): StrategySignal[] {
  const out: StrategySignal[] = [];

  if (
    m.observations < 50 ||
    m.regime === "unknown" ||
    m.regime === "volatile" ||
    m.regime === "ranging"
  ) {
    return out;
  }
  if (
    m.warnings.some(
      (w) => w.startsWith("Invalid") || w.includes("No measurable") || w.includes("stand down")
    )
  ) {
    return out;
  }
  if (m.emaFast === null || m.emaSlow === null || m.rsi === null || m.lastPrice <= 0) {
    return out;
  }
  if (m.trendStrength < MIN_TREND_STRENGTH) {
    return out;
  }

  const prices = m.recentPrices;
  const recent = prices.slice(-10);
  const prior = prices.slice(-30, -10);
  if (recent.length < 10 || prior.length < 20) {
    return out;
  }

  const lastPrice = recent[recent.length - 1];
  const prevPrice = recent[recent.length - 2];
  const prev2Price = recent[recent.length - 3];

  const lastTickMove = lastPrice - prevPrice;
  const prevTickMove = prevPrice - prev2Price;
  const shortMove = lastPrice - recent[0];
  const priorMove = prior[prior.length - 1] - prior[0];

  // Bands scale with the market's own per-tick volatility (fractional), so low-tick-size markets
  // (forex, commodities) are not locked out by the absolute floors tuned for synthetics.
  const vol = Math.max(0, m.volatility);
  const minSpread = Math.min(MIN_EMA_SPREAD_PCT, Math.max(1e-7, vol * 0.5));
  const maxSpread = Math.max(MAX_EMA_SPREAD_PCT, vol * 12);
  const maxExtension = Math.max(MAX_PRICE_EXTENSION_PCT, vol * 8);
  const pullbackBand = Math.max(0.0004, vol * 1.5);

  // 1. EMA Spread Band (Must be trending, but NOT parabolically overextended)
  const emaSpreadPct = Math.abs(m.emaFast - m.emaSlow) / m.lastPrice;
  if (emaSpreadPct < minSpread || emaSpreadPct > maxSpread) {
    return out;
  }

  // 2. Price-to-Fast-EMA Extension Check (Prevents buying the top of a spike)
  const distFromFastEmaPct = Math.abs(lastPrice - m.emaFast) / m.lastPrice;
  if (distFromFastEmaPct > maxExtension) {
    return out;
  }

  // 3. Velocity / Deceleration Check (Ensure recent pace isn't collapsing vs prior window)
  const recentPace = Math.abs(shortMove) / 9;
  const priorPace = Math.abs(priorMove) / 19;
  const paceHealthy = priorPace > 0 ? recentPace >= priorPace * 0.55 : false;

  // Strict RSI direction (no tolerance for rolling over)
  const rsiRising = m.previousRsi === null ? false : m.rsi > m.previousRsi;
  const rsiFalling = m.previousRsi === null ? false : m.rsi < m.previousRsi;

  // Two consecutive ticks confirming immediate micro-direction
  const microConfirmUp = lastTickMove > 0 && prevTickMove >= 0;
  const microConfirmDown = lastTickMove < 0 && prevTickMove <= 0;

  const alignedUp = shortMove > 0 && priorMove > 0 && microConfirmUp;
  const alignedDown = shortMove < 0 && priorMove < 0 && microConfirmDown;

  // Tightened RSI sweet spots: avoids buying above 65 or selling below 35
  const notOverextendedUp = m.rsi >= 50 && m.rsi <= 65 && rsiRising;
  const notOverextendedDown = m.rsi >= 35 && m.rsi <= 50 && rsiFalling;

  // =========================================================================
  // STRATEGY 1: Trend Momentum Continuation (Clean, non-exhausted trend)
  // =========================================================================
  if (
    m.regime === "bullish" &&
    m.emaFast > m.emaSlow &&
    m.momentum > 0 &&
    alignedUp &&
    notOverextendedUp &&
    paceHealthy
  ) {
    const spreadBonus = Math.min(8, (emaSpreadPct / minSpread) * 2);
    const score = Math.min(88, Math.round(62 + m.trendStrength * 20 + spreadBonus));
    out.push({
      strategyId: "trend_momentum",
      side: "CALL",
      confidence: score,
      reason: "Bullish trend with healthy EMA spread, rising RSI (50-65), and non-extended price.",
    });
  }

  if (
    m.regime === "bearish" &&
    m.emaFast < m.emaSlow &&
    m.momentum < 0 &&
    alignedDown &&
    notOverextendedDown &&
    paceHealthy
  ) {
    const spreadBonus = Math.min(8, (emaSpreadPct / minSpread) * 2);
    const score = Math.min(88, Math.round(62 + m.trendStrength * 20 + spreadBonus));
    out.push({
      strategyId: "trend_momentum",
      side: "PUT",
      confidence: score,
      reason: "Bearish trend with healthy EMA spread, falling RSI (35-50), and non-extended price.",
    });
  }

  // =========================================================================
  // STRATEGY 2: EMA Pullback Bounce (Higher win-rate entry after brief dip)
  // =========================================================================
  // Checks if price dipped near/slightly below emaFast in the last 3 ticks and just bounced back above
  const nearFastEma = Math.abs(lastPrice - m.emaFast) / m.lastPrice <= pullbackBand;

  if (
    m.regime === "bullish" &&
    m.emaFast > m.emaSlow &&
    priorMove > 0 &&
    nearFastEma &&
    lastPrice > m.emaFast &&
    prevPrice <= m.emaFast && // Just reclaimed the fast EMA
    lastTickMove > 0 &&
    m.rsi >= 48 &&
    m.rsi <= 62 &&
    rsiRising
  ) {
    const score = Math.min(90, Math.round(66 + m.trendStrength * 22));
    out.push({
      strategyId: "ema_pullback",
      side: "CALL",
      confidence: score,
      reason: "Bullish pullback reclaimed 9 EMA with rising RSI confirmation.",
    });
  }

  if (
    m.regime === "bearish" &&
    m.emaFast < m.emaSlow &&
    priorMove < 0 &&
    nearFastEma &&
    lastPrice < m.emaFast &&
    prevPrice >= m.emaFast && // Just rejected below the fast EMA
    lastTickMove < 0 &&
    m.rsi >= 38 &&
    m.rsi <= 52 &&
    rsiFalling
  ) {
    const score = Math.min(90, Math.round(66 + m.trendStrength * 22));
    out.push({
      strategyId: "ema_pullback",
      side: "PUT",
      confidence: score,
      reason: "Bearish pullback rejected at 9 EMA with falling RSI confirmation.",
    });
  }

  return out.sort((a, b) => b.confidence - a.confidence);
}
