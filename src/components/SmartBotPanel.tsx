"use client";

import { useEffect, useState } from "react";
import { PRESETS, MIN_PAPER_TRADES, type Mode, type PresetId } from "../core";
import { useCoreBot } from "../hooks/useCoreBot";
import type { useDerivWebSocket } from "../hooks/useDerivWebSocket";
import type { CoreEdgeRow } from "../strategy/coreEngine";

type Ws = ReturnType<typeof useDerivWebSocket>;

interface Props {
    ws: Ws;
    accountType: "demo" | "real";
    accountId: string;
    symbol: string;
    /** Gateway connected (enough for practice mode). */
    connected: boolean;
    /** Real account without the acknowledgement ticked: blocks live mode only. */
    liveBlocked: boolean;
    /** Contract length chosen elsewhere (e.g. by the market scanner). Defaults to the preset's. */
    horizonTicks?: number;
    onRunningChange?: (running: boolean) => void;
}

const STATUS_STYLE: Record<CoreEdgeRow["status"], { label: string; cls: string }> = {
    unproven: { label: "Unproven", cls: "bg-slate-700/60 text-slate-300 border-slate-600" },
    proving: { label: "Proving", cls: "bg-amber-500/10 text-amber-300 border-amber-500/30" },
    proven: { label: "Proven", cls: "bg-emerald-500/10 text-emerald-300 border-emerald-500/30" },
    retired: { label: "Retired", cls: "bg-red-500/10 text-red-300 border-red-500/30" },
};

