import { analyseMarket, type EnhancedMarketAnalysis } from "./market-intelligence";
import { evaluateStrategies } from "./strategy-agent";
import type { StrategySignal, TradeSide } from "./types";
import { PoolTracker, REVERSION_STRATEGY_IDS } from "../strategy/strategies";
import { DEFAULT_SETTINGS } from "../strategy/settings";
import {
  atr,
  candlePattern,
  emaSeries,
  macdSeries,
  swingLevels,
  wilsonBoundsPct,
  PATTERN_LABEL,
  type Candle,
  type CandlePattern,
  type Levels,
} from "./technicals";

/**
 * One brain for both halves of the app.
 *
 * - Market analysis (regime, EMAs, RSI, Bollinger) proposes the context.
 * - Strategy signals propose the trade.
 * - Candle context (higher-timeframe trend, MACD, ATR, support/resistance, candle pattern) confirms or vetoes.
 * - The StrategyLedger (real/paper results) feeds back: a strategy that has demonstrably no edge is vetoed,
 *   and a proven one earns a small score bonus.
 *
 * `score` is a ranking score, NOT a probability of winning.
 */

export type Profile = "strict" | "balanced";

export const PROFILE_MIN_SCORE: Record<Profile, number> = { strict: 74, balanced: 68 };
/** Score given to a scanner-pool signal (it has already passed the pool's own 3-condition confidence check). */
export const POOL_SIGNAL_SCORE = 72;
const ROOM_MIN_ATR = 0.3;
export const MIN_CANDLES_FOR_CONTEXT = 50;
export const LEDGER_VETO_MIN_TRADES = 20;
export const DEFAULT_BREAKEVEN_PCT = 55;

export interface LedgerRecord {
  trades: number;
  wins: number;
}

export interface EvidenceStats {
  n: number;
  wins: number;
  winRatePct: number | null;
  lowerPct: number | null;
  upperPct: number | null;
}

/** Win/loss record per strategy. Serialisable so the browser can persist it. */
export class StrategyLedger {
  private rec: Record<string, LedgerRecord> = {};

  constructor(initial?: Record<string, LedgerRecord> | null) {
    if (initial && typeof initial === "object") {
      for (const [k, v] of Object.entries(initial)) {
        if (v && Number.isSafeInteger(v.trades) && Number.isSafeInteger(v.wins) && v.wins >= 0 && v.wins <= v.trades) {
          this.rec[k] = { trades: v.trades, wins: v.wins };
        }
      }
    }
  }

  record(key: string, won: boolean) {
    const r = (this.rec[key] ??= { trades: 0, wins: 0 });
    r.trades++;
    if (won) r.wins++;
  }

  stats(key: string): EvidenceStats {
    const r = this.rec[key];
    if (!r || r.trades === 0) return { n: 0, wins: 0, winRatePct: null, lowerPct: null, upperPct: null };
    const b = wilsonBoundsPct(r.wins, r.trades);
    return { n: r.trades, wins: r.wins, winRatePct: (r.wins / r.trades) * 100, lowerPct: b?.lower ?? null, upperPct: b?.upper ?? null };
  }

  keys(): string[] {
    return Object.keys(this.rec);
  }

  toJSON(): Record<string, LedgerRecord> {
    return JSON.parse(JSON.stringify(this.rec));
  }

  clear() {
    this.rec = {};
  }
}

export interface Check {
  name: string;
  pass: boolean;
  /** A failed hard check blocks the trade whatever the score. */
  hard: boolean;
  detail: string;
}

export interface CandleContext {
  ready: boolean;
  candleCount: number;
  htf: "up" | "down" | "flat" | "unknown";
  macdHist: number | null;
  macdRising: boolean | null;
  atr: number | null;
  levels: Levels;
  pattern: CandlePattern;
}

export interface UnifiedInput {
  symbol: string;
  /** Recent tick prices, oldest first. */
  ticks: number[];
  /** Candles (oldest first); the last may still be forming. */
  candles?: Candle[];
  ledger?: StrategyLedger | null;
  profile?: Profile;
  breakevenPct?: number;
  now?: number;
}

export interface UnifiedVerdict {
  symbol: string;
  verdict: TradeSide | "WAIT";
  score: number;
  minScore: number;
  strategyId: string | null;
  headline: string;
  reasons: string[];
  blockers: string[];
  checks: Check[];
  analysis: EnhancedMarketAnalysis;
  signals: StrategySignal[];
  context: CandleContext;
  evidence: EvidenceStats | null;
  profile: Profile;
}

