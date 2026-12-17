/* eslint-disable @typescript-eslint/no-explicit-any -- Deriv wire messages are untyped JSON (same convention as engine.ts). */
import { backtest, makeRow, payoutRatioFromQuote, plannedTests, STRATEGIES, type ScanRow } from "../core";

/**
 * Scans many markets for (1) the cheapest break-even (best payout) and (2) any strategy that beats it out of sample.
 *
 * Per market the order is deliberate:
 *   1. quote Higher and Lower for every horizon (2 requests each). Closed markets and markets with no tick contracts
 *      stop here, so they cost almost nothing;
 *   2. only then page through tick history;
 *   3. backtest every strategy with the confidence corrected for the TOTAL number of tests in the scan.
 *
 * A scan is a screening tool. A pass is a shortlist entry that must still earn its proof in forward practice trading.
 */

export interface ScanTarget {
    symbol: string;
    name: string;
    market: string;
}

export interface ScanConfig {
    targets: ScanTarget[];
    horizons: number[];
    /** Ticks of history to test on, per market. */
    depthTicks: number;
    currency: string;
}

export interface ScanState {
    phase: "idle" | "running" | "done" | "cancelled";
    totalMarkets: number;
    finishedMarkets: number;
    active: string[];
    rows: ScanRow[];
    plannedTests: number;
    startedAt: number | null;
    finishedAt: number | null;
    message: string;
}

export interface ScanDeps {
    send: (request: Record<string, unknown>) => boolean;
    onChange: (state: ScanState) => void;
    /** Returns a cancel function. Defaults to setTimeout. Injected in tests. */
    schedule?: (fn: () => void, ms: number) => () => void;
    now?: () => number;
    concurrency?: number;
}

const REQ_BASE = 8_000_000;
const REQ_SPAN = 1_000_000;
const HIST_PAGE = 5_000;
const HIST_MAX_PAGES = 30;
const MIN_TICKS = 1_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 5;

type Side = "CALL" | "PUT";
interface Probe { ratio: number | null; error: string | null; code: string | null }
interface Ctx {
    t: ScanTarget;
    probes: Map<string, Probe>; // key `${h}:${side}`
    probesLeft: number;
    prices: number[];
    times: number[];
    pages: number;
}
interface Pending {
    ctx: Ctx;
    kind: "probe" | "history";
    request: Record<string, unknown>;
    h?: number;
    side?: Side;
    attempts: number;
    cancelTimeout: () => void;
}

const defaultSchedule = (fn: () => void, ms: number) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
};

export function classifyProbeError(code: string | null, message: string | null): "closed" | "no_tick_contract" | "error" {
    const m = `${code ?? ""} ${message ?? ""}`;
    if (/MarketIsClosed|market is presently closed|market is closed|closed/i.test(m)) return "closed";
    if (/OfferingsValidationError|ContractBuyValidationError|InvalidContractProposal|ContractCreationFailure|duration|not offered|not available|unsupported|tick/i.test(m)) return "no_tick_contract";
    return "error";
}

export class MarketScan {
    private state: ScanState = { phase: "idle", totalMarkets: 0, finishedMarkets: 0, active: [], rows: [], plannedTests: 0, startedAt: null, finishedAt: null, message: "" };
    private cfg: ScanConfig | null = null;
    private queue: ScanTarget[] = [];
    private activeCtx = new Set<Ctx>();
    private pending = new Map<number, Pending>();
    private nextReq = REQ_BASE;
    private retryTimers = new Set<() => void>();
    private cooldownUntil = 0;

    constructor(private readonly deps: ScanDeps) {}

    get snapshot(): ScanState {
        return { ...this.state, active: [...this.state.active], rows: [...this.state.rows] };
    }

    private now(): number { return (this.deps.now ?? Date.now)(); }
    private schedule(fn: () => void, ms: number): () => void { return (this.deps.schedule ?? defaultSchedule)(fn, ms); }
    private emit(): void { this.deps.onChange(this.snapshot); }

    start(config: ScanConfig): void {
        if (this.state.phase === "running") return;
        const horizons = [...new Set(config.horizons)].filter((h) => Number.isInteger(h) && h >= 1 && h <= 10);
        const targets = config.targets.filter((t, i, a) => a.findIndex((x) => x.symbol === t.symbol) === i);
        this.cfg = { ...config, horizons, targets };
        this.queue = [...targets];
        this.activeCtx.clear();
        this.pending.clear();
        this.state = {
            phase: "running", totalMarkets: targets.length, finishedMarkets: 0, active: [], rows: [],
            plannedTests: plannedTests(targets.length, horizons.length), startedAt: this.now(), finishedAt: null, message: "Starting scan…",
        };
        if (!targets.length || !horizons.length) { this.state.phase = "done"; this.state.finishedAt = this.now(); this.state.message = "Nothing to scan."; }
        this.emit();
        this.pump();
    }