const pct = (x: number | null, d = 1) => (x === null ? "–" : `${x.toFixed(d)}%`);
const money = (x: number, cur: string) => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(2)} ${cur}`;

function ProofRow({ e }: { e: CoreEdgeRow }) {
    const st = STATUS_STYLE[e.status];
    const progress = Math.min(100, (e.n / MIN_PAPER_TRADES) * 100);
    return (
        <li className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                    <p className="text-sm font-semibold text-slate-100">{e.label}</p>
                    <p className="text-xs text-slate-400">{e.description}</p>
                </div>
                <div className="flex items-center gap-2 text-xs">
                    <span className={`rounded-full border px-2 py-0.5 ${e.backtest === "passed" ? "border-emerald-500/30 text-emerald-300" : e.backtest === "failed" ? "border-slate-600 text-slate-400" : "border-slate-700 text-slate-500"}`}>
                        {e.backtest === "passed" ? "Backtest passed" : e.backtest === "failed" ? "Backtest: no edge" : "Backtest pending"}
                    </span>
                    <span className={`rounded-full border px-2 py-0.5 font-medium ${st.cls}`}>{st.label}</span>
                </div>
            </div>
            <div className="mt-3">
                <div
                    className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800"
                    role="progressbar"
                    aria-label={`${e.label}: ${e.n} of ${MIN_PAPER_TRADES} forward trades`}
                    aria-valuemin={0}
                    aria-valuemax={MIN_PAPER_TRADES}
                    aria-valuenow={Math.min(e.n, MIN_PAPER_TRADES)}
                >
                    <div className={`h-full ${e.status === "proven" ? "bg-emerald-500" : e.status === "retired" ? "bg-red-500" : "bg-blue-500"}`} style={{ width: `${progress}%` }} />
                </div>
                <p className="mt-1.5 text-xs text-slate-400">
                    {e.n}/{MIN_PAPER_TRADES} forward trades · win rate {pct(e.winRatePct)} · lower bound {pct(e.lowerPct)} · must beat {pct(e.breakevenPct)}
                </p>
            </div>
        </li>
    );
}

export default function SmartBotPanel({ ws, accountType, accountId, symbol, connected, liveBlocked, horizonTicks, onRunningChange }: Props) {
    const [mode, setMode] = useState<Mode>("paper");
    const [presetId, setPresetId] = useState<PresetId>("balanced");
    const [errors, setErrors] = useState<string[]>([]);

    const currency = ws.balance?.currency ?? null;
    const bot = useCoreBot({
        status: ws.status,
        currency,
        symbol,
        accountKey: accountId,
        balance: ws.balance?.amount ?? null,
        send: ws.send,
        addMessageListener: ws.addMessageListener,
        log: ws.log,
    });

    const snap = bot.snapshot;
    const core = snap.core;
    const running = snap.phase !== "stopped" && snap.phase !== "halted";
    const halted = snap.phase === "halted";
    const cur = currency ?? "";

    useEffect(() => {
        onRunningChange?.(running);
    }, [running, onRunningChange]);

    // The bot trades one market per session. If the page switches the streamed market, stop instead of idling silently.
    const abort = bot.abort;
    const botSymbol = core?.symbol;
    useEffect(() => {
        if (running && botSymbol && botSymbol !== symbol) {
            abort(`You switched the market to ${symbol}, so the bot stopped. It trades one market per session. Press Start to test and trade ${symbol}.`);
        }
    }, [running, botSymbol, symbol, abort]);

    const liveLocked = mode === "live" && liveBlocked;
    const canStart = connected && !running && !liveLocked;

    function handleStart() {
        setErrors(bot.start(mode, presetId, horizonTicks));
    }

    const preset = PRESETS[presetId];
    const horizon = horizonTicks ?? preset.horizonTicks;
    const settled = snap.trades.filter((t) => t.result === "won" || t.result === "lost");

    return (
        <section aria-labelledby="smart-bot-title" className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h2 id="smart-bot-title" className="text-xl font-bold text-white">Smart bot</h2>
                    <p className="mt-1 max-w-xl text-sm text-slate-400">
                        It trades only when a strategy has proven it beats the payout&apos;s break-even, and it explains every decision.
                    </p>
                </div>
                <span
                    className={`rounded-full border px-3 py-1 text-xs font-semibold ${halted ? "border-red-500/40 bg-red-500/10 text-red-300" : running ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300" : "border-slate-700 bg-slate-800 text-slate-300"}`}
                    role="status"
                >
                    {halted ? "Stopped for safety" : running ? (core?.mode === "live" ? "Running live" : "Running practice") : "Not running"}
                </span>
            </div>

            {!running && (
                <div className="mt-5 space-y-5">
                    <fieldset>
                        <legend className="text-sm font-semibold text-slate-200">Mode</legend>
                        <div className="mt-2 grid grid-cols-2 gap-2">
                            {([
                                ["paper", "Practice", "Virtual money at real quotes. Builds the proof. Start here."],
                                ["live", "Live", accountType === "real" ? "Real money. Only proven strategies can trade." : "Demo account money. Only proven strategies can trade."],
                            ] as const).map(([id, title, body]) => (
                                <label key={id} className={`cursor-pointer rounded-xl border p-3 text-sm transition-colors focus-within:ring-2 focus-within:ring-blue-500 ${mode === id ? "border-blue-500 bg-blue-500/10" : "border-slate-700 hover:border-slate-500"}`}>
                                    <input type="radio" name="smart-mode" className="sr-only" checked={mode === id} onChange={() => setMode(id)} />
                                    <span className="block font-semibold text-slate-100">{title}</span>
                                    <span className="mt-1 block text-xs text-slate-400">{body}</span>
                                </label>
                            ))}
                        </div>
                    </fieldset>

                    <fieldset>
                        <legend className="text-sm font-semibold text-slate-200">Risk style</legend>
                        <div className="mt-2 grid gap-2 sm:grid-cols-3">
                            {(Object.values(PRESETS)).map((p) => (
                                <label key={p.id} className={`cursor-pointer rounded-xl border p-3 text-sm transition-colors focus-within:ring-2 focus-within:ring-blue-500 ${presetId === p.id ? "border-blue-500 bg-blue-500/10" : "border-slate-700 hover:border-slate-500"}`}>
                                    <input type="radio" name="smart-preset" className="sr-only" checked={presetId === p.id} onChange={() => setPresetId(p.id)} />
                                    <span className="block font-semibold text-slate-100">{p.label}</span>
                                    <span className="mt-1 block text-xs text-slate-400">{p.tagline}</span>
                                    <span className="mt-2 block text-xs text-slate-300">
                                        Max {p.limits.maxStakePct}% per trade · stops at −{p.limits.maxDailyLossPct}% a day
                                    </span>
                                </label>
                            ))}
                        </div>
                    </fieldset>

                    <p className="text-xs leading-relaxed text-slate-400">
                        {preset.label}: {horizon}-tick contracts on {symbol}. Drawdown stop at −{preset.limits.maxDrawdownPct}% from peak, pause for {preset.limits.pauseMinutesAfterStreak} min after {preset.limits.maxConsecutiveLosses} losses in a row.
                        The stake never increases after a loss.
                    </p>

                    {core?.notice && <p role="status" className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-200">{core.notice}</p>}
                    {liveLocked && <p className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">Tick the real-money confirmation above to enable Live mode.</p>}
                    {errors.length > 0 && (
                        <ul role="alert" className="list-disc rounded-lg border border-red-500/30 bg-red-500/10 p-3 pl-7 text-sm text-red-200">
                            {errors.map((e) => <li key={e}>{e}</li>)}
                        </ul>
                    )}

                    <button
                        type="button"
                        onClick={handleStart}
                        disabled={!canStart}
                        className="w-full rounded-lg bg-blue-600 p-3 font-semibold text-white transition-colors hover:bg-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-500"
                    >
                        {!connected ? "Connect the gateway first" : mode === "paper" ? "Start practice" : "Start live trading"}
                    </button>
                </div>
            )}

            {halted && snap.haltReason && (
                <div role="alert" className="mt-5 rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-200">
                    <p className="font-semibold">The bot stopped itself.</p>
                    <p className="mt-1">{snap.haltReason}</p>
                    <button type="button" onClick={() => { bot.resetRisk(); setErrors([]); }} className="mt-3 rounded-md border border-red-400/40 px-3 py-1.5 text-xs font-semibold text-red-100 hover:bg-red-500/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400">
                        Clear saved risk limits for this account
                    </button>
                    <p className="mt-2 text-xs text-red-200/70">Only do this after you have reviewed what happened.</p>
                </div>
            )}

            {core && (running || halted || snap.trades.length > 0) && (
                <div className="mt-6 space-y-6">
                    <div>
                        <h3 className="text-sm font-semibold text-slate-200">Right now</h3>
                        <p className="mt-2 text-lg font-semibold leading-snug text-white" aria-live="polite">{core.headline}</p>
                        <p className="mt-1 text-xs text-slate-400">
                            {symbol} · {core.horizonTicks}-tick · payout {core.payoutRatioPct === null ? "reading…" : `${core.payoutRatioPct.toFixed(0)}% profit on a win`} · {core.regimeDetail}
                        </p>
                        {core.checks.length > 0 && (
                            <ul className="mt-3 space-y-1.5">
                                {core.checks.map((c) => (
                                    <li key={c.name} className="flex gap-2 text-sm">
                                        <span aria-hidden className={c.pass ? "text-emerald-400" : "text-red-400"}>{c.pass ? "✓" : "✕"}</span>
                                        <span className="sr-only">{c.pass ? "Passed:" : "Blocked:"}</span>
                                        <span><span className="font-medium text-slate-200">{c.name}.</span> <span className="text-slate-400">{c.detail}</span></span>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>

                    <div>
                        <h3 className="text-sm font-semibold text-slate-200">Proof, per strategy</h3>
                        <p className="mt-1 text-xs text-slate-400">
                            Live trading unlocks when a strategy passes a held-out backtest and then {MIN_PAPER_TRADES}+ forward trades with a win-rate lower bound above break-even. Tested on {core.historyTicks.toLocaleString()} ticks.
                        </p>
                        <ul className="mt-3 space-y-2">{core.edges.map((e) => <ProofRow key={e.strategyId} e={e} />)}</ul>
                        {core.mode === "live" && !core.edges.some((e) => e.status === "proven") && (
                            <p className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-200">
                                No strategy is proven yet, so live mode will not place trades. Run Practice mode to build evidence.
                            </p>
                        )}
                    </div>

                    <div>
                        <h3 className="text-sm font-semibold text-slate-200">This session</h3>
                        <dl className="mt-2 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
                            {[
                                ["Profit / loss", money(snap.stats.pnl, core.mode === "paper" ? "(virtual)" : cur)],
                                ["Trades", String(snap.stats.trades)],
                                ["Win rate", snap.stats.winRate === null ? "–" : `${(snap.stats.winRate * 100).toFixed(0)}%`],
                                [core.mode === "paper" ? "Practice balance" : "Balance", core.balance === null ? "–" : `${core.balance.toFixed(2)}${core.mode === "paper" ? "" : ` ${cur}`}`],
                            ].map(([k, v]) => (
                                <div key={k} className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                                    <dt className="text-xs text-slate-400">{k}</dt>
                                    <dd className="mt-1 font-semibold text-slate-100">{v}</dd>
                                </div>
                            ))}
                        </dl>
                        {running && (
                            <button type="button" onClick={bot.stop} className="mt-4 w-full rounded-lg bg-slate-700 p-3 font-semibold text-slate-100 transition-colors hover:bg-slate-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-400">
                                Stop (open trades will finish first)
                            </button>
                        )}
                        {settled.length > 0 && (
                            <ul className="mt-4 divide-y divide-slate-800 rounded-lg border border-slate-800 text-sm">
                                {settled.slice(-8).reverse().map((t) => (
                                    <li key={t.id} className="flex items-center justify-between gap-3 px-3 py-2">
                                        <span className="text-slate-300">
                                            {t.side === "CALL" ? "Higher" : "Lower"} · {t.strategyId ?? "–"}
                                        </span>
                                        <span className={t.result === "won" ? "font-semibold text-emerald-400" : "font-semibold text-red-400"}>
                                            {t.profit === null ? "–" : money(t.profit, "")}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>
                </div>
            )}
        </section>
    );
}
