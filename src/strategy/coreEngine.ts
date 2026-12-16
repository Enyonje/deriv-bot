/* eslint-disable @typescript-eslint/no-explicit-any -- Deriv wire messages are untyped JSON (same convention as engine.ts). */
import {
    backtestAll,
    decide,
    edgeKey,
    ema,
    EdgeBook,
    payoutRatioFromQuote,
    rsi,
    RiskGuard,
    STRATEGIES,
    type Check,
    type Decision,
    type EdgeStatus,
    type Mode,
    type Preset,
    type RiskSnapshot,
} from "../core";
import type { BotEngine, BotSnapshot, Phase, StrategyRow, TradeRecord } from "./engine";
import type { RiskStats } from "./risk";

/**
 * Engine that runs the whole app through `core.decide()`.
 *
 *  paper: every setup from a non-retired strategy is traded with virtual money to build evidence.
 *  live : only strategies whose evidence is "proven" may trade; the quote is re-validated before every buy.
 *
 * Fill semantics match the backtester exactly: the signal is known at tick i, the order fills at tick i+1
 * (entry spot) and settles `horizonTicks` ticks later. A tie loses.
 */

export interface CoreEdgeRow {
    strategyId: string;
    label: string;
    description: string;
    status: EdgeStatus;
    backtest: "passed" | "failed" | "pending";
    n: number;
    winRatePct: number | null;
    lowerPct: number | null;
    breakevenPct: number;
    detail: string;
}

export interface CoreView {
    mode: Mode;
    presetLabel: string;
    symbol: string;
    horizonTicks: number;
    payoutRatioPct: number | null;
    regime: string;
    regimeDetail: string;
    headline: string;
    checks: Check[];
    edges: CoreEdgeRow[];
    balance: number | null;
    historyTicks: number;
    ready: boolean;
    status: string;
    /** Why the bot stopped on its own (e.g. the market changed), for the UI to show. */
    notice: string | null;
}

export interface CorePersisted {
    edge: Record<string, unknown>;
    risk: RiskSnapshot;
}

export interface CoreEngineDeps {
    symbol: string;
    currency: string;
    mode: Mode;
    preset: Preset;
    send: (request: Record<string, unknown>) => boolean;
    onChange: (snapshot: BotSnapshot) => void;
    log: (message: string) => void;
    /** Live account balance (null if not known yet). Ignored in paper mode. */
    getBalance: () => number | null;
    edgeBook: EdgeBook;
    riskRestore?: RiskSnapshot;
    onPersist?: (state: CorePersisted) => void;
    paperStartBalance?: number;
    maxSlippagePct?: number;
    now?: () => number;
}

const HIST_REQ_BASE = 7_000_000;
const REQ_BASE = 7_100_000;
// Deriv may cap a page well below what we ask for (2,000 in practice), so paging is driven by progress, not page size.
const HIST_TARGET = 40_000;
const HIST_PAGE = 5_000;
const HIST_MAX_PAGES = 30;
const HIST_TIMEOUT_MS = 15_000;
const PROBE_INTERVAL_MS = 15_000;
const QUOTE_MAX_AGE_MS = 45_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_API_ERRORS = 3;
const MAX_TRADES_KEPT = 100;
const MAX_PRICES = 1_000;
const MIN_BACKTEST_TICKS = 1_000;

interface Pending {
    kind: "probe" | "proposal" | "buy";
    at: number;
    tradeId?: number;
    side?: "CALL" | "PUT";
    stake?: number;
    strategyId?: string;
    reason?: string;
}

interface TradeMeta {
    key: string;
    ratio: number;
}

interface PaperPosition {
    tradeId: number;
    side: "CALL" | "PUT";
    stake: number;
    ratio: number;
    key: string;
    entry: number | null;
    ticksSinceEntry: number;
}

const NO_STATS: RiskStats = { pnl: 0, trades: 0, wins: 0, losses: 0, breakevenTrades: 0, consecutiveLosses: 0, winRate: null, currentStake: 0, maxDrawdown: 0 };

