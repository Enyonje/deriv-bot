/**
 * Edge Report: does any strategy beat break-even on YOUR data?
 *
 *   npx tsx scripts/edge-report.ts ticks.csv --payout 1.95 --horizon 5
 *   npx tsx scripts/edge-report.ts --simulate            # fair random walk (expect: no edge)
 *
 * CSV: one price per line, or "epoch,price". Export from Deriv `ticks_history` (style: ticks).
 * --payout is total return on a 1.00 stake from a real proposal quote (1.95 => 95% profit).
 */
import { readFileSync } from "node:fs";
import { backtestAll } from "../src/core";

const args = process.argv.slice(2);
const flag = (n: string, d: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const file = args.find((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));

function simulate(n: number): number[] {
    let s = 12345; const r = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
    const o: number[] = []; let p = 1000;
    for (let i = 0; i < n; i++) { p *= 1 + 0.0004 * Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r()); o.push(p); }
    return o;
}

let prices: number[];
if (args.includes("--simulate") || !file) prices = simulate(30000);
else prices = readFileSync(file, "utf8").split(/\r?\n/).map((l) => Number(l.split(",").pop())).filter((x) => Number.isFinite(x) && x > 0);

const payout = Number(flag("payout", "1.95"));
const horizon = Number(flag("horizon", "5"));
const reports = backtestAll(prices, { horizonTicks: horizon, payoutRatio: payout - 1 });
const pct = (x: number | null) => (x === null ? "  n/a" : `${(x * 100).toFixed(1)}%`.padStart(6));

console.log(`\nEDGE REPORT  ${prices.length} ticks | ${horizon}-tick contracts | payout ${payout.toFixed(2)}x | break-even ${(reports[0].breakeven * 100).toFixed(1)}%`);
console.log(`Pass bar: out-of-sample win-rate lower bound at ${(reports[0].adjustedConfidence * 100).toFixed(2)}% confidence (multiple-testing adjusted)\n`);
console.log("strategy            IS n   IS win | OOS n  OOS win  OOS low  EV/stake  maxDD(u) | verdict");
for (const r of reports) {
    const a = r.inSample, b = r.outOfSample;
    console.log(
        `${r.strategyId.padEnd(18)} ${String(a.tally.n).padStart(5)} ${pct(a.winRate)} | ${String(b.tally.n).padStart(5)}  ${pct(b.winRate)}  ${pct(b.lower)}  ${b.expectancyPerStake === null ? "  n/a" : b.expectancyPerStake.toFixed(3).padStart(7)}  ${b.maxDrawdownUnits.toFixed(1).padStart(7)} | ${r.passes ? "EDGE" : "no edge"}`,
    );
}
const winners = reports.filter((r) => r.passes);
console.log(winners.length ? `\n${winners.length} strategy(ies) cleared the bar. Next step: paper-trade them forward before any real money.` : "\nNo strategy cleared the bar on this data. The correct action is to NOT trade it with real money.");
