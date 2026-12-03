import { analyseMarket } from "./market-intelligence";
import { evaluateStrategies } from "./strategy-agent";
import { evaluateRisk } from "./risk-agent";
import type {
    AgentDecision,
    MarketObservation,
    RiskPolicy,
    RiskState,
    TradeProposal,
} from "./types";

export const RECOMMENDED_POLICY: RiskPolicy = {
    maxStake: 10,
    maxSessionLoss: 30,
    maxDailyLoss: 60,
    maxConsecutiveLosses: 2, // Stop after 2 losses in a row to avoid bad regimes
    maxTradesPerSession: 15, // Quality over quantity
    minConfidence: 74,       // Filters out borderline setups
    allowRealAccount: false, // Flip to true only after demo validation
};

export function runAgentCycle(
    observation: MarketObservation,
    policy: RiskPolicy,
    state: RiskState,
    baseStake: number,
    lastTradeTimestamp?: number
): AgentDecision {
    const analysis = analyseMarket(observation);

    // Block execution if market data has warnings or regime is untradable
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
            summary: `Market not tradable on ${observation.symbol}: ${analysis.warnings.join(" | ") || `regime is ${analysis.regime}`
                }.`,
        };
    }

    const signals = evaluateStrategies(analysis);

    if (signals.length === 0) {
        return {
            status: "no_trade",
            proposal: null,
            risk: null,
            analysis,
            signals: [],
            summary: `No high-probability setup on ${observation.symbol} (regime: ${analysis.regime}, efficiency: ${analysis.trendStrength.toFixed(2)}).`,
        };
    }

    // Pick highest-confidence signal
    const topSignal = signals[0];

    // Anti-Martingale stake scaling: halve stake after a loss and respect the 50% drawdown throttle
    const cappedBase = Math.min(baseStake, policy.maxStake);
    const adjustedStake =
        state.consecutiveLosses > 0
            ? Math.max(0.35, Number((Math.min(cappedBase, policy.maxStake * 0.5) * 0.5).toFixed(2)))
            : cappedBase;

    // Match contract expiry to strategy dynamics
    const isPullback = topSignal.strategyId === "ema_pullback";
    const now = Date.now();

    const proposal: TradeProposal = {
        symbol: observation.symbol,
        side: topSignal.side,
        stake: adjustedStake,
        duration: isPullback ? 5 : 2,
        durationUnit: isPullback ? "t" : "m", // Pullbacks bounce fast (5 ticks); trends need room (2 mins)
        strategyId: topSignal.strategyId,
        confidence: topSignal.confidence,
        rationale: [
            topSignal.reason,
            `Regime: ${analysis.regime} | Trend Strength: ${(analysis.trendStrength * 100).toFixed(0)}%`,
            `RSI: ${analysis.rsi?.toFixed(1) ?? "N/A"} | Volatility: ${(analysis.volatility * 100).toFixed(3)}%`,
        ],
        createdAt: now,
    };

    const risk = evaluateRisk(proposal, policy, state, now, {
        lastTradeAt: lastTradeTimestamp,
        analysis,
    });

    if (!risk.approved) {
        return {
            status: "rejected",
            proposal,
            risk,
            analysis,
            signals,
            summary: `Signal rejected by risk policy: ${risk.reasons.join(" | ")}`,
        };
    }

    return {
        status: "approved",
        proposal,
        risk,
        analysis,
        signals,
        summary: `APPROVED ${proposal.side} on ${proposal.symbol} (${proposal.duration}${proposal.durationUnit}) | Confidence: ${proposal.confidence}%`,
    };
}
