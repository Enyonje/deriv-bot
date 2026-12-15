import { RiskManager, type RiskStats } from "./risk";
import type { BotSettings } from "./settings";
import { EmaRsiStrategy, type IndicatorView, type Side } from "./strategy";
import { analyseUnified, type Profile, type StrategyLedger, type UnifiedVerdict } from "../agents/unified-analyst";
import { CandleBuilder, parseCandles, wilsonBoundsPct } from "../agents/technicals";
import { breakevenWinRatePct } from "./scanner";
import type { CoreView } from "./coreEngine";

export type Phase =
    | "stopped"
    | "warming_up"
    | "idle"
    | "collecting"
    | "quoting"
    | "proposing"
    | "buying"
    | "open"
    | "cooldown"
    | "halted";

export interface TradeRecord {
    id: number;
    symbol: string;
    payout: number | null;
    contractId: number | null;
    openedAt: number;
    side: Side;
    stake: number;
    buyPrice: number | null;
    profit: number | null;
    result: "pending" | "open" | "won" | "lost" | "breakeven" | "unknown";
    reason: string;
    strategyId?: string;
    executionLatencyMs?: number;
}

export interface BotSnapshot {
    phase: Phase;
    haltReason: string | null;
    trades: TradeRecord[];
    stats: RiskStats;
    indicators: IndicatorView;
    markets?: MarketRow[];
    decision?: string | null;
    strategies?: StrategyRow[];
    evidenceNote?: string;
    volatilityIndex?: number;
    /** The unified analyst's latest verdict for the traded market (single-market mode). */
    verdict?: UnifiedVerdict;
    /** Evidence-first engine view (checklist, per-strategy proof status). Only set by CoreEngine. */
    core?: CoreView;
}

export interface StrategyRow {
    symbol: string;
    strategyId: string;
    label: string;
    n: number;
    wins: number;
    winRatePct: number | null;
    lowerPct: number | null;
    status: "collecting" | "qualified" | "below_breakeven";
}

export interface MarketRow {
    symbol: string;
    lastPrice: number | null;
    signal: "CALL" | "PUT" | null;
    trades: number;
    wins: number;
    excluded: string | null;
}

export interface BotEngine {
    readonly isActive: boolean;
    start(): void;
    stop(): void;
    handleMessage(msg: Record<string, any>): void;
    onConnectionLost(): void;
    onConnectionRestored(): void;
}

export interface EngineDeps {
    settings: BotSettings;
    symbol: string;
    currency: string;
    send: (request: Record<string, unknown>) => boolean;
    onChange: (snapshot: BotSnapshot) => void;
    log: (message: string) => void;
    onTelemetry?: (event: string, meta: Record<string, any>) => void;
    now?: () => number;
    /** Shared record of strategy results; the analyst reads it and the engine writes to it. */
    ledger?: StrategyLedger;
    onLedgerChange?: () => void;
    profile?: Profile;
    breakevenPct?: number;
}

/** Minimum settled trades before the engine will judge whether the strategy has any edge. */
const EDGE_GUARD_MIN_TRADES = 30;
const CANDLE_HISTORY_REQ = 6_100_000;

interface Pending {
    kind: "proposal" | "buy";
    at: number;
    tradeId?: number;
}

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_CONSECUTIVE_API_ERRORS = 3;
const MAX_TRADES_KEPT = 100;

const EMPTY_STATS: RiskStats = {
    pnl: 0,
    trades: 0,
    wins: 0,
    losses: 0,
    breakevenTrades: 0,
    consecutiveLosses: 0,
    winRate: null,
    currentStake: 0,
    maxDrawdown: 0,
};

export const EMPTY_SNAPSHOT: BotSnapshot = {
    phase: "stopped",
    haltReason: null,
    trades: [],
    stats: EMPTY_STATS,
    indicators: { fast: null, slow: null, rsi: null },
};

/**
 * Trading engine with market-analysis agents, risk controls,
 * execution monitoring, and slippage protection.
 */
