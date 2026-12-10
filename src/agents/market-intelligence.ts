import type { MarketAnalysis, MarketObservation, MarketRegime } from "./types";

const clamp = (n: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, n));

function ema(values: number[], period: number): number | null {
  if (values.length < period) return null;
  let value = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const alpha = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    value = alpha * values[i] + (1 - alpha) * value;
  }
  return value;
}

function rsi(values: number[], period = 14): number | null {
  if (values.length < period + 1) return null;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(change, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
  }
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

// Bollinger Band %B to measure price position relative to recent volatility
function bollingerPercentB(values: number[], period = 20, stdDevMult = 2): number | null {
  if (values.length < period) return null;
  const slice = values.slice(-period);
  const mean = slice.reduce((a, b) => a + b, 0) / period;
  const variance = slice.reduce((sum, v) => sum + (v - mean) ** 2, 0) / period;
  const stdDev = Math.sqrt(variance);
  if (stdDev === 0) return 0.5;
  const upper = mean + stdDevMult * stdDev;
  const lower = mean - stdDevMult * stdDev;
  return (values[values.length - 1] - lower) / (upper - lower);
}

export type TradeSignal = "CALL" | "PUT" | "HOLD";

export interface EnhancedMarketAnalysis extends MarketAnalysis {
  emaBaseline: number | null; // 50 EMA macro trend filter
  percentB: number | null;
  signal: TradeSignal;
  confidence: number; // 0 to 1 score based on confluence
  rejectReasons: string[];
}

export function analyseMarket(input: MarketObservation): EnhancedMarketAnalysis {
  const warnings: string[] = [];
  const rejectReasons: string[] = [];
  const prices = input.prices.filter((p) => Number.isFinite(p) && p > 0);
  const lastPrice = prices.at(-1) ?? 0;

  if (prices.length !== input.prices.length || lastPrice <= 0) {
    warnings.push("Invalid or non-positive prices filtered from market series.");
  }
  if (prices.length < 60) {
    warnings.push("Insufficient history: at least 60 valid observations required.");
  }

  // Rolling 30-point window for regime structure
  const window = prices.slice(-30);
  const pctReturns = window.slice(1).map((p, i) => (p - window[i]) / window[i]);
  const meanPct = pctReturns.length
    ? pctReturns.reduce((a, b) => a + b, 0) / pctReturns.length
    : 0;
  const volPct = pctReturns.length > 1
    ? Math.sqrt(
      pctReturns.reduce((sum, r) => sum + (r - meanPct) ** 2, 0) / (pctReturns.length - 1)
    )
    : 0;

  // Kaufman Efficiency Ratio (0 = pure noise, 1 = straight line)
  const pointDiffs = window.slice(1).map((p, i) => p - window[i]);
  const absPath = pointDiffs.reduce((sum, d) => sum + Math.abs(d), 0);
  const netMove = window.length > 1 ? Math.abs(window.at(-1)! - window[0]) : 0;
  const efficiency = absPath > 0 ? netMove / absPath : 0;

  const fast = ema(prices, 9);
  const slow = ema(prices, 21);
  const baseline = ema(prices, 50); // Higher-timeframe / macro anchor
  const currentRsi = rsi(prices, 14);
  const previousRsi = prices.length > 1 ? rsi(prices.slice(0, -1), 14) : null;
  const percentB = bollingerPercentB(prices, 20, 2);

  const momentum = prices.length >= 6 ? lastPrice - prices[prices.length - 6] : 0;
  const momentumPct = prices.length >= 6 && prices[prices.length - 6] > 0
    ? momentum / prices[prices.length - 6]
    : 0;

  // 1. Volatility gate. Thresholds are RELATIVE to the market's own recent behaviour so the same
  //    analyst works on forex/commodities (tiny tick moves) and synthetics (large tick moves).
  //    A fixed absolute floor used to label most non-synthetic markets "too flat" forever.
  const longWindow = prices.slice(-120);
  const longReturns = longWindow.slice(1).map((p, i) => (p - longWindow[i]) / longWindow[i]);
  const longMean = longReturns.length ? longReturns.reduce((a, b) => a + b, 0) / longReturns.length : 0;
  const longVol = longReturns.length > 1
    ? Math.sqrt(longReturns.reduce((sum, r) => sum + (r - longMean) ** 2, 0) / (longReturns.length - 1))
    : 0;
  const DEAD_VOL = 1e-7; // genuinely no movement
  const MAX_VOL_ABS = 0.004; // absolute blow-off ceiling
  const SPIKE_RATIO = 3; // short-window vol vs the market's own longer-window vol

  let regime: MarketRegime = "unknown";
  if (prices.length >= 60 && fast !== null && slow !== null && baseline !== null) {
    if (volPct > MAX_VOL_ABS || (prices.length >= 90 && longVol > 0 && volPct > longVol * SPIKE_RATIO)) {
      regime = "volatile";
      rejectReasons.push("Volatility spike exceeds safe threshold.");
    } else if (volPct < DEAD_VOL) {
      regime = "ranging";
      rejectReasons.push("Market too flat (insufficient volatility).");
    } else if (efficiency < 0.28) {
      // Raised from 0.20 to 0.28 to filter out choppy drift
      regime = "ranging";
      rejectReasons.push(`Low trend efficiency (${efficiency.toFixed(2)} < 0.28).`);
    } else if (fast > slow && slow > baseline && momentumPct > 0) {
      regime = "bullish";
    } else if (fast < slow && slow < baseline && momentumPct < 0) {
      regime = "bearish";
    } else {
      regime = "ranging";
      rejectReasons.push("EMAs and macro baseline (50 EMA) are not aligned.");
    }
  } else {
    rejectReasons.push("Warming up indicator history.");
  }

  // 2. Strict Confluence Gate for High-Probability Entries
  let signal: TradeSignal = "HOLD";
  let confidence = 0;

  if (
    regime === "bullish" &&
    fast !== null &&
    slow !== null &&
    currentRsi !== null &&
    previousRsi !== null &&
    percentB !== null
  ) {
    const emaSpreadPct = (fast - slow) / slow;
    const rsiRising = currentRsi > previousRsi;
    // Sweet spot: strong momentum (52-66), NOT yet overbought (>68)
    const rsiHealthy = currentRsi >= 52 && currentRsi <= 66;
    // Price is in upper half of Bollinger Band, but not piercing extreme top (>0.92)
    const notOverextended = percentB >= 0.55 && percentB <= 0.92;
    const meaningfulSpread = emaSpreadPct > 0.0002;

    if (rsiRising && rsiHealthy && notOverextended && meaningfulSpread) {
      signal = "CALL";
      confidence = clamp(efficiency * 0.5 + (currentRsi - 50) / 40);
    } else {
      if (!rsiHealthy) rejectReasons.push(`RSI out of bullish sweet spot (${currentRsi.toFixed(1)}).`);
      if (!rsiRising) rejectReasons.push("RSI momentum is rolling over.");
      if (!notOverextended) rejectReasons.push(`Price overextended on Bollinger %B (${percentB.toFixed(2)}).`);
      if (!meaningfulSpread) rejectReasons.push("EMA separation too narrow.");
    }
  } else if (
    regime === "bearish" &&
    fast !== null &&
    slow !== null &&
    currentRsi !== null &&
    previousRsi !== null &&
    percentB !== null
  ) {
    const emaSpreadPct = (slow - fast) / slow;
    const rsiFalling = currentRsi < previousRsi;
    // Sweet spot: bearish momentum (34-48), NOT yet oversold (<32)
    const rsiHealthy = currentRsi >= 34 && currentRsi <= 48;
    const notOverextended = percentB >= 0.08 && percentB <= 0.45;
    const meaningfulSpread = emaSpreadPct > 0.0002;

    if (rsiFalling && rsiHealthy && notOverextended && meaningfulSpread) {
      signal = "PUT";
      confidence = clamp(efficiency * 0.5 + (50 - currentRsi) / 40);
    } else {
      if (!rsiHealthy) rejectReasons.push(`RSI out of bearish sweet spot (${currentRsi.toFixed(1)}).`);
      if (!rsiFalling) rejectReasons.push("RSI momentum is bouncing.");
      if (!notOverextended) rejectReasons.push(`Price overextended on Bollinger %B (${percentB.toFixed(2)}).`);
      if (!meaningfulSpread) rejectReasons.push("EMA separation too narrow.");
    }
  }

  return {
    symbol: input.symbol,
    regime,
    lastPrice,
    emaFast: fast,
    emaSlow: slow,
    emaBaseline: baseline,
    rsi: currentRsi,
    previousRsi,
    percentB,
    recentPrices: prices.slice(-60),
    volatility: volPct,
    momentum,
    trendStrength: clamp(efficiency),
    observations: prices.length,
    timestamp: input.timestamp,
    warnings,
    signal,
    confidence,
    rejectReasons,
  };
}
