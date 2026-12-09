/**
 * Pure technical-analysis helpers. No React, no browser APIs, so they run in the trading
 * engines, the live chart, the watchlist and the Node test-suite alike.
 */

export interface Candle {
  /** Candle open time, epoch seconds. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export type Series = (number | null)[];

export function sma(values: number[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  if (period < 1 || values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** EMA seeded with the SMA of the first `period` values. */
export function emaSeries(values: number[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  if (period < 1 || values.length < period) return out;
  let value = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = value;
  const alpha = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    value = alpha * values[i] + (1 - alpha) * value;
    out[i] = value;
  }
  return out;
}

/** Wilder RSI as a full series. */
export function rsiSeries(values: number[], period = 14): Series {
  const out: Series = new Array(values.length).fill(null);
  if (values.length < period + 1) return out;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  const toRsi = () => (avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss));
  out[period] = toRsi();
  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(change, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
    out[i] = toRsi();
  }
  return out;
}

export interface MacdResult {
  macd: Series;
  signal: Series;
  hist: Series;
}

export function macdSeries(values: number[], fast = 12, slow = 26, signalPeriod = 9): MacdResult {
  const f = emaSeries(values, fast);
  const s = emaSeries(values, slow);
  const macd: Series = values.map((_, i) => (f[i] !== null && s[i] !== null ? (f[i] as number) - (s[i] as number) : null));
  const firstIdx = macd.findIndex((v) => v !== null);
  const signal: Series = new Array(values.length).fill(null);
  if (firstIdx >= 0) {
    const compact = macd.slice(firstIdx) as number[];
    const sig = emaSeries(compact, signalPeriod);
    for (let i = 0; i < sig.length; i++) signal[firstIdx + i] = sig[i];
  }
  const hist: Series = values.map((_, i) => (macd[i] !== null && signal[i] !== null ? (macd[i] as number) - (signal[i] as number) : null));
  return { macd, signal, hist };
}

export interface BollingerResult {
  mid: Series;
  upper: Series;
  lower: Series;
}

export function bollingerSeries(values: number[], period = 20, mult = 2): BollingerResult {
  const mid = sma(values, period);
  const upper: Series = new Array(values.length).fill(null);
  const lower: Series = new Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i++) {
    const m = mid[i] as number;
    let v = 0;
    for (let j = i - period + 1; j <= i; j++) v += (values[j] - m) ** 2;
    const sd = Math.sqrt(v / period);
    upper[i] = m + mult * sd;
    lower[i] = m - mult * sd;
  }
  return { mid, upper, lower };
}

/** Average true range (Wilder) at the last candle, or null when there is too little data. */
export function atr(candles: Candle[], period = 14): number | null {
  if (candles.length < period + 1) return null;
  const tr = (i: number) => {
    const c = candles[i];
    const p = candles[i - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - p), Math.abs(c.low - p));
  };
  let value = 0;
  for (let i = 1; i <= period; i++) value += tr(i);
  value /= period;
  for (let i = period + 1; i < candles.length; i++) value = (value * (period - 1) + tr(i)) / period;
  return value;
}

export interface Levels {
  support: number | null;
  resistance: number | null;
}

/** Nearest swing-high above and swing-low below the last close (fractal pivots). */
export function swingLevels(candles: Candle[], wing = 3, lookback = 120): Levels {
  const slice = candles.slice(-lookback);
  if (slice.length < wing * 2 + 3) return { support: null, resistance: null };
  const last = slice[slice.length - 1].close;
  let support: number | null = null;
  let resistance: number | null = null;
  for (let i = wing; i < slice.length - wing; i++) {
    let isHigh = true;
    let isLow = true;
    for (let k = 1; k <= wing; k++) {
      if (slice[i].high <= slice[i - k].high || slice[i].high <= slice[i + k].high) isHigh = false;
      if (slice[i].low >= slice[i - k].low || slice[i].low >= slice[i + k].low) isLow = false;
    }
    if (isHigh && slice[i].high > last && (resistance === null || slice[i].high < resistance)) resistance = slice[i].high;
    if (isLow && slice[i].low < last && (support === null || slice[i].low > support)) support = slice[i].low;
  }
  return { support, resistance };
}