export class TradingEngine implements BotEngine {
    private phase: Phase = "warming_up";
    private enabled = true;
    private haltReason: string | null = null;
    private readonly strategy: EmaRsiStrategy;
    private readonly risk: RiskManager;
    private trades: TradeRecord[] = [];
    private nextTradeId = 1;
    private nextReqId = 1000;
    private pending = new Map<number, Pending>();
    private openContractId: number | null = null;
    private openTradeId: number | null = null;
    private subscriptionId: string | null = null;
    private cooldownUntil = 0;
    private apiErrors = 0;
    private lastSignal: { side: Side; reason: string; timestamp: number; strategyId?: string } | null = null;
    private readonly candles = new CandleBuilder(60);
    private lastVerdict: UnifiedVerdict | undefined;

    /** Rolling live-price history consumed by the market-analysis agents. */
    private marketHistory: number[] = [];

    /** Prevents repeated entries while one persistent agent signal remains active. */
    private agentSignalArmed = true;

    constructor(private readonly deps: EngineDeps) {
        this.strategy = new EmaRsiStrategy(deps.settings);
        this.risk = new RiskManager(deps.settings);
    }

    private now(): number {
        return (this.deps.now ?? Date.now)();
    }

    get isActive(): boolean {
        return this.phase !== "stopped" && this.phase !== "halted";
    }

    get snapshot(): BotSnapshot {
        return {
            phase: this.phase,
            haltReason: this.haltReason,
            trades: this.trades.slice(-MAX_TRADES_KEPT),
            stats: this.risk.stats(),
            indicators: this.strategy.view(),
            verdict: this.lastVerdict,
        };
    }

    private emit() {
        this.deps.onChange(this.snapshot);
    }

    private notifyTelemetry(event: string, meta: Record<string, any>) {
        if (this.deps.onTelemetry) {
            this.deps.onTelemetry(event, meta);
        }
    }

    start() {
        this.deps.log(
            `🚀 Trading Engine Active on ${this.deps.symbol}: Stake ${this.deps.settings.stake} ${this.deps.currency}, ` +
            `${this.deps.settings.durationTicks} ticks. Agent-driven CALL/PUT execution enabled.`,
        );

        this.notifyTelemetry("bot_started", {
            symbol: this.deps.symbol,
            stake: this.deps.settings.stake,
        });

        // Seed 1-minute candles so the analyst has higher-timeframe context immediately.
        this.deps.send({
            ticks_history: this.deps.symbol,
            adjust_start_time: 1,
            count: 120,
            end: "latest",
            style: "candles",
            granularity: 60,
            req_id: CANDLE_HISTORY_REQ,
        });

        this.emit();
    }

    stop() {
        this.enabled = false;

        if (
            this.phase !== "halted" &&
            this.pending.size === 0 &&
            this.openContractId === null
        ) {
            this.phase = "stopped";
        }

        this.deps.log(
            "🛑 Stop requested. Gracefully settling open positions; no new entries will be queued.",
        );

        this.notifyTelemetry("bot_stop_requested", {});
        this.emit();
    }

    private halt(reason: string) {
        this.phase = "halted";
        this.haltReason = reason;
        this.enabled = false;

        this.deps.log(`🚨 CRITICAL HALT: ${reason}`);
        this.notifyTelemetry("bot_halted", { reason });
        this.emit();
    }

    private finishCycle() {
        if (this.phase === "halted") return;

        if (!this.enabled) {
            this.phase = "stopped";
            return;
        }

        if (this.cooldownUntil > this.now()) {
            this.phase = "cooldown";
        } else {
            // Agent trading depends on its own market history, not the
            // legacy EMA/RSI strategy's readiness state.
            this.phase = this.marketHistory.length >= 30 ? "idle" : "warming_up";
        }
    }

    private recordApiError(message: string) {
        this.apiErrors++;

        this.deps.log(
            `⚠️ API Warning: ${message} (Streak: ${this.apiErrors}/${MAX_CONSECUTIVE_API_ERRORS})`,
        );

        if (this.apiErrors >= MAX_CONSECUTIVE_API_ERRORS) {
            this.halt(
                `Safety Circuit Tripped: Repeated API communication failures. Last error: ${message}`,
            );
        } else {
            this.finishCycle();
        }
    }