function resolveTimestamp(input: Pick<UnifiedInput, "candles" | "now">): number {
  if (typeof input.now === "number" && Number.isFinite(input.now)) {
    return input.now;
  }
  const lastCandle = input.candles?.[input.candles.length - 1] as
    | (Candle & { time?: number; epoch?: number })
    | undefined;
  const rawSec = lastCandle?.epoch ?? lastCandle?.time ?? 0;
  return Number.isFinite(rawSec) && rawSec > 0 ? Number(rawSec) * 1000 : 0;
}

export function buildContext(candles: Candle[] | undefined): CandleContext {
  const list = candles ?? [];
  const empty: CandleContext = {
    ready: false,
    candleCount: list.length,
    htf: "unknown",
    macdHist: null,
    macdRising: null,
    atr: null,
    levels: { support: null, resistance: null },
    pattern: null,
  };
  if (list.length < MIN_CANDLES_FOR_CONTEXT) return empty;

  const closes = list.map((c) => c.close);
  const e20 = emaSeries(closes, 20);
  const e50 = emaSeries(closes, 50);
  const a = e20[e20.length - 1];
  const b = e50[e50.length - 1];
  const last = closes[closes.length - 1];
  let htf: CandleContext["htf"] = "flat";
  if (a !== null && b !== null) {
    if (a > b && last > b) htf = "up";
    else if (a < b && last < b) htf = "down";
  } else htf = "unknown";

  const m = macdSeries(closes);
  const h = m.hist[m.hist.length - 1];
  const hp = m.hist[m.hist.length - 2];
  const closed = list.slice(0, -1);

  return {
    ready: true,
    candleCount: list.length,
    htf,
    macdHist: h,
    macdRising: h !== null && hp !== null ? h > hp : null,
    atr: atr(closed),
    levels: swingLevels(closed),
    pattern: candlePattern(closed),
  };
}

const bullishPatterns: CandlePattern[] = ["bullish_engulfing", "hammer"];
const bearishPatterns: CandlePattern[] = ["bearish_engulfing", "shooting_star"];

function roomCheck(side: TradeSide, price: number, ctx: CandleContext): Check {
  const a = ctx.atr;
  const target = side === "CALL" ? ctx.levels.resistance : ctx.levels.support;
  if (a === null || target === null) {
    return { name: "Room to run", pass: true, hard: true, detail: "No nearby swing level in the way." };
  }
  const dist = Math.abs(target - price) / a;
  const pass = dist >= ROOM_MIN_ATR;
  return {
    name: "Room to run",
    pass,
    hard: true,
    detail: pass
      ? `Nearest ${side === "CALL" ? "resistance" : "support"} is ${dist.toFixed(1)} ATR away.`
      : `Price is only ${dist.toFixed(1)} ATR from ${side === "CALL" ? "resistance" : "support"}.`,
  };
}

function ledgerCheck(
  strategyId: string | null,
  ledger: StrategyLedger | null | undefined,
  breakeven: number,
): { check: Check | null; evidence: EvidenceStats | null; bonus: number } {
  if (!ledger || !strategyId) return { check: null, evidence: null, bonus: 0 };
  const ev = ledger.stats(strategyId);
  if (ev.n < LEDGER_VETO_MIN_TRADES || ev.upperPct === null || ev.lowerPct === null) {
    return {
      check: { name: "Track record", pass: true, hard: true, detail: ev.n ? `${ev.wins}/${ev.n} won so far; too few trades to judge.` : "No trades recorded for this strategy yet." },
      evidence: ev,
      bonus: 0,
    };
  }
  if (ev.upperPct < breakeven) {
    return {
      check: { name: "Track record", pass: false, hard: true, detail: `${ev.wins}/${ev.n} won (${ev.winRatePct!.toFixed(0)}%); even the optimistic estimate ${ev.upperPct.toFixed(0)}% is below break-even ${breakeven}%.` },
      evidence: ev,
      bonus: 0,
    };
  }
  const proven = ev.lowerPct > breakeven;
  return {
    check: { name: "Track record", pass: true, hard: true, detail: `${ev.wins}/${ev.n} won (${ev.winRatePct!.toFixed(0)}%); cautious estimate ${ev.lowerPct.toFixed(0)}%${proven ? " is above break-even." : "."}` },
    evidence: ev,
    bonus: proven ? 5 : 0,
  };
}

