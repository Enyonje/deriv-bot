import { analyseMarket } from "./market-intelligence";
import { evaluateStrategies } from "./strategy-agent";
import { approveTrade, type RiskExecutionContext } from "./risk-agent";
import type {
  AgentDecision,
  MarketObservation,
  RiskPolicy,
  RiskState,
  StrategySignal,
} from "./types";

export interface DecisionConfig {
  stake: number;
  duration: number;
  durationUnit: "t" | "s" | "m";
  minConfidence: number;
  maxDataAgeMs?: number; // Default 2000ms for tick streams
  pullbackDuration?: { duration: number; durationUnit: "t" | "s" | "m" };
}

function selectConsensusSignal(
  signals: StrategySignal[],
  minConfidence: number
): { selected: StrategySignal | null; reason?: string } {
  const qualified = signals.filter((s) => s.confidence >= minConfidence);
  if (qualified.length === 0) {
    return { selected: null, reason: "No strategy met the minimum confidence threshold." };
  }

  const sides = new Set(qualified.map((s) => s.side));
  if (sides.size > 1) {
    return {
      selected: null,
      reason: `Conflicting strategy signals (${[...sides].join(" vs ")}); standing down.`,
    };
  }

  // Pick highest-confidence signal; boost on 0-100 scale if multiple strategies agree.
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
  const dataAgeMs = now - input.timestamp;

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
      summary: `Market not tradable: ${analysis.warnings.join(" ") || `Regime is ${analysis.regime}.`}`,
    };
  }

  // 2. Evaluate strategies and enforce consensus (no conflicting CALL/PUT bets)
  const effectiveMinConfidence = Math.max(policy.minConfidence, config.minConfidence);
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

  // 3. Anti-Martingale stake sizing: halve stake during a losing streak
  const baseStake = Math.min(config.stake, policy.maxStake);
  const effectiveStake =
    state.consecutiveLosses > 0
      ? Math.max(0.35, Number((Math.min(baseStake, policy.maxStake * 0.5) * 0.5).toFixed(2)))
      : baseStake;

  // Use optional pullback-specific expiry if configured, otherwise default config expiry
  const usePullbackTiming =
    selected.strategyId === "ema_pullback" && config.pullbackDuration !== undefined;
  const duration = usePullbackTiming ? config.pullbackDuration!.duration : config.duration;
  const durationUnit = usePullbackTiming
    ? config.pullbackDuration!.durationUnit
    : config.durationUnit;

  // 4. Build proposal and run deterministic risk gate
  const proposal = {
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
      `RSI: ${analysis.rsi?.toFixed(1) ?? "N/A"}`,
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
