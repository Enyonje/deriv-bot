import type {
  MarketAnalysis,
  RiskDecision,
  RiskPolicy,
  RiskState,
  TradeProposal,
} from "./types";

const MAX_DURATION_BY_UNIT: Record<TradeProposal["durationUnit"], number> = {
  t: 100,
  s: 3600,
  m: 1440,
};

const MAX_PROPOSAL_AGE_MS = 10_000;
const DEFAULT_TRADE_COOLDOWN_MS = 45_000;
const POST_LOSS_COOLDOWN_MS = 300_000;

export interface RiskExecutionContext {
  lastTradeAt?: number;
  lastLossAt?: number;
  hasOpenContract?: boolean;
  analysis?: MarketAnalysis;
}

/** Independent hard gate. A strategy or language model cannot override these checks. */
export function approveTrade(
  proposal: TradeProposal,
  policy: RiskPolicy,
  state: RiskState,
  now = Date.now(),
  context?: RiskExecutionContext
): RiskDecision {
  const reasons: string[] = [];

  const policyNumbers = [
    policy.maxStake,
    policy.maxSessionLoss,
    policy.maxDailyLoss,
    policy.maxConsecutiveLosses,
    policy.maxTradesPerSession,
    policy.minConfidence,
  ];
  const stateNumbers = [
    state.sessionPnl,
    state.dailyPnl,
    state.consecutiveLosses,
    state.tradesThisSession,
  ];

  const policyInvalid =
    policyNumbers.some((v) => !Number.isFinite(v)) ||
    policy.maxStake <= 0 ||
    policy.maxSessionLoss <= 0 ||
    policy.maxDailyLoss <= 0 ||
    !Number.isInteger(policy.maxConsecutiveLosses) ||
    policy.maxConsecutiveLosses < 1 ||
    !Number.isInteger(policy.maxTradesPerSession) ||
    policy.maxTradesPerSession < 1 ||
    policy.minConfidence < 0 ||
    policy.minConfidence > 100;

  if (policyInvalid) {
    reasons.push("Risk policy is invalid; fail-closed approval required.");
  }

  const stateInvalid =
    stateNumbers.some((v) => !Number.isFinite(v)) ||
    !Number.isInteger(state.consecutiveLosses) ||
    state.consecutiveLosses < 0 ||
    !Number.isInteger(state.tradesThisSession) ||
    state.tradesThisSession < 0;

  if (stateInvalid) {
    reasons.push("Risk state is invalid; fail-closed approval required.");
  }

  if (policyInvalid || stateInvalid) {
    return { approved: false, reasons, checkedAt: now };
  }

  if (!state.tradingEnabled) {
    reasons.push("Trading is paused or disabled.");
  }
  if (state.accountType === "real" && !policy.allowRealAccount) {
    reasons.push("Real-account execution is not enabled by policy.");
  }

  if (context?.hasOpenContract) {
    reasons.push("An active contract is already open; overlapping trades are blocked.");
  }
  if (context?.lastTradeAt && now - context.lastTradeAt < DEFAULT_TRADE_COOLDOWN_MS) {
    reasons.push("Trade cooldown active; preventing wave stacking.");
  }
  if (context?.lastLossAt && now - context.lastLossAt < POST_LOSS_COOLDOWN_MS) {
    reasons.push("Post-loss cooldown active; waiting for market structure to stabilize.");
  }
  if (context?.analysis) {
    if (context.analysis.warnings.length > 0) {
      reasons.push(`Market analysis warnings active: ${context.analysis.warnings.join("; ")}`);
    }
    if (context.analysis.regime !== "bullish" && context.analysis.regime !== "bearish") {
      reasons.push(`Market regime "${context.analysis.regime}" is not cleared for directional trades.`);
    }
  }

  if (!Number.isFinite(proposal.stake) || proposal.stake <= 0) {
    reasons.push("Stake must be a positive finite number.");
  } else {
    if (proposal.stake > policy.maxStake) {
      reasons.push("Stake exceeds the configured maximum.");
    }
    if (state.consecutiveLosses > 0 && proposal.stake > policy.maxStake * 0.5) {
      reasons.push("Drawdown throttle: stake must be reduced to <= 50% of maxStake after a loss.");
    }
    if (proposal.stake > policy.maxSessionLoss + state.sessionPnl) {
      reasons.push("Potential next-trade loss would breach the session loss limit.");
    }
    if (state.dailyPnl - proposal.stake < -policy.maxDailyLoss) {
      reasons.push("Potential next-trade loss would breach the daily loss limit.");
    }
  }

  if (state.sessionPnl <= -policy.maxSessionLoss) {
    reasons.push("Session loss limit reached.");
  }
  if (state.dailyPnl <= -policy.maxDailyLoss) {
    reasons.push("Daily loss limit reached.");
  }
  if (state.consecutiveLosses >= policy.maxConsecutiveLosses) {
    reasons.push("Consecutive-loss circuit breaker is active.");
  }
  if (state.tradesThisSession >= policy.maxTradesPerSession) {
    reasons.push("Maximum trades per session reached.");
  }

  if (
    !Number.isFinite(proposal.confidence) ||
    proposal.confidence < policy.minConfidence ||
    proposal.confidence > 100
  ) {
    reasons.push("Signal score is outside the permitted range or below the configured threshold.");
  }
  if (proposal.side !== "CALL" && proposal.side !== "PUT") {
    reasons.push("Invalid trade direction.");
  }
  if (proposal.durationUnit !== "t" && proposal.durationUnit !== "s" && proposal.durationUnit !== "m") {
    reasons.push("Invalid duration unit.");
  } else {
    const maxDur = MAX_DURATION_BY_UNIT[proposal.durationUnit];
    if (!Number.isFinite(proposal.duration) || proposal.duration <= 0 || proposal.duration > maxDur) {
      reasons.push(`Invalid contract duration for unit "${proposal.durationUnit}".`);
    }
  }
  if (!proposal.symbol || !/^[A-Za-z0-9_]+$/.test(proposal.symbol)) {
    reasons.push("Invalid market symbol.");
  }
  if (proposal.createdAt > now + 1000 || now - proposal.createdAt > MAX_PROPOSAL_AGE_MS) {
    reasons.push("Trade proposal is stale or has an invalid timestamp.");
  }

  return {
    approved: reasons.length === 0,
    reasons,
    checkedAt: now,
  };
}

/** Alias exported so callers importing `evaluateRisk` compile cleanly. */
export const evaluateRisk = approveTrade;
