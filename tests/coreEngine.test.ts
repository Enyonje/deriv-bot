import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EdgeBook, edgeKey, PRESETS, STRATEGIES } from "../src/core";
import { CoreEngine } from "../src/strategy/coreEngine";
import type { BotSnapshot } from "../src/strategy/engine";

function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
function gauss(r: () => number) { return Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r()); }
function drift(seed: number, n: number, strength: number): number[] {
    const r = rng(seed); const o: number[] = []; let p = 1000, d = strength;
    for (let i = 0; i < n; i++) { if (r() < 1 / 300) d = -d; p *= 1 + 0.0004 * (d + gauss(r)); o.push(+p.toFixed(4)); }
    return o;
}
const EPOCH0 = 1_700_000_000;

/** Minimal fake Deriv: serves tick history pages, quotes (payout 1.95x), buys and settlements. Replies are queued. */
class FakeBroker {
    sent: any[] = [];
    queue: any[] = [];
    buys = 0;
    constructor(private readonly history: number[], private readonly winContracts: boolean, private readonly pageCap = 5000) {}
    send = (r: Record<string, unknown>): boolean => {
        this.sent.push(r);
        if (r.ticks_history) {
            const end = r.end === "latest" ? Infinity : Number(r.end);
            const idx = this.history.map((_, i) => i).filter((i) => EPOCH0 + i * 2 <= end);
            const page = idx.slice(-Math.min(5000, this.pageCap));
            this.queue.push({ msg_type: "history", req_id: r.req_id, history: { prices: page.map((i) => this.history[i]), times: page.map((i) => EPOCH0 + i * 2) } });
        } else if (r.proposal) {
            const a = Number(r.amount);
            this.queue.push({ msg_type: "proposal", req_id: r.req_id, proposal: { id: `q${r.req_id}`, ask_price: a, payout: +(a * 1.95).toFixed(2), spot: 1000 } });
        } else if (r.buy) {
            this.buys++;
            const stake = Number(r.price);
            this.queue.push({ msg_type: "buy", req_id: r.req_id, buy: { contract_id: 9000 + this.buys, buy_price: stake } });
            this.pendingSettle = { id: 9000 + this.buys, profit: this.winContracts ? +(stake * 0.95).toFixed(2) : -stake };
        } else if (r.proposal_open_contract && this.pendingSettle) {
            const s = this.pendingSettle; this.pendingSettle = null;
            this.queue.push({ msg_type: "proposal_open_contract", subscription: { id: "sub1" }, proposal_open_contract: { contract_id: s.id, is_sold: 1, profit: s.profit } });
        }
        return true;
    };
    pendingSettle: { id: number; profit: number } | null = null;
    flush(engine: CoreEngine): void {
        while (this.queue.length) engine.handleMessage(this.queue.shift());
    }
}

function build(mode: "paper" | "live", opts: { book?: EdgeBook; win?: boolean; histN?: number; seed?: number; pageCap?: number } = {}) {
    const logs: string[] = [];
    const all = drift(opts.seed ?? 5, 45_000, 0.15);
    const histN = opts.histN ?? 15_000;
    const broker = new FakeBroker(all.slice(0, histN), opts.win ?? true, opts.pageCap);
    let clock = Date.UTC(2026, 0, 5, 8);
    let snap: BotSnapshot | null = null;
    const book = opts.book ?? new EdgeBook();
    const engine = new CoreEngine({
        symbol: "R_100", currency: "USD", mode, preset: PRESETS.balanced, send: broker.send, onChange: (s) => { snap = s; }, log: (m) => { logs.push(m); },
        getBalance: () => 1000, edgeBook: book, now: () => clock,
    });
    engine.start();
    broker.flush(engine); // history pages + probe replies, repeated until quiet
    for (let i = 0; i < 10 && broker.queue.length; i++) broker.flush(engine);
    const live = all.slice(histN);
    const tick = (i: number) => {
        clock += 2000;
        engine.handleMessage({ msg_type: "tick", tick: { symbol: "R_100", quote: live[i], epoch: EPOCH0 + (histN + i) * 2 } });
        for (let k = 0; k < 6 && broker.queue.length; k++) broker.flush(engine);
    };
    return { engine, broker, book, tick, logs, snap: () => snap!, liveLen: live.length };
}

