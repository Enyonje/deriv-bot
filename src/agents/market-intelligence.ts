import type { MarketAnalysis, MarketObservation, MarketRegime } from "./types";

const clamp = (n: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, n));

function ema(values: number[], period: number): number | null {
  if (period < 1 || values.length < period) return null;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let value = sum / period;
  const alpha = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    value = alpha * values[i] + (1 - alpha) * value;
  }
  return Number.isFinite(value) ? value : null;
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
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

// Bollinger Band %B to measure price position relative to recent volatility
function bollingerPercentB(values: number[], period = 20, stdDevMult = 2): number | null {
  if (values.length < period) return null;
  const slice = values.slice(-period);
  const mean = slice.reduce((a, b) => a + b, 0) / period;
  const variance = slice.reduce((acc, v) => acc + (v - mean) ** 2, 0) / period;
  const stdDev = Math.sqrt(variance);
  if (!Number.isFinite(stdDev) || stdDev === 0) return 0.5;
  const upper = mean + stdDevMult * stdDev;
  const lower = mean - stdDevMult * stdDev;
  const bandWidth = upper - lower;
  if (bandWidth === 0) return 0.5;
  return (values[values.length - 1] - lower) / bandWidth;
}

export type TradeSignal = "CALL" | "PUT" | "HOLD";

export interface EnhancedMarketAnalysis extends MarketAnalysis {
  emaBaseline: number | null; // 50 EMA macro trend filter
  percentB: number | null;
  signal: TradeSignal;
  confidence: number; // 0 to 1 score based on confluence
  rejectReasons: string[];
}

const MIN_OBSERVATIONS = 60;
const MIN_VOL = 0.00015;
const MAX_VOL = 0.0015;
const MIN_EFFICIENCY = 0.28;
const MIN_EMA_SPREAD_PCT = 0.0002;

