"use client";

import { useMemo, useState } from "react";
import { rankRows, rowsToCsv, scanConfidenceNote, strategyById, summarize, type ScanRow, type ScanSort } from "../core";
import type { ScanState } from "../strategy/marketScan";
import { useActiveSymbols } from "../hooks/useActiveSymbols";
import type { useDerivWebSocket } from "../hooks/useDerivWebSocket";
import { useMarketScan } from "../hooks/useMarketScan";

type Ws = ReturnType<typeof useDerivWebSocket>;

interface Props {
    ws: Ws;
    /** Called when the trader wants to practice a market the scan found. */
    onPractice: (symbol: string, horizonTicks: number) => void;
}

const HORIZONS = [3, 5, 7, 10] as const;
const DEPTHS = [
    { id: "quick", label: "Quick", ticks: 6_000, hint: "about 3 hours of ticks" },
    { id: "standard", label: "Standard", ticks: 16_000, hint: "about 9 hours" },
    { id: "deep", label: "Deep", ticks: 40_000, hint: "about 22 hours, slowest and most reliable" },
] as const;

const pct = (x: number | null | undefined, d = 1) => (x === null || x === undefined ? "–" : `${(x * 100).toFixed(d)}%`);

const STATUS_LABEL: Record<ScanRow["status"], string> = {
    ok: "Tested",
    no_tick_contract: "No tick contracts",
    closed: "Closed now",
    no_data: "Too little data",
    error: "Error",
    cancelled: "Cancelled",
};

const chip = (on: boolean) =>
    `rounded-md border px-3 py-1.5 text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-not-allowed disabled:opacity-50 ${on ? "border-blue-500 bg-blue-500/15 text-blue-100" : "border-slate-700 text-slate-300 hover:border-slate-500"}`;

function ResultRow({ r, onPractice }: { r: ScanRow; onPractice: Props["onPractice"] }) {
    const best = r.best;
    const oos = best?.outOfSample;
    const label = best ? strategyById(best.strategyId)?.label ?? best.strategyId : "–";
    return (
        <tr className="border-t border-slate-800 align-top">
            <td className="px-3 py-2.5">
                <p className="font-medium text-slate-100">{r.name}</p>
                <p className="text-xs text-slate-500">{r.symbol} · {r.horizonTicks}-tick</p>
            </td>
            <td className="px-3 py-2.5 text-slate-200">{pct(r.payoutRatio, 0)}</td>
            <td className="px-3 py-2.5 text-slate-200">{pct(r.breakeven)}</td>
            <td className="px-3 py-2.5 text-slate-300">{label}</td>
            <td className="px-3 py-2.5 text-slate-300">{oos?.tally.n ?? "–"}</td>
            <td className="px-3 py-2.5 text-slate-300">{pct(oos?.winRate)}</td>
            <td className="px-3 py-2.5 text-slate-300">{pct(oos?.lower)}</td>
            <td className="px-3 py-2.5">
                {r.candidate ? (
                    <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-300">Candidate</span>
                ) : (
                    <span className="rounded-full border border-slate-600 bg-slate-800 px-2 py-0.5 text-xs text-slate-300">No edge found</span>
                )}
            </td>
            <td className="px-3 py-2.5 text-right">
                <button
                    type="button"
                    onClick={() => onPractice(r.symbol, r.horizonTicks)}
                    className={`rounded-md px-3 py-1.5 text-xs font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${r.candidate ? "bg-blue-600 text-white hover:bg-blue-700" : "border border-slate-700 text-slate-300 hover:border-slate-500"}`}
                >
                    Practice this
                </button>
            </td>
        </tr>
    );
}