export class CoreEngine implements BotEngine {
    private phase: Phase = "warming_up";
    private enabled = true;
    private haltReason: string | null = null;

    private readonly risk: RiskGuard;
    private readonly horizon: number;
    private readonly paperStart: number;

    private prices: number[] = [];
    private hist = { prices: [] as number[], times: [] as number[] };
    private histPages = 0;
    private histDone = false;
    private histAt = 0;
    private lastRiskNote = "";
    private stopNotice: string | null = null;
    private liveBuffer: { price: number; epoch: number }[] = [];
    private backtestDone = false;
    private backtestTicks = 0;

    private payoutRatio: number | null = null;
    private quoteAt = 0;
    private lastProbeAt = 0;

    private trades: TradeRecord[] = [];
    private meta = new Map<number, TradeMeta>();
    private nextTradeId = 1;
    private nextReqId = REQ_BASE;
    private pending = new Map<number, Pending>();
    private openContractId: number | null = null;
    private openTradeId: number | null = null;
    private subscriptionId: string | null = null;
    private paperPos: PaperPosition | null = null;
    private paperPnl = 0;
    private apiErrors = 0;
    private lastDecision: Decision | null = null;
    private lastStake = 0;
    private statusText = "Loading market history…";

    constructor(private readonly deps: CoreEngineDeps) {
        this.horizon = deps.preset.horizonTicks;
        this.paperStart = deps.paperStartBalance ?? 1000;
        const start = deps.mode === "paper" ? this.paperStart : Math.max(deps.getBalance() ?? 0, 0.01);
        // Practice uses virtual money: loss pauses and daily caps would only starve the evidence we are collecting.
        const limits = deps.mode === "paper"
            ? { ...deps.preset.limits, maxConsecutiveLosses: 1_000_000, pauseMinutesAfterStreak: 0, maxDailyLossPct: 100, maxDrawdownPct: 100, maxTradesPerDay: 100_000, cooldownSeconds: 2 }
            : deps.preset.limits;
        this.risk = new RiskGuard(limits, start, this.now(), deps.mode === "live" ? deps.riskRestore : undefined);
    }

    private now(): number {
        return (this.deps.now ?? Date.now)();
    }

    get isActive(): boolean {
        return this.phase !== "stopped" && this.phase !== "halted";
    }

    // ───────────────────────── lifecycle ─────────────────────────

    start(): void {
        const d = this.deps;
        d.log(`🧭 Smart bot started on ${d.symbol} in ${d.mode.toUpperCase()} mode (${d.preset.label}). Loading history to test strategies…`);
        this.requestHistory();
        this.emit();
    }

    stop(): void {
        this.enabled = false;
        if (this.phase !== "halted" && this.pending.size === 0 && this.openContractId === null && this.paperPos === null) this.phase = "stopped";
        this.deps.log("🛑 Stop requested. Open positions will settle; no new entries.");
        this.emit();
    }

    /**
     * Stop immediately because the market the bot was bound to is no longer being streamed.
     * A virtual position is voided (it never counts as evidence). A real order in flight cannot be voided,
     * so that falls back to a graceful stop and settles normally.
     */
    abort(reason: string): void {
        const realInFlight = this.openContractId !== null || [...this.pending.values()].some((p) => p.kind === "proposal" || p.kind === "buy");
        if (realInFlight) { this.stop(); return; }
        this.enabled = false;
        this.stopNotice = reason;
        this.pending.clear();
        if (this.paperPos) {
            const id = this.paperPos.tradeId;
            this.trades = this.trades.filter((t) => t.id !== id);
            this.paperPos = null;
        }
        if (this.phase !== "halted") this.phase = "stopped";
        this.deps.log(`🛑 ${reason}`);
        this.persist();
        this.emit();
    }