describe("CoreEngine", () => {
    it("loads paged history, backtests every strategy, and becomes ready", () => {
        const h = build("paper");
        const s = h.snap();
        assert.equal(s.core!.ready, true);
        assert.ok(s.core!.historyTicks >= 14_000, `history ${s.core!.historyTicks}`);
        assert.ok(h.broker.sent.filter((r) => r.ticks_history).length >= 3, "should page history backwards");
        assert.equal(s.core!.edges.length, STRATEGIES.length);
        assert.ok(s.core!.edges.every((e) => e.backtest !== "pending"));
        assert.ok(s.core!.edges.some((e) => e.backtest === "passed"), "trend edge is detectable in drifting data");
        assert.equal(s.core!.payoutRatioPct!.toFixed(0), "95");
    });

    it("paper mode trades with virtual money, builds evidence, and never sends a buy", () => {
        const h = build("paper");
        for (let i = 0; i < 8000; i++) h.tick(i);
        const s = h.snap();
        assert.ok(s.trades.length >= 10, `trades ${s.trades.length}`);
        assert.ok(s.trades.every((t) => t.reason.startsWith("[paper]")));
        assert.equal(h.broker.buys, 0);
        assert.ok(s.stats.trades > 0 && s.stats.winRate !== null);
        const evidence = STRATEGIES.reduce((n, st) => n + h.book.get(edgeKey("R_100", st.id, 5)).paper.n, 0);
        assert.equal(evidence, s.stats.wins + s.stats.losses);
    });

    it("keeps paging when Deriv caps each history page at 2,000 ticks", () => {
        const h = build("paper", { pageCap: 2000 });
        assert.ok(h.snap().core!.historyTicks >= 14_000, `history ${h.snap().core!.historyTicks}`);
        assert.ok(h.broker.sent.filter((r) => r.ticks_history).length >= 7);
    });

    it("practice mode never pauses or hits daily limits, so evidence keeps accruing", () => {
        const h = build("paper");
        for (let i = 0; i < 12_000; i++) h.tick(i);
        assert.ok(h.snap().trades.length > PRESETS.balanced.limits.maxTradesPerDay, "more trades than the live daily cap");
        assert.ok(!h.logs.some((l) => /Paused|Daily|drawdown/i.test(l)), h.logs.filter((l) => /Paused|Daily/i.test(l)).join("|"));
    });

    it("live mode logs why it is paused (no silent stops)", () => {
        const book = new EdgeBook();
        for (const st of STRATEGIES) { const key = edgeKey("R_100", st.id, 5); book.recordBacktest(key, true, 1); for (let k = 0; k < 150; k++) book.recordOutcome(key, "paper", k % 10 < 7, 0.95); }
        const h = build("live", { book, win: false });
        for (let i = 0; i < 9000; i++) h.tick(i);
        assert.ok(h.broker.buys >= 4, `buys ${h.broker.buys}`);
        assert.ok(h.logs.some((l) => l.startsWith("⏸")), "expected a logged pause/limit reason");
    });

    it("abort() voids an open practice trade, leaves evidence untouched and fully stops the bot", () => {
        const h = build("paper");
        let i = 0;
        while (i < 6000 && h.snap().phase !== "open") h.tick(i++);
        assert.equal(h.snap().phase, "open");
        const before = STRATEGIES.reduce((n, st) => n + h.book.get(edgeKey("R_100", st.id, 5)).paper.n, 0);
        const tradesBefore = h.snap().trades.length;
        h.engine.abort("market changed");
        const s = h.snap();
        assert.equal(s.phase, "stopped");
        assert.equal(h.engine.isActive, false);
        assert.equal(s.trades.length, tradesBefore - 1);
        assert.equal(STRATEGIES.reduce((n, st) => n + h.book.get(edgeKey("R_100", st.id, 5)).paper.n, 0), before);
    });

    it("live mode refuses to trade while no strategy is proven", () => {
        const h = build("live");
        for (let i = 0; i < 6000; i++) h.tick(i);
        assert.equal(h.broker.buys, 0);
        assert.equal(h.snap().trades.length, 0);
        assert.ok(h.snap().core!.edges.every((e) => e.status !== "proven"));
    });

    it("live mode trades a proven strategy end-to-end, re-validates the quote and records the result", () => {
        const book = new EdgeBook();
        for (const st of STRATEGIES) {
            const key = edgeKey("R_100", st.id, 5);
            book.recordBacktest(key, true, 1);
            for (let k = 0; k < 150; k++) book.recordOutcome(key, "paper", k % 10 < 7, 0.95);
        }
        const h = build("live", { book, win: true });
        for (let i = 0; i < 6000 && h.broker.buys < 3; i++) h.tick(i);
        const s = h.snap();
        assert.ok(h.broker.buys >= 1, "a proven strategy should trade");
        assert.ok(s.trades.some((t) => t.result === "won" && t.contractId !== null));
        const liveN = STRATEGIES.reduce((n, st) => n + h.book.get(edgeKey("R_100", st.id, 5)).live.n, 0);
        assert.ok(liveN >= 1, "live outcome recorded in the evidence book");
        const buyReq = h.broker.sent.find((r) => r.buy);
        assert.ok(Number(buyReq.price) <= 1000 * (PRESETS.balanced.limits.maxStakePct / 100) + 1e-9, "stake respects the cap");
    });

    it("halts on a hard drawdown during live trading", () => {
        const book = new EdgeBook();
        for (const st of STRATEGIES) {
            const key = edgeKey("R_100", st.id, 5);
            book.recordBacktest(key, true, 1);
            for (let k = 0; k < 150; k++) book.recordOutcome(key, "paper", k % 10 < 7, 0.95);
        }
        let bal = 1000;
        const all = drift(5, 45_000, 0.15);
        const broker = new FakeBroker(all.slice(0, 15_000), false);
        let clock = Date.UTC(2026, 0, 5, 8);
        let snap: BotSnapshot | null = null;
        const engine = new CoreEngine({ symbol: "R_100", currency: "USD", mode: "live", preset: PRESETS.balanced, send: broker.send, onChange: (s) => { snap = s; }, log: () => {}, getBalance: () => bal, edgeBook: book, now: () => clock });
        engine.start();
        for (let i = 0; i < 12; i++) broker.flush(engine);
        bal = 880; // 12% below the starting peak: beyond the 10% drawdown limit
        const live = all.slice(15_000);
        for (let i = 0; i < 4000 && snap!.phase !== "halted"; i++) {
            clock += 2000;
            engine.handleMessage({ msg_type: "tick", tick: { symbol: "R_100", quote: live[i], epoch: EPOCH0 + (15_000 + i) * 2 } });
            for (let k = 0; k < 6 && broker.queue.length; k++) broker.flush(engine);
        }
        assert.equal(snap!.phase, "halted");
        assert.match(snap!.haltReason ?? "", /drawdown/i);
        assert.equal(broker.buys, 0);
    });
});