    handleMessage(msg: Record<string, any>) {
        if (msg.msg_type === "tick") {
            if (
                typeof msg.req_id === "number" &&
                msg.req_id >= 4_000_000
            ) {
                return;
            }

            const quote = Number(msg.tick?.quote);
            const epoch = Number(msg.tick?.epoch);

            if (Number.isFinite(quote)) {
                this.onTick(quote, Number.isFinite(epoch) ? epoch : this.now() / 1000);
            }

            return;
        }

        if (msg.req_id === CANDLE_HISTORY_REQ) {
            if (msg.error) {
                this.deps.log(`Candle history unavailable (${msg.error.message ?? "error"}); building candles from live ticks instead.`);
            } else if (msg.msg_type === "candles") {
                const history = parseCandles(msg.candles);
                const live = this.candles.candles.filter((c) => !history.some((h) => h.time === c.time));
                this.candles.seed([...history, ...live.filter((c) => !history.length || c.time > history[history.length - 1].time)]);
                this.deps.log(`Loaded ${history.length} one-minute candles for higher-timeframe analysis.`);
            }
            return;
        }

        const reqId: number | undefined =
            msg.req_id ?? msg.echo_req?.req_id;

        const pending =
            reqId !== undefined ? this.pending.get(reqId) : undefined;

        if (msg.error) {
            if (pending && reqId !== undefined) {
                this.pending.delete(reqId);

                if (pending.kind === "buy") {
                    this.trades = this.trades.filter(
                        (trade) => trade.id !== pending.tradeId,
                    );
                }

                this.recordApiError(
                    `${pending.kind} protocol rejected: ${msg.error.message ?? "unknown error"}`,
                );

                this.emit();
            }

            return;
        }

        switch (msg.msg_type) {
            case "proposal":
                if (pending?.kind === "proposal" && reqId !== undefined) {
                    this.onProposal(reqId, msg.proposal);
                }
                break;

            case "buy":
                if (pending?.kind === "buy" && reqId !== undefined) {
                    this.onBuy(reqId, pending, msg.buy);
                }
                break;

            case "proposal_open_contract":
                this.onContractUpdate(msg);
                break;

            default:
                break;
        }
    }

    onConnectionLost() {
        if (this.phase === "proposing") {
            this.pending.clear();

            this.deps.log(
                "Network dropped during quote proposal. Abandoned cycle.",
            );

            this.finishCycle();
        } else if (this.phase === "buying") {
            for (const pending of this.pending.values()) {
                const trade = this.trades.find(
                    (item) => item.id === pending.tradeId,
                );

                if (trade) {
                    trade.result = "unknown";
                }
            }

            this.pending.clear();

            this.halt(
                "FATAL: Network severed during order settlement. Verify open contracts directly on Deriv terminal.",
            );
        }

        this.emit();
    }

    onConnectionRestored() {
        if (this.openContractId !== null) {
            this.deps.log(
                "Network re-established. Re-subscribing telemetry feed for active contract.",
            );

            this.subscribeToContract(this.openContractId);
        }
    }

    private onTick(price: number, epoch: number) {
        // Keep the legacy indicator stream current.
        this.strategy.update(price);

        // Feed live prices into the market-analysis pipeline.
        this.marketHistory.push(price);

        if (this.marketHistory.length > 200) {
            this.marketHistory.shift();
        }

        const timestamp = this.now();

        this.checkTimeouts(timestamp);

        this.candles.push(epoch, price);

        const verdict = analyseUnified({
            symbol: this.deps.symbol,
            ticks: this.marketHistory,
            candles: this.candles.candles.slice(),
            ledger: this.deps.ledger,
            profile: this.deps.profile ?? "strict",
            breakevenPct: this.deps.breakevenPct,
            now: timestamp,
        });
        this.lastVerdict = verdict;
        const analysis = verdict.analysis;

        if (
            this.phase === "warming_up" &&
            analysis.observations >= 30
        ) {
            this.phase = "idle";

            this.deps.log(
                `Analyst ready on ${this.deps.symbol}: ${analysis.regime} regime, ${analysis.observations} ticks, ${verdict.context.candleCount} candles.`,
            );
        }

        if (
            this.phase === "cooldown" &&
            timestamp >= this.cooldownUntil
        ) {
            this.phase = "idle";
        }

        // Avoid repeatedly entering on the same persistent signal.
        if (verdict.verdict === "WAIT") {
            this.agentSignalArmed = true;
        }

        if (
            verdict.verdict !== "WAIT" &&
            this.phase === "idle" &&
            this.enabled &&
            this.agentSignalArmed
        ) {
            this.agentSignalArmed = false;

            const reason =
                `${verdict.strategyId} · score ${verdict.score} · ${analysis.regime} market: ` +
                verdict.reasons.join(" | ");

            this.deps.log(
                `🧠 Analyst + strategy agree on ${verdict.verdict}: ${reason}`,
            );

            this.requestProposal(verdict.verdict, reason, verdict.strategyId ?? undefined);
        }

        this.emit();
    }

