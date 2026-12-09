"use client";

import type { BacktestResult } from "../agents/backtest";
import type { Profile, UnifiedVerdict } from "../agents/unified-analyst";
import { PROFILE_MIN_SCORE } from "../agents/unified-analyst";
import { PATTERN_LABEL } from "../agents/technicals";

interface Props {
    verdict: UnifiedVerdict;
    profile: Profile;
    onProfileChange: (p: Profile) => void;
    backtest: (BacktestResult & { symbol: string; profile: Profile; horizon: number }) | null;
    backtestRunning: boolean;
    backtestError: string | null;
    onBacktest: () => void;
    background: { wakeLock: boolean; alerts: NotificationPermission | "unsupported"; enableAlerts: () => void; running: boolean };
}

const pct = (v: number | null) => (v === null ? "-" : `${v.toFixed(0)}%`);

/** The one decision surface: analysis and strategy signals, merged, with the reasons shown. */
export default function AnalystCard({ verdict, profile, onProfileChange, backtest, backtestRunning, backtestError, onBacktest, background }: Props) {
    const go = verdict.verdict !== "WAIT";
    const ctx = verdict.context;
    const a = verdict.analysis;
    const tone = !go ? "border-slate-700 bg-slate-900" : verdict.verdict === "CALL" ? "border-emerald-500/40 bg-emerald-950/40" : "border-rose-500/40 bg-rose-950/40";

    return (
        <section aria-label="Analyst decision" className={`mb-5 rounded-xl border p-4 text-slate-100 ${tone}`}>
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <p className="text-[11px] font-bold uppercase tracking-widest text-cyan-300">Analyst + strategy, combined</p>
                    <p className="mt-1 text-2xl font-bold">
                        {go ? (verdict.verdict === "CALL" ? "▲ Higher" : "▼ Lower") : "● Wait"}
                        <span className="ml-2 text-sm font-medium text-slate-400">
                            {go ? `score ${verdict.score} / need ${verdict.minScore}` : verdict.symbol}
                        </span>
                    </p>
                </div>
                <div className="flex rounded-lg border border-slate-700 text-xs" role="group" aria-label="Selectivity">
                    {(["strict", "balanced"] as Profile[]).map((p) => (
                        <button
                            key={p}
                            type="button"
                            onClick={() => onProfileChange(p)}
                            aria-pressed={profile === p}
                            className={`px-3 py-1.5 capitalize first:rounded-l-lg last:rounded-r-lg ${profile === p ? "bg-cyan-500/20 text-cyan-200" : "text-slate-400 hover:text-slate-200"}`}
                        >
                            {p} ({PROFILE_MIN_SCORE[p]}+)
                        </button>
                    ))}
                </div>
            </div>

            <p className="mt-2 text-sm text-slate-300">{verdict.headline}</p>

            <div className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                {[
                    ["Regime", a.regime.replace("_", " ")],
                    ["RSI", a.rsi === null ? "-" : a.rsi.toFixed(1)],
                    ["1m trend", ctx.ready ? ctx.htf : `${ctx.candleCount}/50 candles`],
                    ["Pattern", ctx.pattern ? PATTERN_LABEL[ctx.pattern] : "none"],
                ].map(([k, v]) => (
                    <div key={k} className="rounded-lg border border-slate-800 bg-slate-950/70 p-2">
                        <p className="text-[10px] text-slate-500">{k}</p>
                        <p className="mt-0.5 font-semibold capitalize">{v}</p>
                    </div>
                ))}
            </div>

            {verdict.checks.length > 0 && (
                <ul className="mt-3 space-y-1 text-xs">
                    {verdict.checks.map((c) => (
                        <li key={c.name} className="flex gap-2">
                            <span className={c.pass ? "text-emerald-400" : c.hard ? "text-rose-400" : "text-amber-400"} aria-hidden>
                                {c.pass ? "✓" : "✕"}
                            </span>
                            <span>
                                <span className="font-semibold text-slate-200">{c.name}.</span> <span className="text-slate-400">{c.detail}</span>
                            </span>
                        </li>
                    ))}
                </ul>
            )}

            {verdict.evidence && verdict.evidence.n > 0 && (
                <p className="mt-3 text-xs text-slate-400">
                    Feedback loop: <span className="font-semibold text-slate-200">{verdict.strategyId?.replaceAll("_", " ")}</span> has won{" "}
                    {verdict.evidence.wins} of {verdict.evidence.n} recorded trades ({pct(verdict.evidence.winRatePct)}, cautious estimate {pct(verdict.evidence.lowerPct)}).
                </p>
            )}

            <div className="mt-4 rounded-lg border border-slate-800 bg-slate-950/70 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-slate-200">Does this reach 70% on this market?</p>
                    <button
                        type="button"
                        onClick={onBacktest}
                        disabled={backtestRunning}
                        className="rounded-md border border-cyan-500/40 px-3 py-1 text-xs font-semibold text-cyan-200 hover:bg-cyan-500/10 disabled:opacity-50"
                    >
                        {backtestRunning ? "Testing…" : "Test on last 5,000 ticks"}
                    </button>
                </div>
                {backtestError && <p className="mt-2 text-xs text-rose-300">{backtestError}</p>}
                {backtest && (
                    <div className="mt-2 text-xs text-slate-300">
                        {backtest.trades === 0 ? (
                            <p>
                                {backtest.symbol}: the {backtest.profile} analyst found no qualifying setups in {backtest.ticksUsed.toLocaleString()} ticks, so there is nothing to measure.
                            </p>
                        ) : (
                            <>
                                <p>
                                    {backtest.symbol}, {backtest.profile}, {backtest.horizon}-tick trades: <span className="font-semibold text-white">{backtest.wins}/{backtest.trades} won ({pct(backtest.winRatePct)})</span>. 95% range {pct(backtest.lowerPct)} to {pct(backtest.upperPct)}; break-even is about {backtest.breakevenPct}%.
                                </p>
                                <p className={`mt-1 font-semibold ${backtest.reaches70 ? "text-emerald-300" : backtest.provenEdge ? "text-cyan-300" : "text-amber-300"}`}>
                                    {backtest.reaches70
                                        ? "Cleared 70% with statistical confidence on this sample."
                                        : backtest.provenEdge
                                          ? "Shows an edge over break-even, but not 70%."
                                          : backtest.trades < 30
                                            ? "Too few trades to conclude anything yet."
                                            : "No proven edge over break-even on this sample."}
                                </p>
                            </>
                        )}
                        <p className="mt-1 text-[11px] text-slate-500">Past data only. Treat a good result as a hypothesis to confirm on a demo account.</p>
                    </div>
                )}
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-500">
                <span>Background: {background.running ? (background.wakeLock ? "screen kept awake" : "running (wake-lock unavailable)") : "starts with the bot"}</span>
                {background.alerts === "default" && (
                    <button type="button" onClick={background.enableAlerts} className="text-cyan-300 underline">
                        Enable alerts when this tab is hidden
                    </button>
                )}
                {background.alerts === "granted" && <span>Alerts on</span>}
                <span>Keep this tab open: closing it stops the bot.</span>
            </div>
        </section>
    );
}
