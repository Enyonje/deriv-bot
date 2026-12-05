import { analyseMarket } from "./market-intelligence";
import { evaluateStrategies } from "./strategy-agent";
import { approveTrade, type RiskExecutionContext } from "./risk-agent";
import type {
  AgentDecision,
  MarketObservation,
  RiskPolicy,
  RiskState,
  StrategySignal,
  TradeProposal,
} from "./types";

export interface DecisionConfig {
  stake: number;
  duration: number;
  durationUnit: "t" | "s" | "m";
  minConfidence: number;
  maxDataAgeMs?: number; // Default 2000ms for tick streams
  pullbackDuration?: { duration: number; durationUnit: "t" | "s" | "m" };
}

function normalizeConfidence100(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  const scaled = raw <= 1 ? raw * 100 : raw;
  return Math.max(0, Math.min(100, scaled));
}

function selectConsensusSignal(
  signals: StrategySignal[],
  minConfidence: number
): { selected: StrategySignal | null; reason?: string } {
  const safeSignals = Array.isArray(signals) ? signals : [];
  const normalized = safeSignals.map((s) => ({
    ...s,
    confidence: normalizeConfidence100(s.confidence),
  }));

  const qualified = normalized.filter((s) => s.confidence >= minConfidence);
  if (qualified.length === 0) {
    return {
      selected: null,
      reason: "No strategy met the minimum confidence threshold.",
    };
  }

  const sides = new Set(qualified.map((s) => s.side));
  if (sides.size > 1) {
    return {
      selected: null,
      reason: `Conflicting strategy signals (${[...sides].join(" vs ")}); standing down.`,
    };
  }

  // Pick highest-confidence signal; apply a modest 0-100 agreement bonus.
  const ranked = [...qualified].sort((a, b) => b.confidence - a.confidence);
  const best = ranked[0];
  const agreementBonus = ranked.length > 1 ? Math.min(4 * (ranked.length - 1), 8) : 0;

  return {
    selected: {
      ...best,
      confidence: Math.min(100, Math.round(best.confidence + agreementBonus)),
      reason:
        ranked.length > 1
          ? `${best.reason} (confirmed by ${ranked.length} aligned strategies)`
          : best.reason,
    },
  };
}

function computeEffectiveStake(
  configStake: number,
  policyMaxStake: number,
  consecutiveLosses: number
): number {
  const safeConfigStake = Number.isFinite(configStake) && configStake > 0 ? configStake : 0;
  const safeMaxStake = Number.isFinite(policyMaxStake) && policyMaxStake > 0 ? policyMaxStake : safeConfigStake;
  const cappedStake = Math.min(safeConfigStake, safeMaxStake);

  if (consecutiveLosses <= 0 || cappedStake <= 0) {
    return Number(cappedStake.toFixed(2));
  }

  // Anti-Martingale: halve stake once after a loss, capped at 50% of maxStake.
  const reduced = Math.min(cappedStake * 0.5, safeMaxStake * 0.5);
  return Number(reduced.toFixed(2));
}

/** One complete agent cycle: validate -> analyse -> strategize -> consensus -> risk gate -> decision. */
export function runDecisionCycle(
  input: MarketObservation,
  config: DecisionConfig,
  policy: RiskPolicy,
  state: RiskState,
  now = Date.now(),
  context?: RiskExecutionContext
): AgentDecision {
  const analysis = analyseMarket(input);
  const maxAge = config.maxDataAgeMs ?? 2000;
  const obsTimestamp =
    typeof input?.timestamp === "number" && Number.isFinite(input.timestamp)
      ? input.timestamp
      : now;
  const dataAgeMs = now - obsTimestamp;

  // 1. Hard pre-strategy data integrity & freshness gate
  if (dataAgeMs > maxAge || dataAgeMs < -5000) {
    return {
      status: "no_trade",
      proposal: null,
      risk: null,
      analysis,
      signals: [],
      summary: `Stale market observation (${dataAgeMs}ms old > ${maxAge}ms limit). Skipping cycle.`,
    };
  }

  if (
    analysis.warnings.length > 0 ||
    analysis.regime === "unknown" ||
    analysis.regime === "volatile" ||
    analysis.regime === "ranging"
  ) {
    return {
      status: "no_trade",
      proposal: null,
      risk: null,
      analysis,
      signals: [],
      summary: `Market not tradable: ${analysis.warnings.join(" ") || `Regime is ${analysis.regime}.`
        }`,
    };
  }

  // 2. Evaluate strategies and enforce consensus (no conflicting CALL/PUT bets)
  const effectiveMinConfidence = normalizeConfidence100(
    Math.max(policy.minConfidence, config.minConfidence)
  );
  const signals = evaluateStrategies(analysis);
  const { selected, reason } = selectConsensusSignal(signals, effectiveMinConfidence);

  if (!selected) {
    return {
      status: "no_trade",
      proposal: null,
      risk: null,
      analysis,
      signals,
      summary: reason ?? "No strategy produced a qualifying signal.",
    };
  }

  // 3. Anti-Martingale stake sizing & contract duration selection
  const effectiveStake = computeEffectiveStake(
    config.stake,
    policy.maxStake,
    state.consecutiveLosses
  );

  const usePullbackTiming =
    selected.strategyId === "ema_pullback" && config.pullbackDuration !== undefined;
  const duration = usePullbackTiming ? config.pullbackDuration!.duration : config.duration;
  const durationUnit = usePullbackTiming
    ? config.pullbackDuration!.durationUnit
    : config.durationUnit;

  // 4. Build proposal and run deterministic risk gate
  const proposal: TradeProposal = {
    symbol: input.symbol,
    side: selected.side,
    stake: effectiveStake,
    duration,
    durationUnit,
    strategyId: selected.strategyId,
    confidence: selected.confidence,
    rationale: [
      selected.reason,
      `Market regime: ${analysis.regime}`,
      `Trend strength: ${analysis.trendStrength.toFixed(2)}`,
      `RSI: ${analysis.rsi !== null ? analysis.rsi.toFixed(1) : "N/A"}`,
      `Stake: ${effectiveStake} (losses: ${state.consecutiveLosses})`,
    ],
    createdAt: now,
  };

  const risk = approveTrade(
    proposal,
    { ...policy, minConfidence: effectiveMinConfidence },
    state,
    now,
    { ...context, analysis }
  );

  return {
    status: risk.approved ? "approved" : "rejected",
    proposal,
    risk,
    analysis,
    signals,
    summary: risk.approved
      ? `APPROVED ${proposal.side} (${proposal.strategyId}) | Confidence: ${proposal.confidence}% | Stake: ${proposal.stake}`
      : `Trade rejected: ${risk.reasons.join(" ")}`,
  };
}