    private halt(reason: string): void {
        this.phase = "halted";
        this.haltReason = reason;
        this.enabled = false;
        this.deps.log(`🚨 HALT: ${reason}`);
        this.persist();
        this.emit();
    }

    private finishCycle(): void {
        if (this.phase === "halted") return;
        if (!this.enabled) { this.phase = "stopped"; return; }
        this.phase = this.backtestDone ? "idle" : "warming_up";
    }

    private recordApiError(message: string): void {
        this.apiErrors++;
        this.deps.log(`⚠️ ${message} (${this.apiErrors}/${MAX_API_ERRORS})`);
        if (this.apiErrors >= MAX_API_ERRORS) this.halt(`Repeated API failures. Last: ${message}`);
        else this.finishCycle();
    }

    private persist(): void {
        this.deps.onPersist?.({ edge: this.deps.edgeBook.toJSON() as unknown as Record<string, unknown>, risk: this.risk.snapshot() });
    }

    // ───────────────────────── history + backtest ─────────────────────────

    private requestHistory(end: number | "latest" = "latest"): void {
        this.histAt = this.now();
        const ok = this.deps.send({
            ticks_history: this.deps.symbol,
            adjust_start_time: 1,
            count: HIST_PAGE,
            end,
            style: "ticks",
            req_id: HIST_REQ_BASE + this.histPages,
        });
        if (!ok) this.finishHistory("Could not reach Deriv for history.");
    }

    private onHistory(msg: Record<string, any>): void {
        if (msg.error) {
            this.finishHistory(`History unavailable (${msg.error.message ?? "error"}).`);
            return;
        }
        const p: unknown[] = msg.history?.prices ?? [];
        const t: unknown[] = msg.history?.times ?? [];
        const prices = p.map(Number);
        const times = t.map(Number);
        if (!prices.length || prices.length !== times.length || prices.some((x) => !Number.isFinite(x)) || times.some((x) => !Number.isFinite(x))) {
            this.finishHistory("History response was empty or malformed.");
            return;
        }
        // Pages go backwards in time; prepend and drop any overlap.
        const firstKnown = this.hist.times.length ? this.hist.times[0] : Infinity;
        const keep = times.findIndex((x) => x >= firstKnown);
        const cut = keep === -1 ? prices.length : keep;
        this.hist = { prices: [...prices.slice(0, cut), ...this.hist.prices], times: [...times.slice(0, cut), ...this.hist.times] };
        this.histPages++;

        const more = this.hist.prices.length < HIST_TARGET && this.histPages < HIST_MAX_PAGES && cut > 0 && prices.length >= 100;
        if (more) {
            this.statusText = `Loaded ${this.hist.prices.length.toLocaleString()} ticks…`;
            this.requestHistory(this.hist.times[0] - 1);
            this.emit();
        } else {
            this.finishHistory(null);
        }
    }

    private finishHistory(problem: string | null): void {
        if (this.histDone) return;
        this.histDone = true;
        if (problem) this.deps.log(`${problem} Continuing with live ticks only.`);
        const lastEpoch = this.hist.times.length ? this.hist.times[this.hist.times.length - 1] : -Infinity;
        this.prices = [...this.hist.prices, ...this.liveBuffer.filter((b) => b.epoch > lastEpoch).map((b) => b.price)].slice(-MAX_PRICES);
        this.liveBuffer = [];
        this.deps.log(`Loaded ${this.hist.prices.length.toLocaleString()} historical ticks.`);
        this.statusText = "Reading the live payout…";
        this.sendProbe();
        this.emit();
    }