/**
 * The scanner's strategies (EMA+RSI, RSI/Bollinger reversion, breakout), replayed over the tick history so
 * single-market analysis uses exactly the same strategy set as the multi-market scanner. Only signals
 * emitted on the latest tick count.
 */
function poolSignals(symbol: string, ticks: number[]): StrategySignal[] {
  const pool = new PoolTracker(symbol, DEFAULT_SETTINGS, { includeAgent: false });
  let latest: ReturnType<PoolTracker["update"]> = [];
  for (const t of ticks.slice(-200)) latest = pool.update(t);
  return latest.map((p) => ({
    strategyId: p.strategyId,
    side: p.side,
    confidence: POOL_SIGNAL_SCORE,
    reason: p.reason,
  }));
}

/** Full decision: should the bot trade this market right now, and which way? */
export function analyseUnified(input: UnifiedInput): UnifiedVerdict {
  const profile = input.profile ?? "strict";
  const minScore = PROFILE_MIN_SCORE[profile];
  const breakeven = input.breakevenPct ?? DEFAULT_BREAKEVEN_PCT;
  const analysis = analyseMarket({
    symbol: input.symbol,
    prices: input.ticks.slice(-200),
    timestamp: resolveTimestamp(input),
  });
  const context = buildContext(input.candles);
  const base = { symbol: input.symbol, minScore, analysis, context, profile };

  // Warm-up problems and volatility spikes block everything. A ranging market is NOT blocked outright any
  // more: reversion strategies trade it, and the trend strategies simply return nothing there.
  const tradable = analysis.warnings.length === 0 && analysis.regime !== "volatile" && analysis.regime !== "unknown";
  if (!tradable) {
    const why = analysis.warnings[0] ?? analysis.rejectReasons[0] ?? `Regime is ${analysis.regime}.`;
    return { ...base, verdict: "WAIT", score: 0, strategyId: null, headline: `Wait: ${why}`, reasons: [], blockers: [why, ...analysis.rejectReasons.slice(1, 3)], checks: [], signals: [], evidence: null };
  }

  const signals = [...evaluateStrategies(analysis), ...poolSignals(input.symbol, input.ticks)].sort((a, b) => b.confidence - a.confidence);
  const top = signals[0];
  if (!top) {
    const why = `${analysis.regime} regime, but no strategy setup is complete yet.`;
    return { ...base, verdict: "WAIT", score: 0, strategyId: null, headline: `Wait: ${why}`, reasons: [], blockers: [why], checks: [{ name: "Regime", pass: true, hard: true, detail: `${analysis.regime}, efficiency ${analysis.trendStrength.toFixed(2)}.` }], signals, evidence: null };
  }
  const opposing = signals.find((x) => x.side !== top.side && x.confidence >= top.confidence - 5);
  if (opposing) {
    const why = `Conflicting strategies (${top.strategyId} ${top.side} vs ${opposing.strategyId} ${opposing.side}); standing down.`;
    return { ...base, verdict: "WAIT", score: 0, strategyId: null, headline: `Wait: ${why}`, reasons: [], blockers: [why], checks: [], signals, evidence: null };
  }
  const reversion = REVERSION_STRATEGY_IDS.has(top.strategyId);

  const side = top.side;
  const dir = side === "CALL" ? "up" : "down";
  const checks: Check[] = [];
  let score = top.confidence;
  const reasons: string[] = [top.reason];

  checks.push({ name: "Regime", pass: true, hard: true, detail: `${analysis.regime}, efficiency ${analysis.trendStrength.toFixed(2)}.` });
  checks.push({ name: "Strategy signal", pass: true, hard: true, detail: `${top.strategyId.replaceAll("_", " ")} says ${side} (${top.confidence}).` });

  // Candle context ----------------------------------------------------
  if (!context.ready) {
    checks.push({ name: "Candle context", pass: profile !== "strict", hard: profile === "strict", detail: `Only ${context.candleCount}/${MIN_CANDLES_FOR_CONTEXT} candles loaded; higher-timeframe checks unavailable.` });
    if (profile !== "strict") score -= 6;
  } else {
    const htfOk = context.htf === dir;
    const htfOpposite = context.htf === (dir === "up" ? "down" : "up");
    const macdAgrees = context.macdHist !== null && (side === "CALL" ? context.macdHist > 0 : context.macdHist < 0);
    if (reversion) {
      // Counter-trend by design: trend and MACD are reported but neither blocks nor scores.
      checks.push({ name: "Higher timeframe", pass: true, hard: false, detail: `1m EMA20/50 trend is ${context.htf} (reversion trades against it by design).` });
    } else {
      checks.push({
        name: "Higher timeframe",
        pass: profile === "strict" ? htfOk : !htfOpposite,
        hard: true,
        detail: `1m EMA20/50 trend is ${context.htf}.`,
      });
      score += htfOk ? 6 : htfOpposite ? -12 : -4;

      checks.push({
        name: "MACD momentum",
        pass: macdAgrees,
        hard: profile === "strict",
        detail: context.macdHist === null ? "MACD unavailable." : `Histogram ${context.macdHist >= 0 ? "+" : ""}${context.macdHist.toPrecision(3)}${context.macdRising ? ", strengthening" : ", fading"}.`,
      });
      score += macdAgrees ? (context.macdRising ? 6 : 3) : -8;
    }

    checks.push(roomCheck(side, analysis.lastPrice, context));
    const room = checks[checks.length - 1];
    score += room.pass ? 2 : -10;

    if (context.pattern) {
      const supports = (side === "CALL" ? bullishPatterns : bearishPatterns).includes(context.pattern);
      const against = (side === "CALL" ? bearishPatterns : bullishPatterns).includes(context.pattern);
      if (supports || against) {
        checks.push({ name: "Candle pattern", pass: !against, hard: false, detail: `${PATTERN_LABEL[context.pattern as Exclude<CandlePattern, null>]} on the last closed candle.` });
        score += supports ? 4 : -6;
      }
    }
  }

  // Feedback from real results ---------------------------------------
  const led = ledgerCheck(top.strategyId, input.ledger, breakeven);
  if (led.check) checks.push(led.check);
  score += led.bonus;

  score = Math.max(0, Math.min(100, Math.round(score)));

  const blockers = checks.filter((c) => !c.pass && c.hard).map((c) => `${c.name}: ${c.detail}`);
  if (score < minScore) blockers.push(`Score ${score} is below the ${profile} threshold of ${minScore}.`);
  for (const c of checks) if (c.pass && c.hard && c.name !== "Regime" && c.name !== "Strategy signal") reasons.push(`${c.name}: ${c.detail}`);

  const go = blockers.length === 0;
  return {
    ...base,
    verdict: go ? side : "WAIT",
    score,
    strategyId: top.strategyId,
    headline: go ? `${side === "CALL" ? "Higher" : "Lower"} · score ${score}` : `Wait: ${blockers[0]}`,
    reasons,
    blockers,
    checks,
    signals,
    evidence: led.evidence,
  };
}

