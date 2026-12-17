/**
 * Why a backtest that "wins" is not evidence.
 *
 * Generates fair random walks (no edge exists by construction), searches 280 strategy variants for the best one,
 * then checks that "winner" on brand-new random data. Run: npm run demo:overfit
 */
import { backtest, type Strategy } from "../src/core";

function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
function walk(seed: number, n: number): number[] {
    const r = rng(seed); const o: number[] = []; let p = 1000;
    for (let i = 0; i < n; i++) { p *= 1 + 0.0004 * Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r()); o.push(+p.toFixed(4)); }
    return o;
}

const LOOKBACKS = [3, 5, 8, 12, 20, 30, 50];
const THRESHOLDS = [0, 0.5, 1, 1.5, 2];
const DIRS = [1, -1] as const; // 1 = follow the move, -1 = fade it
const HORIZONS = [1, 3, 5, 10];

function variant(k: number, th: number, dir: 1 | -1): Strategy {
    return {
        id: `k${k}_th${th}_${dir === 1 ? "follow" : "fade"}`, label: "variant", description: "", regimes: ["trend_up", "trend_down", "range"], minHistory: 80,
        signal(p) {
            const move = p[p.length - 1] - p[p.length - 1 - k];
            let sd = 0;
            for (let i = p.length - 20; i < p.length; i++) sd += (p[i] - p[i - 1]) ** 2;
            sd = Math.sqrt(sd / 20) * Math.sqrt(k);
            if (sd === 0 || Math.abs(move) < th * sd) return null;
            const up = move > 0;
            return { side: (up ? dir === 1 : dir === -1) ? "CALL" : "PUT", reason: "variant" };
        },
    };
}

const PAYOUT = 0.92;
const variants: { s: Strategy; h: number }[] = [];
for (const k of LOOKBACKS) for (const th of THRESHOLDS) for (const d of DIRS) for (const h of HORIZONS) variants.push({ s: variant(k, th, d), h });
console.log(`Searching ${variants.length} strategy variants on fair random walks (true win rate is 50% by construction).`);
console.log(`Break-even at a ${(PAYOUT * 100).toFixed(0)}% payout is ${(100 / (1 + PAYOUT)).toFixed(1)}%.\n`);

let naiveInSamplePasses = 0, corrected = 0;
const picks: { is: number; oos: number }[] = [];
for (const seed of [11, 12, 13]) {
    const data = walk(seed, 20_000);
    let best: { name: string; isWin: number; oosWin: number; oosN: number } | null = null;
    for (const { s, h } of variants) {
        // "naive": a single-test 95% bar, i.e. what most bot sellers use
        const naive = backtest(s, data, { horizonTicks: h, payoutRatio: PAYOUT, candidatesTested: 1, minOosTrades: 100 });
        if (naive.inSample.lower !== null && naive.inSample.lower > naive.breakeven && naive.inSample.tally.n >= 100) naiveInSamplePasses++;
        const rep = backtest(s, data, { horizonTicks: h, payoutRatio: PAYOUT, candidatesTested: variants.length, minOosTrades: 100 });
        if (rep.passes) corrected++;
        const isWin = naive.inSample.winRate ?? 0;
        if (naive.inSample.tally.n >= 150 && (!best || isWin > best.isWin)) best = { name: `${s.id} h${h}`, isWin, oosWin: naive.outOfSample.winRate ?? 0, oosN: naive.outOfSample.tally.n };
    }
    // validate the "winner" on completely fresh random data
    const fresh = walk(seed + 1000, 20_000);
    const [k, th, dir, h] = (() => { const m = best!.name.match(/k(\d+)_th([\d.]+)_(follow|fade) h(\d+)/)!; return [Number(m[1]), Number(m[2]), m[3] === "follow" ? 1 : -1, Number(m[4])] as const; })();
    const f = backtest(variant(k, th, dir as 1 | -1), fresh, { horizonTicks: h, payoutRatio: PAYOUT, oosFraction: 0.01, candidatesTested: 1, minOosTrades: 1 });
    const freshAll = f.inSample;
    picks.push({ is: best!.isWin, oos: freshAll.winRate ?? 0 });
    console.log(`seed ${seed}: best-looking variant ${best!.name}\n   backtest win rate ${(best!.isWin * 100).toFixed(1)}%  ->  on fresh data ${(100 * (freshAll.winRate ?? 0)).toFixed(1)}% over ${freshAll.tally.n} trades`);
}
const avg = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
console.log(`\nAverage: the winners "won" ${(avg(picks.map((p) => p.is)) * 100).toFixed(1)}% in the backtest, then ${(avg(picks.map((p) => p.oos)) * 100).toFixed(1)}% on fresh data.`);
console.log(`Naive single-test bar: ${naiveInSamplePasses} in-sample "passes" across ${variants.length * 3} tests on pure noise.`);
console.log(`Passes with the correct multiple-testing bar (what the app uses): ${corrected}.`);
const need = (z: number, p: number, d: number) => Math.ceil((z * z * p * (1 - p)) / (d * d));
console.log(`\nEven a REAL 1-point edge over break-even needs about ${need(1.645 + 0.84, 0.52, 0.01).toLocaleString()} trades to confirm, and earns ~1 cent per $1 staked.`);