    private runBacktest(): void {
        const ratio = this.payoutRatio;
        if (ratio === null) return;
        this.backtestDone = true;
        this.backtestTicks = this.hist.prices.length;
        const book = this.deps.edgeBook;
        const t0 = this.now();

        if (this.hist.prices.length < MIN_BACKTEST_TICKS) {
            for (const s of STRATEGIES) book.recordBacktest(edgeKey(this.deps.symbol, s.id, this.horizon), false, t0);
            this.deps.log(`Only ${this.hist.prices.length} historical ticks: too few to test strategies. They stay unproven.`);
        } else {
            const reports = backtestAll(this.hist.prices, { horizonTicks: this.horizon, payoutRatio: ratio });
            for (const r of reports) {
                book.recordBacktest(edgeKey(this.deps.symbol, r.strategyId, this.horizon), r.passes, t0);
                this.deps.log(`Backtest ${r.strategyId}: ${r.verdict}`);
            }
        }
        this.statusText = this.deps.mode === "paper" ? "Paper trading: collecting evidence." : "Live: trading only proven strategies.";
        this.persist();
        if (this.phase === "warming_up") this.phase = "idle";
    }

    // ───────────────────────── messages ─────────────────────────

    handleMessage(msg: Record<string, any>): void {
        if (msg.msg_type === "tick") {
            if (typeof msg.req_id === "number" && msg.req_id >= 4_000_000) return;
            if (typeof msg.tick?.symbol === "string" && msg.tick.symbol !== this.deps.symbol) return;
            const price = Number(msg.tick?.quote);
            const epoch = Number(msg.tick?.epoch);
            if (Number.isFinite(price)) this.onTick(price, Number.isFinite(epoch) ? epoch : this.now() / 1000);
            return;
        }

        const reqId: number | undefined = msg.req_id ?? msg.echo_req?.req_id;

        if (typeof reqId === "number" && reqId >= HIST_REQ_BASE && reqId < HIST_REQ_BASE + 100) {
            if (msg.msg_type === "history" || msg.error) this.onHistory(msg);
            return;
        }

        const pending = reqId !== undefined ? this.pending.get(reqId) : undefined;

        if (msg.error) {
            if (!pending || reqId === undefined) return;
            this.pending.delete(reqId);
            if (pending.kind === "probe") {
                this.deps.log(`Quote check failed: ${msg.error.message ?? "unknown"}. Will retry.`);
                this.statusText = `Waiting for a payout quote: ${msg.error.message ?? "unavailable"}`;
                if (!this.backtestDone && this.histDone) this.lastProbeAt = this.now();
            } else {
                if (pending.kind === "buy") this.trades = this.trades.filter((t) => t.id !== pending.tradeId);
                this.recordApiError(`${pending.kind} rejected: ${msg.error.message ?? "unknown error"}`);
            }
            this.emit();
            return;
        }

        switch (msg.msg_type) {
            case "proposal":
                if (pending && reqId !== undefined) {
                    if (pending.kind === "probe") this.onProbe(reqId, msg.proposal);
                    else if (pending.kind === "proposal") this.onProposal(reqId, pending, msg.proposal);
                }
                break;
            case "buy":
                if (pending?.kind === "buy" && reqId !== undefined) this.onBuy(reqId, pending, msg.buy);
                break;
            case "proposal_open_contract":
                this.onContractUpdate(msg);
                break;
            default:
                break;
        }
    }

    onConnectionLost(): void {
        if (this.phase === "proposing") {
            this.pending.clear();
            this.deps.log("Connection dropped while quoting. Cycle abandoned.");
            this.finishCycle();
        } else if (this.phase === "buying") {
            for (const p of this.pending.values()) {
                const t = this.trades.find((x) => x.id === p.tradeId);
                if (t) t.result = "unknown";
            }
            this.pending.clear();
            this.halt("Connection lost during order placement. Verify open contracts on Deriv before restarting.");
        } else {
            this.pending.clear();
        }
        this.emit();
    }

    onConnectionRestored(): void {
        if (this.openContractId !== null) {
            this.deps.log("Reconnected. Re-subscribing to the open contract.");
            this.subscribeToContract(this.openContractId);
        }
        if (this.histDone && !this.backtestDone) this.sendProbe();
    }

    // ───────────────────────── ticks + decisions ─────────────────────────

