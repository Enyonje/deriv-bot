import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { plannedTests, rankRows, rowsToCsv, STRATEGIES, summarize } from "../src/core";
import { classifyProbeError, MarketScan, type ScanState } from "../src/strategy/marketScan";

function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
function gauss(r: () => number) { return Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r()); }
function drift(seed: number, n: number, strength: number): number[] {
    const r = rng(seed); const o: number[] = []; let p = 1000, d = strength;
    for (let i = 0; i < n; i++) { if (r() < 1 / 300) d = -d; p *= 1 + 0.0004 * (d + gauss(r)); o.push(+p.toFixed(4)); }
    return o;
}
const EPOCH0 = 1_700_000_000;

interface MarketCfg { series?: number[]; call?: number; put?: number; error?: { code: string; message: string }; rateLimitOnce?: boolean }

class FakeDeriv {
    sent: any[] = [];
    queue: any[] = [];
    timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
    private limited = new Set<string>();
    constructor(private readonly markets: Record<string, MarketCfg>) {}
    send = (r: Record<string, unknown>): boolean => {
        this.sent.push(r);
        const sym = String(r.underlying_symbol ?? r.ticks_history);
        const m = this.markets[sym];
        if (!m) { this.queue.push({ req_id: r.req_id, error: { code: "InvalidSymbol", message: "Unknown symbol" } }); return true; }
        if (m.rateLimitOnce && !this.limited.has(sym)) { this.limited.add(sym); this.queue.push({ req_id: r.req_id, error: { code: "RateLimit", message: "slow down" } }); return true; }
        if (r.proposal) {
            if (m.error) { this.queue.push({ msg_type: "proposal", req_id: r.req_id, error: m.error }); return true; }
            const ratio = r.contract_type === "CALL" ? m.call ?? 0.95 : m.put ?? 0.95;
            const a = Number(r.amount);
            this.queue.push({ msg_type: "proposal", req_id: r.req_id, proposal: { id: "x", ask_price: a, payout: +(a * (1 + ratio)).toFixed(4) } });
        } else if (r.ticks_history) {
            const series = m.series ?? [];
            const end = r.end === "latest" ? Infinity : Number(r.end);
            const idx = series.map((_, i) => i).filter((i) => EPOCH0 + i * 2 <= end).slice(-2000);
            this.queue.push({ msg_type: "history", req_id: r.req_id, history: { prices: idx.map((i) => series[i]), times: idx.map((i) => EPOCH0 + i * 2) } });
        }
        return true;
    };
    schedule = (fn: () => void, ms: number) => { const t = { fn, ms, cancelled: false }; this.timers.push(t); return () => { t.cancelled = true; }; };
    drain(scan: MarketScan): void {
        for (let guard = 0; guard < 100_000; guard++) {
            if (this.queue.length) { scan.handleMessage(this.queue.shift()); continue; }
            const retry = this.timers.find((t) => !t.cancelled && t.ms < 10_000);
            if (retry) { retry.cancelled = true; retry.fn(); continue; }
            break;
        }
    }
}

const targets = (syms: string[]) => syms.map((s) => ({ symbol: s, name: s, market: "synthetic_index" }));
function run(markets: Record<string, MarketCfg>, syms = Object.keys(markets), horizons = [5]) {
    const fake = new FakeDeriv(markets);
    let state!: ScanState;
    const scan = new MarketScan({ send: fake.send, onChange: (s) => { state = s; }, schedule: fake.schedule, now: () => 1000, concurrency: 3 });
    scan.start({ targets: targets(syms), horizons, depthTicks: 25_000, currency: "USD" });
    fake.drain(scan);
    return { fake, scan, state: () => state };
}

const MARKETS = (): Record<string, MarketCfg> => ({
    EDGE: { series: drift(5, 25_000, 0.15), call: 0.95, put: 0.93 },
    FAIR: { series: drift(9, 25_000, 0), call: 0.92, put: 0.92 },
    NOTICKS: { error: { code: "OfferingsValidationError", message: "Trading is not offered for this duration." } },
    CLOSED: { error: { code: "MarketIsClosed", message: "This market is presently closed." } },
    TINY: { series: drift(3, 600, 0), call: 0.9, put: 0.9 },
});

