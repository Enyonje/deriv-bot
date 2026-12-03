import { runDecisionCycle, type DecisionConfig } from "./decision-agent";
import type { RiskExecutionContext } from "./risk-agent";
import type { MarketObservation, RiskPolicy, RiskState, AgentDecision } from "./types";

interface SymbolTracker {
  lastTradeAt?: number;
  lastLossAt?: number;
  hasOpenContract: boolean;
}

/**
 * Synchronous orchestrator for one market observation. Scheduling, persistence and
 * Deriv order transport remain in the application layer. This module never buys/sells.
 */
export class TradingOrchestrator {
  private readonly trackers = new Map<string, SymbolTracker>();

  constructor(
    private readonly config: DecisionConfig,
    private readonly policy: RiskPolicy
  ) { }

  evaluate(
    observation: MarketObservation,
    state: RiskState,
    now = Date.now(),
    externalContext?: RiskExecutionContext
  ): AgentDecision {
    const tracked = this.trackers.get(observation.symbol);

    const context: RiskExecutionContext = {
      lastTradeAt: externalContext?.lastTradeAt ?? tracked?.lastTradeAt,
      lastLossAt: externalContext?.lastLossAt ?? tracked?.lastLossAt,
      hasOpenContract: externalContext?.hasOpenContract ?? tracked?.hasOpenContract ?? false,
      analysis: externalContext?.analysis,
    };

    return runDecisionCycle(observation, this.config, this.policy, state, now, context);
  }

  /** Call from your Deriv transport layer immediately after a contract purchase is confirmed. */
  recordTradeOpened(symbol: string, timestamp = Date.now()): void {
    const current = this.trackers.get(symbol) ?? { hasOpenContract: false };
    this.trackers.set(symbol, {
      ...current,
      lastTradeAt: timestamp,
      hasOpenContract: true,
    });
  }

  /** Call from your Deriv transport layer when a contract expires/settles. */
  recordTradeSettled(symbol: string, pnl: number, timestamp = Date.now()): void {
    const current = this.trackers.get(symbol) ?? { hasOpenContract: false };
    this.trackers.set(symbol, {
      ...current,
      hasOpenContract: false,
      lastLossAt: pnl < 0 ? timestamp : current.lastLossAt,
    });
  }

  /** Clears per-symbol cooldowns and open-contract locks at the start of a new session. */
  resetSession(): void {
    this.trackers.clear();
  }
}