    private onTick(price: number, epoch: number): void {
        const now = this.now();
        this.checkTimeouts(now);

        if (!this.histDone) {
            this.liveBuffer.push({ price, epoch });
            if (this.liveBuffer.length > 2_000) this.liveBuffer.shift();
            return;
        }

        this.prices.push(price);
        if (this.prices.length > MAX_PRICES) this.prices.shift();

        if (this.paperPos) {
            this.advancePaper(price, now);
            this.emit();
            return;
        }

        if (this.phase === "idle" && this.backtestDone && this.payoutRatio !== null) {
            if (now - this.lastProbeAt > PROBE_INTERVAL_MS) this.sendProbe();
            this.think(now);
        } else if (this.phase === "idle" && this.histDone && !this.backtestDone && now - this.lastProbeAt > PROBE_INTERVAL_MS) {
            this.sendProbe();
        }
        this.emit();
    }

    private balanceNow(): number | null {
        return this.deps.mode === "paper" ? this.paperStart + this.paperPnl : this.deps.getBalance();
    }

    private think(now: number): void {
        if (!this.enabled) return;
        const balance = this.balanceNow();
        if (balance === null || !(balance > 0)) {
            this.statusText = "Waiting for your account balance…";
            return;
        }
        if (this.payoutRatio === null || now - this.quoteAt > QUOTE_MAX_AGE_MS) {
            this.statusText = "Refreshing payout quote…";
            return;
        }

        const decision = decide({
            symbol: this.deps.symbol,
            prices: this.prices,
            horizonTicks: this.horizon,
            payoutRatio: this.payoutRatio,
            now,
            mode: this.deps.mode,
            balance,
            edgeBook: this.deps.edgeBook,
            risk: this.risk,
        });
        this.lastDecision = decision;
        this.statusText = decision.headline;
        const riskCheck = decision.checks.find((c) => c.name === "Risk limits");
        if (riskCheck && !riskCheck.pass) {
            if (riskCheck.detail !== this.lastRiskNote) { this.lastRiskNote = riskCheck.detail; this.deps.log(`⏸ ${riskCheck.detail}`); }
        } else {
            this.lastRiskNote = "";
        }

        const snap = this.risk.snapshot();
        if (snap.halted) {
            this.halt(snap.halted);
            return;
        }
        if (decision.action !== "TRADE" || !decision.side || !decision.strategyId || decision.stake === null) return;

        this.lastStake = decision.stake;
        this.deps.log(`🧠 ${decision.headline}`);
        if (this.deps.mode === "paper") this.openPaper(decision, now);
        else this.requestProposal(decision.side, decision.stake, decision.strategyId, decision.headline);
    }

    // ───────────────────────── paper trading ─────────────────────────

    private openPaper(decision: Decision, now: number): void {
        const ratio = this.payoutRatio!;
        const key = edgeKey(this.deps.symbol, decision.strategyId!, this.horizon);
        const stake = decision.stake!;
        const trade: TradeRecord = {
            id: this.nextTradeId++, symbol: this.deps.symbol, payout: Math.round(stake * (1 + ratio) * 100) / 100, contractId: null, openedAt: now,
            side: decision.side!, stake, buyPrice: stake, profit: null, result: "open", reason: `[paper] ${decision.headline}`, strategyId: decision.strategyId!,
        };
        this.trades.push(trade);
        this.paperPos = { tradeId: trade.id, side: decision.side!, stake, ratio, key, entry: null, ticksSinceEntry: 0 };
        this.risk.onOpen(now);
        this.phase = "open";
    }