describe("MarketScan", () => {
    it("scans every market and classifies each correctly", () => {
        const { state } = run(MARKETS());
        const s = state();
        assert.equal(s.phase, "done");
        assert.equal(s.rows.length, 5);
        const by = Object.fromEntries(s.rows.map((r) => [r.symbol, r]));
        assert.equal(by.EDGE.status, "ok");
        assert.equal(by.FAIR.status, "ok");
        assert.equal(by.NOTICKS.status, "no_tick_contract");
        assert.equal(by.CLOSED.status, "closed");
        assert.equal(by.TINY.status, "no_data");
    });

    it("flags a planted edge as a candidate and does NOT flag a fair random walk", () => {
        const by = Object.fromEntries(run(MARKETS()).state().rows.map((r) => [r.symbol, r]));
        assert.equal(by.EDGE.candidate, true);
        assert.equal(by.FAIR.candidate, false);
        assert.ok(by.EDGE.best!.outOfSample.expectancyPerStake! > 0);
    });

    it("uses the worse of the Higher/Lower quotes for break-even", () => {
        const by = Object.fromEntries(run(MARKETS()).state().rows.map((r) => [r.symbol, r]));
        assert.ok(Math.abs(by.EDGE.payoutRatio! - 0.93) < 1e-3);
        assert.ok(Math.abs(by.EDGE.breakeven! - 1 / 1.93) < 1e-3);
    });

    it("never downloads history for closed markets or markets without tick contracts", () => {
        const { fake } = run(MARKETS());
        const hist = fake.sent.filter((r) => r.ticks_history).map((r) => r.ticks_history);
        assert.ok(!hist.includes("NOTICKS") && !hist.includes("CLOSED"));
        assert.ok(hist.includes("EDGE") && hist.includes("FAIR"));
    });

    it("pages history even when Deriv caps pages at 2,000 ticks", () => {
        const { fake, state } = run(MARKETS());
        assert.ok(fake.sent.filter((r) => r.ticks_history === "EDGE").length >= 12);
        assert.ok(state().rows.find((r) => r.symbol === "EDGE")!.ticks >= 24_000);
    });

    it("corrects confidence for the TOTAL number of tests in the scan", () => {
        const s = run(MARKETS()).state();
        assert.equal(s.plannedTests, plannedTests(5, 1));
        const r = s.rows.find((x) => x.symbol === "EDGE")!.reports[0];
        assert.ok(Math.abs(r.adjustedConfidence - (1 - 0.05 / (5 * STRATEGIES.length))) < 1e-9);
    });

    it("scans several horizons per market (one row each)", () => {
        const { state } = run({ EDGE: MARKETS().EDGE }, ["EDGE"], [3, 5]);
        assert.deepEqual(state().rows.map((r) => r.horizonTicks).sort(), [3, 5]);
        assert.equal(state().plannedTests, plannedTests(1, 2));
    });

    it("retries after a rate limit instead of failing the market", () => {
        const m = MARKETS();
        m.FAIR.rateLimitOnce = true;
        const by = Object.fromEntries(run(m).state().rows.map((r) => [r.symbol, r]));
        assert.equal(by.FAIR.status, "ok");
    });

    it("cancel stops all requests and keeps finished rows", () => {
        const fake = new FakeDeriv(MARKETS());
        let state!: ScanState;
        const scan = new MarketScan({ send: fake.send, onChange: (s) => { state = s; }, schedule: fake.schedule, now: () => 1, concurrency: 1 });
        scan.start({ targets: targets(["NOTICKS", "CLOSED", "EDGE", "FAIR"]), horizons: [5], depthTicks: 25_000, currency: "USD" });
        while (fake.queue.length && state.rows.length < 2) scan.handleMessage(fake.queue.shift());
        scan.cancel();
        const sentBefore = fake.sent.length;
        fake.drain(scan);
        assert.equal(state.phase, "cancelled");
        assert.equal(fake.sent.length, sentBefore, "no requests after cancel");
        assert.ok(state.rows.length >= 2);
    });

    it("ignores messages that are not its own", () => {
        const { scan, state } = run({ EDGE: MARKETS().EDGE });
        const n = state().rows.length;
        scan.handleMessage({ req_id: 5, msg_type: "proposal" });
        scan.handleMessage({ msg_type: "tick", tick: { quote: 1 } });
        assert.equal(state().rows.length, n);
    });
});

describe("ranking, summary, CSV", () => {
    const rows = () => run(MARKETS()).state().rows;
    it("evidence ranking puts candidates first, unusable markets last", () => {
        const r = rankRows(rows(), "evidence");
        assert.equal(r[0].symbol, "EDGE");
        assert.ok(["ok"].includes(r[1].status));
        assert.ok(r.slice(-3).every((x) => x.status !== "ok"));
    });
    it("payout ranking puts the lowest break-even first", () => {
        const r = rankRows(rows(), "payout").filter((x) => x.status === "ok");
        assert.ok(r.every((x, i) => i === 0 || r[i - 1].breakeven! <= x.breakeven!));
        assert.equal(r[0].symbol, "EDGE"); // worse-side payout 93% beats FAIR's 92%
    });
    it("summarises the scan", () => {
        const s = summarize(rows());
        assert.equal(s.markets, 5);
        assert.equal(s.usable, 2);
        assert.equal(s.closed, 1);
        assert.equal(s.notOffered, 1);
        assert.equal(s.candidates, 1);
        assert.equal(s.bestPayout!.symbol, "EDGE");
    });
    it("exports CSV with a header and one line per row", () => {
        const lines = rowsToCsv(rows()).split("\n");
        assert.equal(lines.length, 6);
        assert.match(lines[0], /^symbol,name,market/);
    });
    it("classifies probe errors", () => {
        assert.equal(classifyProbeError("MarketIsClosed", "x"), "closed");
        assert.equal(classifyProbeError("ContractBuyValidationError", "Trading is not offered for this duration."), "no_tick_contract");
        assert.equal(classifyProbeError("InternalServerError", "boom"), "error");
    });
});