export function analyseMarket(input: MarketObservation): EnhancedMarketAnalysis {
  const warnings: string[] = [];
  const rejectReasons: string[] = [];

  const sourcePrices = Array.isArray(input?.prices) ? input.prices : [];
  const prices = sourcePrices.filter(
    (p): p is number => typeof p === "number" && Number.isFinite(p) && p > 0
  );
  const lastPrice = prices.at(-1) ?? 0;
  const symbol = typeof input?.symbol === "string" && input.symbol.trim() ? input.symbol.trim() : "UNKNOWN";
  const timestamp = typeof input?.timestamp === "number" && Number.isFinite(input.timestamp) ? input.timestamp : Date.now();

  if (prices.length !== sourcePrices.length) {
    warnings.push("Invalid or non-positive prices filtered from market series.");
  }
  if (lastPrice <= 0) {
    warnings.push("No valid latest price available.");
  }
  if (prices.length < MIN_OBSERVATIONS) {
    warnings.push(`Insufficient history: at least ${MIN_OBSERVATIONS} valid observations required.`);
  }

  // Rolling 30-point window for regime structure
  const window = prices.slice(-30);
  const pctReturns: number[] = [];
  for (let i = 1; i < window.length; i++) {
    if (window[i - 1] > 0) {
      pctReturns.push((window[i] - window[i - 1]) / window[i - 1]);
    }
  }

  const meanPct =
    pctReturns.length > 0
      ? pctReturns.reduce((acc, r) => acc + r, 0) / pctReturns.length
      : 0;

  const volPct =
    pctReturns.length > 1
      ? Math.sqrt(
        pctReturns.reduce((sum, r) => sum + (r - meanPct) ** 2, 0) /
        (pctReturns.length - 1)
      )
      : 0;

  // Kaufman Efficiency Ratio (0 = pure noise, 1 = straight line)
  let absPath = 0;
  for (let i = 1; i < window.length; i++) {
    absPath += Math.abs(window[i] - window[i - 1]);
  }
  const netMove = window.length > 1 ? Math.abs(window[window.length - 1] - window[0]) : 0;
  const efficiency = absPath > 0 ? netMove / absPath : 0;

  const fast = ema(prices, 9);
  const slow = ema(prices, 21);
  const baseline = ema(prices, 50);
  const currentRsi = rsi(prices, 14);
  const previousRsi = prices.length > 1 ? rsi(prices.slice(0, -1), 14) : null;
  const percentB = bollingerPercentB(prices, 20, 2);

  const momentum = prices.length >= 6 ? lastPrice - prices[prices.length - 6] : 0;
  const momentumBase = prices.length >= 6 ? prices[prices.length - 6] : 0;
  const momentumPct = momentumBase > 0 ? momentum / momentumBase : 0;

  let regime: MarketRegime = "unknown";
  if (
    prices.length >= MIN_OBSERVATIONS &&
    lastPrice > 0 &&
    fast !== null &&
    slow !== null &&
    baseline !== null
  ) {
    if (volPct > MAX_VOL) {
      regime = "volatile";
      rejectReasons.push(
        `Volatility spike (${volPct.toFixed(5)}) exceeds max (${MAX_VOL}).`
      );
    } else if (volPct < MIN_VOL) {
      regime = "ranging";
      rejectReasons.push(
        `Market too flat (${volPct.toFixed(5)} < ${MIN_VOL}).`
      );
    } else if (efficiency < MIN_EFFICIENCY) {
      regime = "ranging";
      rejectReasons.push(
        `Low trend efficiency (${efficiency.toFixed(2)} < ${MIN_EFFICIENCY}).`
      );
    } else if (fast > slow && slow > baseline && momentumPct > 0) {
      regime = "bullish";
    } else if (fast < slow && slow < baseline && momentumPct < 0) {
      regime = "bearish";
    } else {
      regime = "ranging";
      rejectReasons.push("EMAs and 50 EMA baseline are not aligned.");
    }
  } else {
    rejectReasons.push("Warming up indicator history.");
  }

  let signal: TradeSignal = "HOLD";
  let confidence = 0;

  if (
    regime === "bullish" &&
    fast !== null &&
    slow !== null &&
    slow > 0 &&
    currentRsi !== null &&
    previousRsi !== null &&
    percentB !== null
  ) {
    const emaSpreadPct = (fast - slow) / slow;
    const rsiRising = currentRsi > previousRsi;
    const rsiHealthy = currentRsi >= 52 && currentRsi <= 66;
    const notOverextended = percentB >= 0.55 && percentB <= 0.92;
    const meaningfulSpread = emaSpreadPct > MIN_EMA_SPREAD_PCT;

    if (rsiRising && rsiHealthy && notOverextended && meaningfulSpread) {
      signal = "CALL";
      confidence = clamp(efficiency * 0.5 + (currentRsi - 50) / 40);
      rejectReasons.length = 0;
    } else {
      if (!rsiHealthy) {
        rejectReasons.push(`RSI out of bullish sweet spot (${currentRsi.toFixed(1)}).`);
      }
      if (!rsiRising) {
        rejectReasons.push("RSI momentum is rolling over.");
      }
      if (!notOverextended) {
        rejectReasons.push(`Price overextended on Bollinger %B (${percentB.toFixed(2)}).`);
      }
      if (!meaningfulSpread) {
        rejectReasons.push("EMA separation too narrow.");
      }
    }
  } else if (
    regime === "bearish" &&
    fast !== null &&
    slow !== null &&
    slow > 0 &&
    currentRsi !== null &&
    previousRsi !== null &&
    percentB !== null
  ) {
    const emaSpreadPct = (slow - fast) / slow;
    const rsiFalling = currentRsi < previousRsi;
    const rsiHealthy = currentRsi >= 34 && currentRsi <= 48;
    const notOverextended = percentB >= 0.08 && percentB <= 0.45;
    const meaningfulSpread = emaSpreadPct > MIN_EMA_SPREAD_PCT;

    if (rsiFalling && rsiHealthy && notOverextended && meaningfulSpread) {
      signal = "PUT";
      confidence = clamp(efficiency * 0.5 + (50 - currentRsi) / 40);
      rejectReasons.length = 0;
    } else {
      if (!rsiHealthy) {
        rejectReasons.push(`RSI out of bearish sweet spot (${currentRsi.toFixed(1)}).`);
      }
      if (!rsiFalling) {
        rejectReasons.push("RSI momentum is bouncing.");
      }
      if (!notOverextended) {
        rejectReasons.push(`Price overextended on Bollinger %B (${percentB.toFixed(2)}).`);
      }
      if (!meaningfulSpread) {
        rejectReasons.push("EMA separation too narrow.");
      }
    }
  }

  return {
    symbol,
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
    timestamp,
    warnings,
    signal,
    confidence,
    rejectReasons,
  };
}