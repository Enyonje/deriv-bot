import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    backtest, backtestAll, breakevenWinRate, decide, EdgeBook, edgeKey, ema, momentumBreakout, normInv, payoutRatioFromQuote,
    PRESETS, rsi, RiskGuard, trendPullback, wilson,
} from "../src/core";

function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
function gauss(r: () => number) { return Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r()); }
function series(seed: number, n: number, phi = 0): number[] {
    const r = rng(seed); const o: number[] = []; let p = 1000, ret = 0;
    for (let i = 0; i < n; i++) { ret = phi * ret + 0.0004 * gauss(r); p *= 1 + ret; o.push(+p.toFixed(4)); }
    return o;
}
/** Hidden drift that persists ~300 ticks then flips: a realistic, learnable "trend" edge. */
function drift(seed: number, n: number, strength: number): number[] {
    const r = rng(seed); const o: number[] = []; let p = 1000, d = strength;
    for (let i = 0; i < n; i++) { if (r() < 1 / 300) d = -d; p *= 1 + 0.0004 * (d + gauss(r)); o.push(+p.toFixed(4)); }
    return o;
}

describe("math", () => {
    it("computes break-even from the quoted payout", () => {
        assert.ok(Math.abs(breakevenWinRate(payoutRatioFromQuote(1, 1.95)) - 1 / 1.95) < 1e-12);
    });
    it("inverse normal matches known quantiles", () => {
        assert.ok(Math.abs(normInv(0.975) - 1.959964) < 1e-4);
        assert.ok(Math.abs(normInv(0.95) - 1.644854) < 1e-4);
    });
    it("wilson interval brackets the sample rate and tightens with n", () => {
        const a = wilson(55, 100, 1.96)!, b = wilson(550, 1000, 1.96)!;
        assert.ok(a.lower < 0.55 && a.upper > 0.55);
        assert.ok(b.upper - b.lower < a.upper - a.lower);
    });
    it("rejects an unprofitable quote", () => assert.throws(() => payoutRatioFromQuote(1, 1)));
});

describe("indicators", () => {
    it("EMA of a constant series is that constant (SMA-seeded)", () => assert.equal(ema(Array(30).fill(5), 10), 5));
    it("Wilder RSI is 100 on a strictly rising series and null when short", () => {
        assert.equal(rsi(Array.from({ length: 30 }, (_, i) => i), 14), 100);
        assert.equal(rsi([1, 2, 3], 14), null);
    });
});

describe("backtester honesty", () => {
    it("finds no edge in fair random walks (no false positives)", () => {
        let passes = 0;
        for (let seed = 1; seed <= 6; seed++) for (const r of backtestAll(series(seed, 30000), { horizonTicks: 5, payoutRatio: 0.95 })) if (r.passes) passes++;
        assert.equal(passes, 0);
    });
    it("detects a genuine, learnable edge (persistent drift) with realistic next-tick fills", () => {
        const r = backtest(trendPullback, drift(5, 30000, 0.15), { horizonTicks: 5, payoutRatio: 0.95, candidatesTested: 3 });
        assert.equal(r.passes, true);
        assert.ok(r.outOfSample.expectancyPerStake! > 0);
    });
    it("a thin payout raises the bar: an edge that passes at 0.95 fails at 0.60", () => {
        const data = drift(5, 30000, 0.15);
        const good = backtest(trendPullback, data, { horizonTicks: 5, payoutRatio: 0.95, candidatesTested: 3 });
        const bad = backtest(trendPullback, data, { horizonTicks: 5, payoutRatio: 0.6, candidatesTested: 3 });
        assert.ok(bad.breakeven > good.breakeven);
        assert.equal(good.passes, true);
        assert.equal(bad.passes, false);
    });
    it("reports no verdict when out-of-sample trades are too few", () => {
        const r = backtest(momentumBreakout, series(3, 600), { horizonTicks: 5, payoutRatio: 0.95 });
        assert.equal(r.passes, false);
    });
});

describe("edge book lifecycle", () => {
    const key = edgeKey("R_100", "s", 5);
    it("goes unproven -> proving -> proven, and a worse payout re-closes the gate", () => {
        const b = new EdgeBook();
        assert.equal(b.assess(key, 0.95).status, "unproven");
        b.recordBacktest(key, true, 1);
        assert.equal(b.assess(key, 0.95).status, "proving");
        for (let i = 0; i < 150; i++) b.recordOutcome(key, "paper", i % 10 < 7, 0.95); // 70% wins
        assert.equal(b.assess(key, 0.95).status, "proven");
        assert.notEqual(b.assess(key, 0.3).status, "proven"); // break-even 76.9% > lower bound
    });
    it("a backtest pass alone is never enough for live", () => {
        const b = new EdgeBook(); b.recordBacktest(key, true, 1);
        assert.notEqual(b.assess(key, 0.95).status, "proven");
    });
    it("retires a decayed strategy", () => {
        const b = new EdgeBook(); b.recordBacktest(key, true, 1);
        for (let i = 0; i < 100; i++) b.recordOutcome(key, "live", i % 10 < 3, 0.95); // 30% wins
        assert.equal(b.assess(key, 0.95).status, "retired");
    });
    it("round-trips through JSON", () => {
        const b = new EdgeBook(); b.recordBacktest(key, true, 5); b.recordOutcome(key, "paper", true, 0.95);
        const c = EdgeBook.fromJSON(JSON.parse(JSON.stringify(b.toJSON())));
        assert.equal(c.get(key).paper.n, 1);
        assert.equal(c.get(key).backtestPassed, true);
    });
});