    private advancePaper(price: number, now: number): void {
        const pos = this.paperPos!;
        if (pos.entry === null) { pos.entry = price; return; } // entry spot = first tick after the decision
        pos.ticksSinceEntry++;
        if (pos.ticksSinceEntry < this.horizon) return;

        const win = pos.side === "CALL" ? price > pos.entry : price < pos.entry;
        const profit = Math.round((win ? pos.stake * pos.ratio : -pos.stake) * 100) / 100;
        const trade = this.trades.find((t) => t.id === pos.tradeId);
        this.paperPos = null;
        if (trade) { trade.profit = profit; trade.result = win ? "won" : "lost"; }
        this.paperPnl += profit;
        this.risk.onClose(profit, now);
        this.deps.edgeBook.recordOutcome(pos.key, "paper", win, pos.ratio);
        this.deps.log(`${win ? "✅ PAPER WIN" : "❌ PAPER LOSS"} ${profit >= 0 ? "+" : ""}${profit.toFixed(2)} (${trade?.strategyId ?? "?"})`);
        this.persist();
        this.finishCycle();
    }

    // ───────────────────────── live trading ─────────────────────────

    private sendProbe(): void {
        const now = this.now();
        const reqId = this.nextReqId++;
        const ok = this.deps.send({
            proposal: 1, amount: 1, basis: "stake", contract_type: "CALL", currency: this.deps.currency,
            duration: this.horizon, duration_unit: "t", underlying_symbol: this.deps.symbol, req_id: reqId,
        });
        this.lastProbeAt = now;
        if (ok) this.pending.set(reqId, { kind: "probe", at: now });
    }

    private onProbe(reqId: number, proposal: Record<string, any> | undefined): void {
        this.pending.delete(reqId);
        const ask = Number(proposal?.ask_price);
        const payout = Number(proposal?.payout);
        try {
            this.payoutRatio = payoutRatioFromQuote(ask, payout);
            this.quoteAt = this.now();
        } catch {
            this.deps.log("Payout quote was invalid; trading stays paused until a valid quote arrives.");
            this.payoutRatio = null;
            return;
        }
        if (!this.backtestDone) this.runBacktest();
        this.emit();
    }

    private requestProposal(side: "CALL" | "PUT", stake: number, strategyId: string, reason: string): void {
        const reqId = this.nextReqId++;
        const sent = this.deps.send({
            proposal: 1, amount: stake, basis: "stake", contract_type: side, currency: this.deps.currency,
            duration: this.horizon, duration_unit: "t", underlying_symbol: this.deps.symbol, req_id: reqId,
        });
        if (!sent) { this.deps.log("Order aborted: connection is offline."); return; }
        this.pending.set(reqId, { kind: "proposal", at: this.now(), side, stake, strategyId, reason });
        this.phase = "proposing";
    }

    private onProposal(reqId: number, pending: Pending, proposal: Record<string, any> | undefined): void {
        this.pending.delete(reqId);
        if (!this.enabled) { this.finishCycle(); this.emit(); return; }

        const id = proposal?.id;
        const ask = Number(proposal?.ask_price);
        const payout = Number(proposal?.payout);
        const stake = pending.stake!;
        let ratio: number;
        try { ratio = payoutRatioFromQuote(ask, payout); } catch { ratio = NaN; }
        if (typeof id !== "string" || !Number.isFinite(ask) || !Number.isFinite(ratio)) {
            this.recordApiError("Malformed quote from Deriv.");
            this.emit();
            return;
        }

        // Re-validate against the ACTUAL quote for this side before risking money.
        const maxPrice = stake * (1 + (this.deps.maxSlippagePct ?? 1) / 100);
        const key = edgeKey(this.deps.symbol, pending.strategyId!, this.horizon);
        const edge = this.deps.edgeBook.assess(key, ratio);
        const problem =
            ask > maxPrice ? `ask ${ask} is above the max ${maxPrice.toFixed(2)}`
            : ratio < 0.8 ? `payout ${(ratio * 100).toFixed(0)}% is too thin`
            : edge.status !== "proven" ? `strategy is no longer proven at this payout (${edge.status})`
            : null;
        if (problem) {
            this.deps.log(`Quote rejected: ${problem}.`);
            this.finishCycle();
            this.emit();
            return;
        }

        const now = this.now();
        const trade: TradeRecord = {
            id: this.nextTradeId++, symbol: this.deps.symbol, payout, contractId: null, openedAt: now, side: pending.side!, stake,
            buyPrice: null, profit: null, result: "pending", reason: pending.reason ?? "", strategyId: pending.strategyId,
        };
        const buyReq = this.nextReqId++;
        if (!this.deps.send({ buy: id, price: stake, req_id: buyReq })) {
            this.deps.log("Order dispatch failed: connection closed.");
            this.finishCycle();
            this.emit();
            return;
        }
        this.trades.push(trade);
        this.meta.set(trade.id, { key, ratio });
        this.pending.set(buyReq, { kind: "buy", at: now, tradeId: trade.id });
        this.phase = "buying";
        this.emit();
    }