    cancel(): void {
        if (this.state.phase !== "running") return;
        for (const p of this.pending.values()) p.cancelTimeout();
        for (const c of this.retryTimers) c();
        this.retryTimers.clear();
        this.pending.clear();
        this.queue = [];
        this.activeCtx.clear();
        this.state = { ...this.state, phase: "cancelled", active: [], finishedAt: this.now(), message: "Scan cancelled. Results so far are kept." };
        this.emit();
    }

    // ───────────────────────── scheduling ─────────────────────────

    private pump(): void {
        if (this.state.phase !== "running") return;
        const limit = this.deps.concurrency ?? 3;
        while (this.activeCtx.size < limit && this.queue.length) this.startTarget(this.queue.shift()!);
        if (!this.queue.length && this.activeCtx.size === 0) {
            this.state = { ...this.state, phase: "done", active: [], finishedAt: this.now(), message: "Scan complete." };
            this.emit();
        }
    }

    private startTarget(t: ScanTarget): void {
        const cfg = this.cfg!;
        const ctx: Ctx = { t, probes: new Map(), probesLeft: cfg.horizons.length * 2, prices: [], times: [], pages: 0 };
        this.activeCtx.add(ctx);
        this.state.active = [...this.activeCtx].map((c) => c.t.symbol);
        for (const h of cfg.horizons) {
            for (const side of ["CALL", "PUT"] as const) {
                this.sendRequest(ctx, "probe", {
                    proposal: 1, amount: 1, basis: "stake", contract_type: side, currency: cfg.currency,
                    duration: h, duration_unit: "t", underlying_symbol: t.symbol,
                }, 1, h, side);
            }
        }
        this.emit();
    }

    private sendRequest(ctx: Ctx, kind: Pending["kind"], request: Record<string, unknown>, attempts = 1, h?: number, side?: Side): void {
        if (this.state.phase !== "running") return;
        const reqId = this.nextReq++;
        if (this.nextReq >= REQ_BASE + REQ_SPAN) this.nextReq = REQ_BASE;
        const cancelTimeout = this.schedule(() => this.onTimeout(reqId), REQUEST_TIMEOUT_MS);
        this.pending.set(reqId, { ctx, kind, request, h, side, attempts, cancelTimeout });
        if (!this.deps.send({ ...request, req_id: reqId })) {
            cancelTimeout();
            this.pending.delete(reqId);
            this.resolve(ctx, kind, h, side, { error: "Connection is offline.", code: "Offline" });
        }
    }

    // ───────────────────────── responses ─────────────────────────

    handleMessage(msg: Record<string, any>): void {
        if (this.state.phase !== "running") return;
        const reqId = msg.req_id;
        if (typeof reqId !== "number" || reqId < REQ_BASE || reqId >= REQ_BASE + REQ_SPAN) return;
        const p = this.pending.get(reqId);
        if (!p) return;
        p.cancelTimeout();
        this.pending.delete(reqId);

        if (msg.error) {
            const code: string | null = msg.error.code ?? null;
            if (code === "RateLimit" && p.attempts < MAX_ATTEMPTS) {
                const wait = 2_000 * p.attempts;
                this.cooldownUntil = this.now() + wait;
                this.state.message = "Deriv is rate-limiting requests; slowing down…";
                const cancel = this.schedule(() => {
                    this.retryTimers.delete(cancel);
                    this.sendRequest(p.ctx, p.kind, p.request, p.attempts + 1, p.h, p.side);
                }, wait);
                this.retryTimers.add(cancel);
                this.emit();
                return;
            }
            this.resolve(p.ctx, p.kind, p.h, p.side, { error: String(msg.error.message ?? "Request failed"), code: code ?? undefined });
            return;
        }

        if (p.kind === "probe") {
            try {
                const ratio = payoutRatioFromQuote(Number(msg.proposal?.ask_price), Number(msg.proposal?.payout));
                this.resolve(p.ctx, "probe", p.h, p.side, { ratio });
            } catch {
                this.resolve(p.ctx, "probe", p.h, p.side, { error: "Invalid quote.", code: "BadQuote" });
            }
            return;
        }
        this.onHistory(p.ctx, msg);
    }

    private onTimeout(reqId: number): void {
        const p = this.pending.get(reqId);
        if (!p || this.state.phase !== "running") return;
        this.pending.delete(reqId);
        this.resolve(p.ctx, p.kind, p.h, p.side, { error: "Request timed out.", code: "Timeout" });
    }

    private resolve(ctx: Ctx, kind: Pending["kind"], h: number | undefined, side: Side | undefined, r: { ratio?: number; error?: string; code?: string }): void {
        if (!this.activeCtx.has(ctx)) return;
        if (kind === "history") {
            this.finishHistory(ctx, r.error ? `History failed: ${r.error}` : null);
            return;
        }
        ctx.probes.set(`${h}:${side}`, { ratio: r.ratio ?? null, error: r.error ?? null, code: r.code ?? null });
        ctx.probesLeft--;
        if (ctx.probesLeft === 0) this.afterProbes(ctx);
    }

