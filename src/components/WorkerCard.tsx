"use client";

import { useState } from "react";
import type { WorkerStatus } from "../lib/workerTypes";

interface Props {
    status: WorkerStatus;
    loaded: boolean;
    busy: boolean;
    error: string | null;
    active: boolean;
    /** Why the start button is disabled, or null when it can be used. */
    startBlockedReason: string | null;
    onStart: () => void;
    onStop: () => void;
}

const money = (n: number) => `${n < 0 ? "-" : ""}${Math.abs(n).toFixed(2)}`;

/** Start, stop and watch the server-side bot that keeps trading when the browser is closed. */
export default function WorkerCard({ status, loaded, busy, error, active, startBlockedReason, onStart, onStop }: Props) {
    const [showLogs, setShowLogs] = useState(false);

    let badge = { text: "Checking…", cls: "bg-slate-100 text-slate-600" };
    if (loaded) {
        if (!status.configured) badge = { text: "Not set up", cls: "bg-slate-100 text-slate-600" };
        else if (!status.workerOnline) badge = { text: "Worker offline", cls: "bg-amber-100 text-amber-800" };
        else if (status.busyOther) badge = { text: "Busy (other account)", cls: "bg-amber-100 text-amber-800" };
        else if (active) badge = { text: status.phase === "halted" ? "Halted" : status.status === "starting" ? "Starting…" : "Running", cls: status.phase === "halted" ? "bg-red-100 text-red-700" : "bg-emerald-100 text-emerald-700" };
        else badge = { text: "Ready", cls: "bg-sky-100 text-sky-700" };
    }

    const stats = status.stats;
    const recent = status.trades.slice(-5).reverse();

    return (
        <section aria-label="Background worker" className="mt-5 rounded-lg border border-slate-200 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                    <h3 className="text-sm font-bold text-slate-800">Background bot (server)</h3>
                    <p className="text-xs text-slate-500">Keeps trading after you close this tab. Needs auto-select with adaptive mode.</p>
                </div>
                <span className={`rounded-full px-3 py-1 text-xs font-semibold ${badge.cls}`}>{badge.text}</span>
            </div>

            {loaded && !status.configured && (
                <p className="mt-3 rounded-md bg-slate-50 p-2 text-xs text-slate-600">
                    This server has no worker database yet. Set <code>DATABASE_URL</code> and <code>WORKER_ENCRYPTION_KEY</code>, then run <code>npm run worker</code>. See <code>worker/README.md</code>.
                </p>
            )}
            {loaded && status.configured && !status.workerOnline && !active && (
                <p className="mt-3 rounded-md bg-amber-50 p-2 text-xs text-amber-800">
                    No worker heartbeat{status.heartbeatAgeSec !== null ? ` for ${status.heartbeatAgeSec}s` : " yet"}. Start it with <code>npm run worker</code> on your server.
                </p>
            )}
            {active && !status.workerOnline && (
                <p role="alert" className="mt-3 rounded-md bg-red-50 p-2 text-xs text-red-700">
                    The worker stopped reporting while a background bot was marked running. Check your server and your open contracts in Deriv.
                </p>
            )}
            {status.haltReason && (
                <p role="alert" className="mt-3 rounded-md bg-red-50 p-2 text-xs text-red-700">Halted: {status.haltReason}</p>
            )}
            {error && <p className="mt-3 text-xs text-amber-700">{error}</p>}

            {active && stats && (
                <dl className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                    {[
                        ["P&L", money(stats.pnl)],
                        ["Trades", String(stats.trades)],
                        ["Won / lost", `${stats.wins} / ${stats.losses}`],
                        ["Win rate", stats.winRate === null ? "-" : `${(stats.winRate * 100).toFixed(0)}%`],
                    ].map(([k, v]) => (
                        <div key={k} className="rounded-md bg-slate-50 p-2">
                            <dt className="text-slate-500">{k}</dt>
                            <dd className="font-semibold tabular-nums text-slate-900">{v}</dd>
                        </div>
                    ))}
                </dl>
            )}

            {recent.length > 0 && (
                <ul className="mt-3 space-y-1 text-xs text-slate-600">
                    {recent.map((t) => (
                        <li key={t.id} className="flex justify-between gap-2">
                            <span>{t.side} · {t.symbol}</span>
                            <span className={t.result === "won" ? "text-emerald-600" : t.result === "lost" ? "text-red-600" : "text-slate-500"}>
                                {t.result}{typeof t.profit === "number" ? ` ${money(t.profit)}` : ""}
                            </span>
                        </li>
                    ))}
                </ul>
            )}

            <div className="mt-4 flex flex-wrap items-center gap-3">
                <button
                    type="button"
                    onClick={onStart}
                    disabled={busy || active || startBlockedReason !== null}
                    className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-indigo-700 disabled:cursor-not-allowed disabled:bg-slate-300"
                >
                    {busy && !active ? "Sending…" : "Start in background"}
                </button>
                <button
                    type="button"
                    onClick={onStop}
                    disabled={busy || !active}
                    className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                    Stop background bot
                </button>
                {status.logs.length > 0 && (
                    <button type="button" onClick={() => setShowLogs((v) => !v)} className="text-xs text-slate-500 underline">
                        {showLogs ? "Hide" : "Show"} worker log
                    </button>
                )}
            </div>
            {startBlockedReason && !active && <p className="mt-2 text-xs text-slate-500">{startBlockedReason}</p>}
            <p className="mt-2 text-[11px] text-slate-400">
                Your Deriv token is encrypted before it is stored for the worker and is deleted when you stop. Real accounts also require DERIV_ALLOW_REAL=true on the server.
            </p>

            {showLogs && (
                <pre className="mt-3 max-h-48 overflow-auto rounded-md bg-slate-900 p-3 text-[11px] leading-5 text-slate-200">{status.logs.join("\n")}</pre>
            )}
        </section>
    );
}