    private onBuy(reqId: number, pending: Pending, buy: Record<string, any> | undefined): void {
        this.pending.delete(reqId);
        const trade = this.trades.find((t) => t.id === pending.tradeId);
        const contractId = Number(buy?.contract_id);
        const buyPrice = Number(buy?.buy_price);
        if (!trade || !Number.isSafeInteger(contractId) || contractId <= 0 || !Number.isFinite(buyPrice) || buyPrice <= 0) {
            if (trade) trade.result = "unknown";
            this.halt("Invalid buy confirmation. Verify the account ledger before resuming.");
            return;
        }
        trade.contractId = contractId;
        trade.buyPrice = buyPrice;
        trade.result = "open";
        this.openContractId = contractId;
        this.openTradeId = trade.id;
        this.apiErrors = 0;
        this.phase = "open";
        this.risk.onOpen(this.now());
        this.deps.log(`Position opened: ${trade.side} #${contractId} @ ${buyPrice}.`);
        this.subscribeToContract(contractId);
        this.emit();
    }

    private subscribeToContract(contractId: number): void {
        this.deps.send({ proposal_open_contract: 1, contract_id: contractId, subscribe: 1, req_id: this.nextReqId++ });
    }

    private onContractUpdate(msg: Record<string, any>): void {
        const c = msg.proposal_open_contract;
        if (!c || this.openContractId === null || Number(c.contract_id) !== this.openContractId) return;
        if (typeof msg.subscription?.id === "string") this.subscriptionId = msg.subscription.id;
        if (!(c.is_sold === 1 || c.is_sold === true)) return;

        const profit = Number(c.profit);
        const trade = this.trades.find((t) => t.id === this.openTradeId);
        if (this.subscriptionId) this.deps.send({ forget: this.subscriptionId });
        this.subscriptionId = null;
        this.openContractId = null;
        this.openTradeId = null;
        if (!Number.isFinite(profit) || !trade) { this.halt("Settlement unreadable. Check your balance on Deriv."); return; }

        trade.profit = profit;
        trade.result = profit > 0 ? "won" : profit < 0 ? "lost" : "breakeven";
        const m = this.meta.get(trade.id);
        const now = this.now();
        this.risk.onClose(profit, now);
        if (m && profit !== 0) this.deps.edgeBook.recordOutcome(m.key, "live", profit > 0, m.ratio);
        this.deps.log(`${profit > 0 ? "✅ WON" : profit < 0 ? "❌ LOST" : "➖ BREAKEVEN"} #${trade.contractId} ${profit >= 0 ? "+" : ""}${profit.toFixed(2)} ${this.deps.currency}`);
        this.persist();

        const bal = this.deps.getBalance();
        if (bal !== null) {
            const rc = this.risk.check(now, bal);
            if (!rc.ok && rc.hard) { this.halt(rc.reason); return; }
        }
        this.finishCycle();
        this.emit();
    }