    private checkTimeouts(timestamp: number) {
        for (const [reqId, pending] of [...this.pending]) {
            if (timestamp - pending.at <= REQUEST_TIMEOUT_MS) {
                continue;
            }

            this.pending.delete(reqId);

            if (pending.kind === "proposal") {
                this.recordApiError(
                    "Proposal request timed out waiting for gateway response.",
                );
            } else {
                const trade = this.trades.find(
                    (item) => item.id === pending.tradeId,
                );

                if (trade) {
                    trade.result = "unknown";
                }

                this.halt(
                    "Order execution timed out. Check account ledger before reactivating.",
                );
            }
        }
    }

    private requestProposal(side: Side, reason: string, strategyId?: string) {
        const riskCheck = this.risk.check();

        if (!riskCheck.ok) {
            this.halt(
                `Risk Management Lockout: ${riskCheck.reason}`,
            );
            return;
        }

        const settings = this.deps.settings;
        const reqId = this.nextReqId++;

        const sent = this.deps.send({
            proposal: 1,
            amount: settings.stake,
            basis: "stake",
            contract_type: side,
            currency: this.deps.currency,
            duration: settings.durationTicks,
            duration_unit: "t",
            underlying_symbol: this.deps.symbol,
            req_id: reqId,
        });

        if (!sent) {
            this.deps.log(
                "Execution aborted: WebSocket pipe is offline.",
            );
            return;
        }

        this.pending.set(reqId, {
            kind: "proposal",
            at: this.now(),
        });

        this.phase = "proposing";

        this.lastSignal = {
            side,
            reason,
            timestamp: this.now(),
            strategyId,
        };

        this.deps.log(
            `⚡ Signal Confirmed [${side}]: ${reason}. Fetching pricing quote…`,
        );
    }

    private onProposal(
        reqId: number,
        proposal: Record<string, any> | undefined,
    ) {
        this.pending.delete(reqId);

        const settings = this.deps.settings;

        if (!this.enabled) {
            this.finishCycle();
            this.emit();
            return;
        }

        const id = proposal?.id;
        const ask = Number(proposal?.ask_price);

        if (typeof id !== "string" || !Number.isFinite(ask)) {
            this.recordApiError(
                "Received malformed pricing payload from broker socket.",
            );

            this.emit();
            return;
        }

        // Strict slippage tolerance check.
        const maxPrice =
            settings.stake * (1 + settings.maxSlippagePct / 100);

        if (
            !Number.isFinite(ask) ||
            ask <= 0 ||
            ask > maxPrice
        ) {
            this.deps.log(
                `Quote rejected: ask ${ask} exceeds maximum permitted price ${maxPrice.toFixed(2)}.`,
            );

            this.finishCycle();
            this.emit();
            return;
        }

        const signal = this.lastSignal ?? {
            side: "CALL" as Side,
            reason: "",
            timestamp: this.now(),
        };

        const quotedPayout = Number(proposal?.payout);
        const currentTime = this.now();

        const trade: TradeRecord = {
            id: this.nextTradeId++,
            symbol: this.deps.symbol,
            payout: Number.isFinite(quotedPayout)
                ? quotedPayout
                : null,
            contractId: null,
            openedAt: currentTime,
            side: signal.side,
            stake: settings.stake,
            buyPrice: null,
            profit: null,
            result: "pending",
            reason: signal.reason,
            strategyId: signal.strategyId,
            executionLatencyMs: currentTime - signal.timestamp,
        };

        const buyReq = this.nextReqId++;

        const sent = this.deps.send({
            buy: id,
            price: settings.stake,
            req_id: buyReq,
        });

        if (!sent) {
            this.deps.log(
                "Order dispatch failed: WebSocket pipe closed unexpectedly.",
            );

            this.finishCycle();
            this.emit();
            return;
        }

        this.trades.push(trade);

        this.pending.set(buyReq, {
            kind: "buy",
            at: this.now(),
            tradeId: trade.id,
        });

        this.phase = "buying";
        this.emit();
    }