    private base(ctx: Ctx, h: number) {
        return { symbol: ctx.t.symbol, name: ctx.t.name, market: ctx.t.market, horizonTicks: h };
    }

    private afterProbes(ctx: Ctx): void {
        const cfg = this.cfg!;
        const okHorizons: number[] = [];
        for (const h of cfg.horizons) {
            const c = ctx.probes.get(`${h}:CALL`)!;
            const p = ctx.probes.get(`${h}:PUT`)!;
            if (c.ratio !== null && p.ratio !== null) { okHorizons.push(h); continue; }
            const bad = c.error ? c : p;
            const kind = classifyProbeError(bad.code, bad.error);
            const note = kind === "closed" ? "Market is closed right now." : kind === "no_tick_contract" ? `Tick contracts of ${h} ticks are not offered here.` : `Quote failed: ${bad.error}`;
            this.pushRow(makeRow(this.base(ctx, h), kind === "error" ? "error" : kind, note));
        }
        if (!okHorizons.length) { this.finishTarget(ctx); return; }
        this.requestHistoryPage(ctx, "latest");
    }

    private requestHistoryPage(ctx: Ctx, end: number | "latest"): void {
        this.sendRequest(ctx, "history", { ticks_history: ctx.t.symbol, adjust_start_time: 1, count: HIST_PAGE, end, style: "ticks" });
    }

    private onHistory(ctx: Ctx, msg: Record<string, any>): void {
        if (!this.activeCtx.has(ctx)) return;
        const prices = (msg.history?.prices ?? []).map(Number);
        const times = (msg.history?.times ?? []).map(Number);
        if (!prices.length || prices.length !== times.length || prices.some((x: number) => !Number.isFinite(x)) || times.some((x: number) => !Number.isFinite(x))) {
            this.finishHistory(ctx, "History response was empty or malformed.");
            return;
        }
        const first = ctx.times.length ? ctx.times[0] : Infinity;
        const idx = times.findIndex((x: number) => x >= first);
        const cut = idx === -1 ? prices.length : idx;
        ctx.prices = [...prices.slice(0, cut), ...ctx.prices];
        ctx.times = [...times.slice(0, cut), ...ctx.times];
        ctx.pages++;
        const more = ctx.prices.length < this.cfg!.depthTicks && ctx.pages < HIST_MAX_PAGES && cut > 0 && prices.length >= 100;
        if (more) this.requestHistoryPage(ctx, ctx.times[0] - 1);
        else this.finishHistory(ctx, null);
    }

    private finishHistory(ctx: Ctx, problem: string | null): void {
        const cfg = this.cfg!;
        // Drop any in-flight history request for this market (e.g. after a timeout).
        for (const [id, p] of this.pending) if (p.ctx === ctx) { p.cancelTimeout(); this.pending.delete(id); }
        const total = this.state.plannedTests;
        const prices = ctx.prices.slice(-cfg.depthTicks);

        for (const h of cfg.horizons) {
            const c = ctx.probes.get(`${h}:CALL`)!;
            const p = ctx.probes.get(`${h}:PUT`)!;
            if (c.ratio === null || p.ratio === null) continue; // already reported in afterProbes
            const ratio = Math.min(c.ratio, p.ratio);
            const breakeven = 1 / (1 + ratio);
            if (prices.length < MIN_TICKS) {
                this.pushRow(makeRow(this.base(ctx, h), "no_data", problem ?? `Only ${prices.length} ticks available (need ${MIN_TICKS}+).`, { payoutRatio: ratio, breakeven, ticks: prices.length }));
                continue;
            }
            const reports = STRATEGIES.map((s) => backtest(s, prices, { horizonTicks: h, payoutRatio: ratio, candidatesTested: total }));
            const row = makeRow(this.base(ctx, h), "ok", "", { payoutRatio: ratio, breakeven, ticks: prices.length, reports });
            row.note = row.candidate
                ? "Passed the corrected out-of-sample bar. Confirm in forward practice before any real money."
                : row.best ? row.best.verdict : "No strategy produced enough out-of-sample trades to judge.";
            this.pushRow(row);
        }
        this.finishTarget(ctx);
    }

    private pushRow(row: ScanRow): void {
        this.state.rows = [...this.state.rows, row];
    }

    private finishTarget(ctx: Ctx): void {
        this.activeCtx.delete(ctx);
        this.state.finishedMarkets++;
        this.state.active = [...this.activeCtx].map((c) => c.t.symbol);
        this.state.message = `Scanned ${this.state.finishedMarkets} of ${this.state.totalMarkets} markets.`;
        this.emit();
        this.pump();
    }
}
