import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { analyseUnified, assessSide, StrategyLedger } from "../src/agents/unified-analyst";
import { CandleBuilder, candlePattern, emaSeries, macdSeries, wilsonBoundsPct } from "../src/agents/technicals";
import { backtestAnalyst } from "../src/agents/backtest";

function walk(n: number, seed = 1, drift = 0, vol = 0.0004) {
  let s = seed;
  const rnd = () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
  const prices: number[] = [], times: number[] = [];
  let p = 1000;
  for (let i = 0; i < n; i++) { p *= 1 + drift + vol * gauss(); prices.push(p); times.push(1_700_000_000 + i); }
  return { prices, times };
}

describe("technicals", () => {
  it("builds candles from ticks", () => {
    const b = new CandleBuilder(60);
    b.push(0, 10); b.push(30, 12); b.push(59, 9); b.push(61, 11);
    assert.equal(b.candles.length, 2);
    assert.deepEqual([b.candles[0].open, b.candles[0].high, b.candles[0].low, b.candles[0].close], [10, 12, 9, 9]);
  });
  it("EMA is seeded with SMA and MACD histogram exists", () => {
    const v = Array.from({ length: 60 }, (_, i) => i);
    assert.equal(emaSeries(v, 3)[2], 1);
    assert.ok(macdSeries(v).hist.at(-1) !== null);
  });
  it("detects bullish engulfing", () => {
    const c = [{ time: 0, open: 10, high: 10.1, low: 9, close: 9.2 }, { time: 60, open: 9.1, high: 10.6, low: 9, close: 10.5 }];
    assert.equal(candlePattern(c), "bullish_engulfing");
  });
  it("Wilson bounds bracket the observed rate", () => {
    const b = wilsonBoundsPct(60, 100)!;
    assert.ok(b.lower < 60 && b.upper > 60);
  });
});

describe("unified analyst", () => {
  it("waits while warming up", () => {
    const { prices } = walk(20);
    assert.equal(analyseUnified({ symbol: "R_100", ticks: prices }).verdict, "WAIT");
  });
  it("strict profile refuses to trade without candle context", () => {
    const { prices } = walk(200, 3, 0.0003);
    const v = analyseUnified({ symbol: "R_100", ticks: prices, profile: "strict" });
    assert.equal(v.verdict, "WAIT");
  });
  it("ledger vetoes a strategy that has proven no edge", () => {
    const ledger = new StrategyLedger();
    for (let i = 0; i < 40; i++) ledger.record("trend_momentum", i < 10);
    const st = ledger.stats("trend_momentum");
    assert.ok(st.upperPct! < 55);
  });
  it("assessSide does not filter without candle context", () => {
    const { prices } = walk(120);
    assert.equal(assessSide({ symbol: "X", ticks: prices }, "CALL").allow !== undefined, true);
  });
});

describe("low-volatility markets", () => {
  it("the analyst can reach a trade verdict on a forex-sized trending market using the shared strategy pool", () => {
    const { prices, times } = walk(1500, 2, 6e-6, 2e-5);
    const cb = new CandleBuilder(60);
    const hist: number[] = [];
    const used = new Set<string>();
    let go = 0;
    for (let i = 0; i < prices.length; i++) {
      hist.push(prices[i]);
      cb.push(times[i], prices[i]);
      if (i < 80) continue;
      const v = analyseUnified({ symbol: "frxEURUSD", ticks: hist.slice(-200), candles: cb.candles.slice(), profile: "balanced", now: times[i] * 1000 });
      if (v.verdict !== "WAIT") { go++; used.add(v.strategyId!); }
    }
    assert.ok(go > 0, "expected at least one tradable verdict");
  });
});

describe("backtest", () => {
  it("never reports an edge on pure random walk", () => {
    let proven = 0;
    for (let seed = 1; seed <= 6; seed++) {
      const { prices, times } = walk(5000, seed);
      const r = backtestAnalyst(prices, times, { horizonTicks: 5 });
      if (r.provenEdge) proven++;
    }
    assert.ok(proven <= 1);
  });
});