    private onBuy(
        reqId: number,
        pending: Pending,
        buy: Record<string, any> | undefined,
    ) {
        this.pending.delete(reqId);

        const trade = this.trades.find(
            (item) => item.id === pending.tradeId,
        );

        const contractId = Number(buy?.contract_id);
        const buyPrice = Number(buy?.buy_price);

        if (
            !trade ||
            !Number.isSafeInteger(contractId) ||
            contractId <= 0 ||
            !Number.isFinite(buyPrice) ||
            buyPrice <= 0
        ) {
            if (trade) {
                trade.result = "unknown";
            }

            this.halt(
                "Invalid buy confirmation. Verify the account ledger before resuming.",
            );

            return;
        }

        trade.contractId = contractId;
        trade.buyPrice = buyPrice;
        trade.result = "open";

        this.openContractId = contractId;
        this.openTradeId = trade.id;

        this.apiErrors = 0;
        this.phase = "open";

        this.deps.log(
            `Position executed: ${trade.side} contract #${contractId} @ ${buyPrice}.`,
        );

        this.notifyTelemetry("trade_opened", {
            contractId,
            side: trade.side,
            stake: trade.stake,
            buyPrice,
        });

        this.subscribeToContract(contractId);
        this.emit();
    }

    private subscribeToContract(contractId: number) {
        this.deps.send({
            proposal_open_contract: 1,
            contract_id: contractId,
            subscribe: 1,
            req_id: this.nextReqId++,
        });
    }

    private onContractUpdate(msg: Record<string, any>) {
        const contract = msg.proposal_open_contract;

        if (
            !contract ||
            this.openContractId === null ||
            Number(contract.contract_id) !== this.openContractId
        ) {
            return;
        }

        if (typeof msg.subscription?.id === "string") {
            this.subscriptionId = msg.subscription.id;
        }

        if (
            !(contract.is_sold === 1 || contract.is_sold === true)
        ) {
            return;
        }

        const profit = Number(contract.profit);

        const trade = this.trades.find(
            (item) => item.id === this.openTradeId,
        );

        if (this.subscriptionId) {
            this.deps.send({
                forget: this.subscriptionId,
            });
        }

        this.subscriptionId = null;
        this.openContractId = null;
        this.openTradeId = null;

        if (!Number.isFinite(profit) || !trade) {
            this.halt(
                "Settlement payload unreadable. Check portfolio balance directly.",
            );
            return;
        }

        trade.profit = profit;

        trade.result =
            profit > 0
                ? "won"
                : profit < 0
                    ? "lost"
                    : "breakeven";

        this.risk.recordResult(profit);

        if (profit !== 0 && this.deps.ledger) {
            this.deps.ledger.record(trade.strategyId ?? "unknown", profit > 0);
            this.deps.onLedgerChange?.();
        }

        const outcomeText =
            profit > 0
                ? "✅ WON"
                : profit < 0
                    ? "❌ LOST"
                    : "➖ BREAKEVEN";

        this.deps.log(
            `${outcomeText} #${trade.contractId} | Net PnL: ${profit >= 0 ? "+" : ""}${profit.toFixed(2)} ${this.deps.currency}`,
        );

        this.notifyTelemetry("trade_settled", {
            contractId: trade.contractId,
            profit,
            result: trade.result,
        });

        this.cooldownUntil =
            this.now() + this.deps.settings.cooldownSeconds * 1000;

        const riskCheck = this.risk.check();

        if (!riskCheck.ok) {
            this.halt(
                `Circuit Breaker Triggered: ${riskCheck.reason}`,
            );
            return;
        }

        // Edge guard: stop when the session is statistically confirmed to be losing after costs.
        const st = this.risk.stats();
        const decided = st.wins + st.losses;
        if (decided >= EDGE_GUARD_MIN_TRADES) {
            const b = wilsonBoundsPct(st.wins, decided);
            const be = this.deps.breakevenPct ?? breakevenWinRatePct(this.trades) ?? 55;
            if (b && b.upper < be) {
                this.halt(
                    `No edge: ${st.wins}/${decided} won; even the optimistic estimate (${b.upper.toFixed(0)}%) is below break-even (${be.toFixed(0)}%).`,
                );
                return;
            }
        }

        this.finishCycle();
        this.emit();
    }
}