export function ScanResults({ s, running, savedAt, onPractice }: { s: ScanState; running: boolean; savedAt: number | null; onPractice: Props["onPractice"] }) {
    const [sort, setSort] = useState<ScanSort>("evidence");
    const ranked = useMemo(() => rankRows(s.rows, sort), [s.rows, sort]);
    const usable = ranked.filter((r) => r.status === "ok");
    const unavailable = ranked.filter((r) => r.status !== "ok");
    const summary = useMemo(() => summarize(s.rows), [s.rows]);

    function download() {
        const url = URL.createObjectURL(new Blob([rowsToCsv(ranked)], { type: "text/csv" }));
        const a = document.createElement("a");
        a.href = url;
        a.download = `market-scan-${new Date().toISOString().slice(0, 10)}.csv`;
        a.click();
        URL.revokeObjectURL(url);
    }

    return (
        <>
                            <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-4 text-sm">
                                <p className="font-semibold text-slate-100">
                                    {summary.usable} of {summary.markets} markets can be tested · {summary.candidates} candidate{summary.candidates === 1 ? "" : "s"}
                                    {summary.bestPayout && <> · best payout {summary.bestPayout.symbol} at {pct(summary.bestPayout.payoutRatio, 0)}</>}
                                </p>
                                <p className="mt-1 text-xs text-slate-400">
                                    {s.plannedTests > 0 && scanConfidenceNote(s.plannedTests)}{" "}
                                    {!running && savedAt && s.finishedAt === null && `Saved ${new Date(savedAt).toLocaleString()}.`}
                                </p>
                                {!running && summary.candidates === 0 && (
                                    <p className="mt-2 text-xs text-amber-200">
                                        No market passed. That is the expected result on random markets and it protects you: the table below still shows where the break-even bar is lowest.
                                    </p>
                                )}
                                {summary.candidates > 0 && (
                                    <p className="mt-2 text-xs text-emerald-200">
                                        A candidate is a shortlist entry, not a profit signal. Press &quot;Practice this&quot; and let it earn 100+ forward trades before any real money.
                                    </p>
                                )}
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex gap-2" role="group" aria-label="Sort results">
                                    <button type="button" aria-pressed={sort === "evidence"} onClick={() => setSort("evidence")} className={chip(sort === "evidence")}>Best evidence</button>
                                    <button type="button" aria-pressed={sort === "payout"} onClick={() => setSort("payout")} className={chip(sort === "payout")}>Best payout</button>
                                </div>
                                <button type="button" onClick={download} className="rounded-md border border-slate-700 px-3 py-1.5 text-sm text-slate-300 hover:border-slate-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
                                    Download CSV
                                </button>
                            </div>

                            {usable.length > 0 && (
                                <div className="overflow-x-auto rounded-lg border border-slate-800">
                                    <table className="w-full min-w-[760px] text-left text-sm">
                                        <caption className="sr-only">Scan results, sorted by {sort === "evidence" ? "evidence" : "payout"}</caption>
                                        <thead className="bg-slate-950/60 text-xs text-slate-400">
                                            <tr>
                                                <th scope="col" className="px-3 py-2 font-medium">Market</th>
                                                <th scope="col" className="px-3 py-2 font-medium">Payout</th>
                                                <th scope="col" className="px-3 py-2 font-medium">Must win</th>
                                                <th scope="col" className="px-3 py-2 font-medium">Best strategy</th>
                                                <th scope="col" className="px-3 py-2 font-medium">Test trades</th>
                                                <th scope="col" className="px-3 py-2 font-medium">Win rate</th>
                                                <th scope="col" className="px-3 py-2 font-medium">Lower bound</th>
                                                <th scope="col" className="px-3 py-2 font-medium">Result</th>
                                                <th scope="col" className="px-3 py-2"><span className="sr-only">Action</span></th>
                                            </tr>
                                        </thead>
                                        <tbody>{usable.map((r) => <ResultRow key={`${r.symbol}:${r.horizonTicks}`} r={r} onPractice={onPractice} />)}</tbody>
                                    </table>
                                </div>
                            )}

                            {unavailable.length > 0 && (
                                <details className="rounded-lg border border-slate-800 p-3 text-sm">
                                    <summary className="cursor-pointer text-slate-300">{unavailable.length} not tested</summary>
                                    <ul className="mt-2 space-y-1 text-xs text-slate-400">
                                        {unavailable.map((r) => (
                                            <li key={`${r.symbol}:${r.horizonTicks}`}>
                                                <span className="font-medium text-slate-300">{r.name}</span> ({r.horizonTicks}-tick): {STATUS_LABEL[r.status]}. {r.note}
                                            </li>
                                        ))}
                                    </ul>
                                </details>
                            )}
        </>
    );
}