export type CandlePattern =
  | "bullish_engulfing"
  | "bearish_engulfing"
  | "hammer"
  | "shooting_star"
  | "doji"
  | null;

export const PATTERN_LABEL: Record<Exclude<CandlePattern, null>, string> = {
  bullish_engulfing: "Bullish engulfing",
  bearish_engulfing: "Bearish engulfing",
  hammer: "Hammer",
  shooting_star: "Shooting star",
  doji: "Doji",
};

/** Classifies the most recent *closed* candle (pass candles without the forming one). */
export function candlePattern(candles: Candle[]): CandlePattern {
  if (candles.length < 2) return null;
  const c = candles[candles.length - 1];
  const p = candles[candles.length - 2];
  const range = c.high - c.low;
  if (range <= 0) return null;
  const body = Math.abs(c.close - c.open);
  const upper = c.high - Math.max(c.open, c.close);
  const lower = Math.min(c.open, c.close) - c.low;

  if (body / range < 0.1) return "doji";
  const prevBody = Math.abs(p.close - p.open);
  if (c.close > c.open && p.close < p.open && c.close >= p.open && c.open <= p.close && body > prevBody) return "bullish_engulfing";
  if (c.close < c.open && p.close > p.open && c.close <= p.open && c.open >= p.close && body > prevBody) return "bearish_engulfing";
  if (lower >= body * 2 && upper <= body * 0.6 && body / range < 0.4) return "hammer";
  if (upper >= body * 2 && lower <= body * 0.6 && body / range < 0.4) return "shooting_star";
  return null;
}

/** Aggregates a live tick stream into fixed-width candles. */
export class CandleBuilder {
  private list: Candle[] = [];

  constructor(readonly granularity: number, private readonly maxCandles = 500) {}

  get candles(): Candle[] {
    return this.list;
  }

  /** Replace everything with an exchange-supplied history (oldest first). */
  seed(candles: Candle[]) {
    this.list = candles.filter((c) => [c.open, c.high, c.low, c.close, c.time].every(Number.isFinite)).slice(-this.maxCandles);
  }

  push(epochSeconds: number, price: number) {
    if (!Number.isFinite(epochSeconds) || !Number.isFinite(price)) return;
    const bucket = Math.floor(epochSeconds / this.granularity) * this.granularity;
    const last = this.list[this.list.length - 1];
    if (last && last.time === bucket) {
      last.high = Math.max(last.high, price);
      last.low = Math.min(last.low, price);
      last.close = price;
    } else if (!last || bucket > last.time) {
      this.list.push({ time: bucket, open: price, high: price, low: price, close: price });
      if (this.list.length > this.maxCandles) this.list.shift();
    }
  }

  reset() {
    this.list = [];
  }
}

/** Parses Deriv `candles` / `ohlc` payload rows into Candle objects. */
export function parseCandles(rows: unknown): Candle[] {
  if (!Array.isArray(rows)) return [];
  const out: Candle[] = [];
  for (const r of rows as Record<string, unknown>[]) {
    const c: Candle = {
      time: Number(r.epoch ?? r.open_time),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
    };
    if ([c.time, c.open, c.high, c.low, c.close].every(Number.isFinite)) out.push(c);
  }
  return out;
}

/** Wilson score interval for a win rate, in percent. */
export function wilsonBoundsPct(wins: number, n: number, z = 1.96): { lower: number; upper: number } | null {
  if (!Number.isSafeInteger(wins) || !Number.isSafeInteger(n) || n <= 0 || wins < 0 || wins > n) return null;
  const p = wins / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = p + z2 / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return { lower: Math.max(0, ((centre - margin) / denom) * 100), upper: Math.min(100, ((centre + margin) / denom) * 100) };
}