    private checkTimeouts(now: number): void {
        if (!this.histDone && this.histAt > 0 && now - this.histAt > HIST_TIMEOUT_MS) this.finishHistory("History request timed out.");
        for (const [reqId, p] of [...this.pending]) {
            if (now - p.at <= REQUEST_TIMEOUT_MS) continue;
            this.pending.delete(reqId);
            if (p.kind === "probe") continue;
            if (p.kind === "proposal") {
                this.recordApiError("Quote request timed out.");
            } else {
                const t = this.trades.find((x) => x.id === p.tradeId);
                if (t) t.result = "unknown";
                this.halt("Order timed out. Check your Deriv account before restarting.");
            }
        }
    }

    // ───────────────────────── snapshot for the UI ─────────────────────────

    private stats(): RiskStats {
        const settled = this.trades.filter((t) => t.result === "won" || t.result === "lost" || t.result === "breakeven");
        if (!settled.length) return { ...NO_STATS, currentStake: this.lastStake };
        let pnl = 0, wins = 0, losses = 0, be = 0, peak = 0, dd = 0, streak = 0;
        for (const t of settled) {
            pnl += t.profit ?? 0;
            peak = Math.max(peak, pnl);
            dd = Math.max(dd, peak - pnl);
            if (t.result === "won") { wins++; streak = 0; } else if (t.result === "lost") { losses++; streak++; } else be++;
        }
        return { pnl, trades: settled.length, wins, losses, breakevenTrades: be, consecutiveLosses: streak, winRate: wins + losses ? wins / (wins + losses) : null, currentStake: this.lastStake, maxDrawdown: dd };
    }

    private edgeRows(): CoreEdgeRow[] {
        const ratio = this.payoutRatio ?? 0.95;
        return STRATEGIES.map((s) => {
            const key = edgeKey(this.deps.symbol, s.id, this.horizon);
            const a = this.deps.edgeBook.assess(key, ratio);
            const rec = this.deps.edgeBook.get(key);
            return {
                strategyId: s.id, label: s.label, description: s.description, status: a.status,
                backtest: rec.backtestAt === null ? "pending" : rec.backtestPassed ? "passed" : "failed",
                n: a.n, winRatePct: a.winRate === null ? null : a.winRate * 100, lowerPct: a.lower === null ? null : a.lower * 100,
                breakevenPct: a.breakeven * 100, detail: a.detail,
            };
        });
    }

    get snapshot(): BotSnapshot {
        const d = this.lastDecision;
        const edges = this.edgeRows();
        const strategies: StrategyRow[] = edges.map((e) => {
            const rec = this.deps.edgeBook.get(edgeKey(this.deps.symbol, e.strategyId, this.horizon));
            return {
                symbol: this.deps.symbol, strategyId: e.strategyId, label: e.label, n: e.n, wins: rec.paper.wins + rec.live.wins,
                winRatePct: e.winRatePct, lowerPct: e.lowerPct,
                status: e.status === "proven" ? "qualified" : e.status === "retired" ? "below_breakeven" : "collecting",
            };
        });
        const core: CoreView = {
            mode: this.deps.mode, presetLabel: this.deps.preset.label, symbol: this.deps.symbol, horizonTicks: this.horizon,
            payoutRatioPct: this.payoutRatio === null ? null : this.payoutRatio * 100,
            regime: d?.regime.regime ?? "insufficient", regimeDetail: d?.regime.detail ?? "Waiting for data.",
            headline: d?.headline ?? this.statusText, checks: d?.checks ?? [], edges, balance: this.balanceNow(),
            historyTicks: this.hist.prices.length, ready: this.backtestDone, status: this.statusText, notice: this.stopNotice,
        };
        return {
            phase: this.phase, haltReason: this.haltReason, trades: this.trades.slice(-MAX_TRADES_KEPT), stats: this.stats(),
            indicators: { fast: ema(this.prices, 20), slow: ema(this.prices, 50), rsi: rsi(this.prices, 14) },
            decision: d?.headline ?? this.statusText, strategies, core,
        };
    }

    private emit(): void {
        this.deps.onChange(this.snapshot);
    }
}