export interface SideAssessment {
  allow: boolean;
  reason: string;
}

/**
 * Second opinion for signals produced elsewhere (e.g. the multi-market scanner). It only blocks a trade the
 * analyst has positive evidence against, so reversion strategies still work in ranging markets.
 */
export function assessSide(input: Omit<UnifiedInput, "ledger" | "profile">, side: TradeSide, strategyId?: string | null): SideAssessment {
  const context = buildContext(input.candles);
  const analysis = analyseMarket({
    symbol: input.symbol,
    prices: input.ticks.slice(-200),
    timestamp: resolveTimestamp(input),
  });
  if (analysis.regime === "volatile") return { allow: false, reason: "analyst: volatility spike" };
  if (!context.ready) return { allow: true, reason: "analyst: no candle context yet, not filtering" };

  const dir = side === "CALL" ? "up" : "down";
  const opp = dir === "up" ? "down" : "up";
  const macdAgainst = context.macdHist !== null && (side === "CALL" ? context.macdHist < 0 : context.macdHist > 0);
  const reversion = strategyId != null && REVERSION_STRATEGY_IDS.has(strategyId);
  if (!reversion && context.htf === opp && macdAgainst) return { allow: false, reason: `analyst: 1m trend and MACD both point ${opp}` };

  const room = roomCheck(side, analysis.lastPrice, context);
  if (!room.pass) return { allow: false, reason: `analyst: ${room.detail}` };
  return { allow: true, reason: "analyst: no objection" };
}