describe("risk guard", () => {
    const L = PRESETS.balanced.limits;
    const T0 = Date.UTC(2026, 0, 1, 12);
    it("never raises stake after a loss", () => {
        const g = new RiskGuard(L, 1000, T0);
        const before = g.stake(1000, null, 0.95);
        g.onClose(-before, T0); g.onClose(-before, T0);
        assert.equal(g.stake(980, null, 0.95), before);
    });
    it("sizes up only with proven edge and respects the cap", () => {
        const g = new RiskGuard(L, 1000, T0);
        const none = g.stake(1000, null, 0.95);
        const proven = g.stake(1000, 0.7, 0.95);
        assert.ok(proven > none);
        assert.ok(proven <= 1000 * (L.maxStakePct / 100) + 1e-9);
        assert.equal(g.stake(1000, 0.4, 0.95), none); // lower bound below break-even => minimum stake
    });
    it("stops for the day at the daily loss limit and resumes next UTC day", () => {
        const g = new RiskGuard(L, 1000, T0);
        assert.equal(g.check(T0, 969).ok, false);
        assert.equal(g.check(T0 + 86_400_000, 969).ok, true);
    });
    it("pauses after a loss streak", () => {
        const g = new RiskGuard(L, 1000, T0);
        for (let i = 0; i < L.maxConsecutiveLosses; i++) g.onClose(-1, T0);
        assert.equal(g.check(T0 + 60_000, 996).ok, false);
        assert.equal(g.check(T0 + (L.pauseMinutesAfterStreak + 1) * 60_000, 996).ok, true);
    });
    it("max drawdown is a permanent halt", () => {
        const g = new RiskGuard(L, 1000, T0);
        assert.equal(g.check(T0, 890).ok, false);
        assert.equal(g.check(T0 + 5 * 86_400_000, 1000).ok, false);
    });
    it("restores from a snapshot (server-side persistence)", () => {
        const g = new RiskGuard(L, 1000, T0); g.onOpen(T0);
        const h = new RiskGuard(L, 1000, T0, JSON.parse(JSON.stringify(g.snapshot())));
        assert.equal(h.snapshot().dayTrades, 1);
    });
});

describe("decide()", () => {
    const T0 = Date.UTC(2026, 0, 1, 12);
    const base = () => ({ edgeBook: new EdgeBook(), risk: new RiskGuard(PRESETS.balanced.limits, 1000, T0), balance: 1000, horizonTicks: 5, payoutRatio: 0.95, now: T0, symbol: "R_100" });
    const trending = series(21, 3000, 0.2);
    const firstSetup = () => {
        for (let i = 120; i < trending.length; i++) {
            const d = decide({ ...base(), prices: trending.slice(0, i + 1), mode: "paper" });
            if (d.action === "TRADE") return i;
        }
        return -1;
    };
    it("waits when there is too little data", () => {
        const d = decide({ ...base(), prices: trending.slice(0, 30), mode: "paper" });
        assert.equal(d.action, "WAIT");
    });
    it("paper mode can trade an unproven strategy to gather evidence", () => assert.ok(firstSetup() > 0));
    it("live mode refuses the same setup until the strategy is proven", () => {
        const i = firstSetup();
        const live = decide({ ...base(), prices: trending.slice(0, i + 1), mode: "live" });
        assert.equal(live.action, "WAIT");
        assert.ok(live.checks.some((c) => c.name === "Evidence" && !c.pass));
    });
    it("live mode trades once the strategy is proven, with an explainable checklist", () => {
        const i = firstSetup();
        const paper = decide({ ...base(), prices: trending.slice(0, i + 1), mode: "paper" });
        const b = base();
        const key = edgeKey("R_100", paper.strategyId!, 5);
        b.edgeBook.recordBacktest(key, true, 1);
        for (let k = 0; k < 150; k++) b.edgeBook.recordOutcome(key, "paper", k % 10 < 7, 0.95);
        const live = decide({ ...b, prices: trending.slice(0, i + 1), mode: "live" });
        assert.equal(live.action, "TRADE");
        assert.ok(live.stake! >= 0.35 && live.checks.every((c) => c.pass));
    });
    it("refuses a thin payout", () => {
        const d = decide({ ...base(), prices: trending.slice(0, 400), mode: "paper", payoutRatio: 0.5 });
        assert.equal(d.action, "WAIT");
    });
});