export default function MarketScannerPanel({ ws, onPractice }: Props) {
    const markets = useActiveSymbols({ status: ws.status, currentSymbol: ws.symbol, send: ws.send, addMessageListener: ws.addMessageListener });
    const scan = useMarketScan({ status: ws.status, currency: ws.balance?.currency ?? null, send: ws.send, addMessageListener: ws.addMessageListener });

    const [excluded, setExcluded] = useState<Set<string>>(new Set());
    const [horizons, setHorizons] = useState<Set<number>>(new Set([5]));
    const [depthId, setDepthId] = useState<(typeof DEPTHS)[number]["id"]>("standard");
    const [errors, setErrors] = useState<string[]>([]);

    const s = scan.state;
    const running = s.phase === "running";
    const connected = ws.status === "connected";

    const targets = useMemo(
        () => markets.groups.filter((g) => !excluded.has(g.market)).flatMap((g) => g.items.map((i) => ({ symbol: i.symbol, name: i.name, market: g.market }))),
        [markets.groups, excluded],
    );

    const depth = DEPTHS.find((d) => d.id === depthId)!;
    const pctDone = s.totalMarkets ? Math.round((s.finishedMarkets / s.totalMarkets) * 100) : 0;

    function toggle<T>(set: Set<T>, v: T, apply: (n: Set<T>) => void) {
        const n = new Set(set);
        if (n.has(v)) n.delete(v); else n.add(v);
        apply(n);
    }

    function run() {
        setErrors(scan.start({ targets, horizons: [...horizons].sort((a, b) => a - b), depthTicks: depth.ticks }));
    }

    return (
        <section aria-labelledby="scanner-title" className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
            <h2 id="scanner-title" className="text-xl font-bold text-white">Market scanner</h2>
            <p className="mt-1 max-w-2xl text-sm text-slate-400">
                Checks every market&apos;s real payout, then backtests each strategy on its recent ticks. Break-even depends on the payout, so the cheapest market is the easiest to beat, but only evidence says whether it can be beaten.
            </p>

            <div className="mt-5 space-y-5">
                <fieldset disabled={running}>
                    <legend className="text-sm font-semibold text-slate-200">Markets to scan</legend>
                    <div className="mt-2 flex flex-wrap gap-2">
                        {markets.groups.length === 0 && <p className="text-sm text-slate-500">{markets.loading ? "Loading markets…" : markets.error ?? "Connect to Deriv to load markets."}</p>}
                        {markets.groups.map((g) => {
                            const on = !excluded.has(g.market);
                            return (
                                <button key={g.market} type="button" aria-pressed={on} onClick={() => toggle(excluded, g.market, setExcluded)} className={chip(on)}>
                                    {g.label} <span className="text-xs text-slate-400">({g.items.length})</span>
                                </button>
                            );
                        })}
                    </div>
                    <p className="mt-2 text-xs text-slate-500">Markets with no tick contracts or that are closed are skipped after two quick requests.</p>
                </fieldset>

                <div className="grid gap-5 sm:grid-cols-2">
                    <fieldset disabled={running}>
                        <legend className="text-sm font-semibold text-slate-200">Contract length (ticks)</legend>
                        <div className="mt-2 flex flex-wrap gap-2">
                            {HORIZONS.map((h) => (
                                <button key={h} type="button" aria-pressed={horizons.has(h)} onClick={() => toggle(horizons, h, setHorizons)} className={chip(horizons.has(h))}>{h}</button>
                            ))}
                        </div>
                    </fieldset>
                    <fieldset disabled={running}>
                        <legend className="text-sm font-semibold text-slate-200">History depth</legend>
                        <div className="mt-2 flex flex-wrap gap-2">
                            {DEPTHS.map((d) => (
                                <button key={d.id} type="button" aria-pressed={depthId === d.id} onClick={() => setDepthId(d.id)} className={chip(depthId === d.id)}>{d.label}</button>
                            ))}
                        </div>
                        <p className="mt-2 text-xs text-slate-500">{depth.ticks.toLocaleString()} ticks per market, {depth.hint}.</p>
                    </fieldset>
                </div>

                <p className="text-xs text-slate-400">
                    Testing more markets and lengths raises the proof bar for each one (up to {targets.length * horizons.size * 3} tests here), so a pass is rarer and more meaningful.
                </p>

                {errors.length > 0 && (
                    <ul role="alert" className="list-disc rounded-lg border border-red-500/30 bg-red-500/10 p-3 pl-7 text-sm text-red-200">
                        {errors.map((e) => <li key={e}>{e}</li>)}
                    </ul>
                )}

                {running ? (
                    <button type="button" onClick={scan.cancel} className="w-full rounded-lg bg-slate-700 p-3 font-semibold text-slate-100 transition-colors hover:bg-slate-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-400">
                        Cancel scan
                    </button>
                ) : (
                    <button
                        type="button"
                        onClick={run}
                        disabled={!connected || targets.length === 0}
                        className="w-full rounded-lg bg-blue-600 p-3 font-semibold text-white transition-colors hover:bg-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-500"
                    >
                        {!connected ? "Connect the gateway first" : `Scan ${targets.length} markets`}
                    </button>
                )}
            </div>

            {(running || s.rows.length > 0) && (
                <div className="mt-6 space-y-5">
                    {running && (
                        <div>
                            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800" role="progressbar" aria-label="Scan progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pctDone}>
                                <div className="h-full bg-blue-500 transition-all" style={{ width: `${pctDone}%` }} />
                            </div>
                            <p className="mt-2 text-xs text-slate-400" aria-live="polite">
                                {s.finishedMarkets}/{s.totalMarkets} markets · now checking {s.active.slice(0, 3).join(", ") || "…"} · {s.message}
                            </p>
                        </div>
                    )}

                    {s.rows.length > 0 && <ScanResults s={s} running={running} savedAt={scan.savedAt} onPractice={onPractice} />}
                </div>
            )}
        </section>
    );
}
