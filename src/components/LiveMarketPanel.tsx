"use client";

import { useMemo, useState } from "react";
import { atr } from "../agents/technicals";
import { analyseUnified, type Profile, type UnifiedVerdict } from "../agents/unified-analyst";
import { getLedger } from "../lib/ledgerStore";
import { useActiveSymbols } from "../hooks/useActiveSymbols";
import { useCandles } from "../hooks/useCandles";
import type { useDerivWebSocket } from "../hooks/useDerivWebSocket";
import { useWatchlist } from "../hooks/useWatchlist";
import type { Candle } from "../agents/technicals";
import CandleChart, { type Overlays } from "./CandleChart";

type Ws = ReturnType<typeof useDerivWebSocket>;

const TIMEFRAMES = [
    { label: "1m", sec: 60 },
    { label: "2m", sec: 120 },
    { label: "5m", sec: 300 },
    { label: "15m", sec: 900 },
    { label: "1h", sec: 3600 },
    { label: "4h", sec: 14400 },
];
const WATCH_DEFAULT = ["R_10", "R_25", "R_50", "R_75", "R_100", "1HZ100V"];
const VISIBLE = [40, 80, 140];

const TOGGLES: { key: keyof Overlays; label: string }[] = [
    { key: "ema", label: "EMA 20/50" },
    { key: "bollinger", label: "Bollinger" },
    { key: "levels", label: "Support/Resistance" },
    { key: "rsi", label: "RSI" },
    { key: "macd", label: "MACD" },
];

interface Props {
    ws: Ws;
    symbol: string;
    verdict: UnifiedVerdict;
    /** 1-minute candles already loaded for analysis, reused when the chart is on 1m. */
    baseCandles: Candle[];
    profile: Profile;
}

const chip = (on: boolean) =>
    `rounded-md px-2.5 py-1 text-xs font-semibold transition-colors ${on ? "bg-cyan-500/20 text-cyan-200 border border-cyan-500/40" : "border border-slate-700 text-slate-400 hover:text-slate-200"}`;

export default function LiveMarketPanel({ ws, symbol, verdict, baseCandles, profile }: Props) {
    const [gran, setGran] = useState(60);
    const [visibleIdx, setVisibleIdx] = useState(1);
    const [overlays, setOverlays] = useState<Overlays>({ ema: true, bollinger: false, levels: true, rsi: true, macd: false });

    const markets = useActiveSymbols({ status: ws.status, currentSymbol: symbol, send: ws.send, addMessageListener: ws.addMessageListener });

    const own = useCandles({
        status: ws.status,
        symbol,
        granularity: gran,
        enabled: gran !== 60,
        liveTick: ws.tick,
        send: ws.send,
        addMessageListener: ws.addMessageListener,
    });
    const candles = gran === 60 ? baseCandles : own.candles;
    const pip = ws.tick?.pipSize ?? 2;

    const watchSymbols = useMemo(() => [symbol, ...WATCH_DEFAULT.filter((s) => s !== symbol)].slice(0, 6), [symbol]);
    const feeds = useWatchlist({ status: ws.status, symbols: watchSymbols, send: ws.send, addMessageListener: ws.addMessageListener });

    const rows = useMemo(
        () =>
            feeds.map((f) => {
                const v = analyseUnified({ symbol: f.symbol, ticks: f.ticks, candles: f.candles, ledger: getLedger(), profile });
                const change = f.first && f.last ? ((f.last - f.first) / f.first) * 100 : null;
                return { feed: f, verdict: v, change };
            }),
        [feeds, profile],
    );

    const last = candles[candles.length - 1];
    const prev = candles[candles.length - 2];
    const view = candles.slice(-VISIBLE[visibleIdx]);
    const viewHigh = view.length ? Math.max(...view.map((c) => c.high)) : null;
    const viewLow = view.length ? Math.min(...view.map((c) => c.low)) : null;
    const a = atr(candles.slice(0, -1));
    const move = last && prev ? last.close - prev.close : null;

    return (
        <section aria-label="Live market" className="w-full max-w-4xl rounded-2xl border border-slate-800 bg-slate-900 p-5 shadow-lg">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <p className="text-xs font-bold uppercase tracking-widest text-cyan-300">Live market</p>
                    <div className="mt-1 flex items-baseline gap-3">
                        <select
                            aria-label="Market"
                            value={symbol}
                            onChange={(e) => ws.changeSymbol(e.target.value)}
                            className="rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-sm text-slate-100"
                        >
                            {markets.groups.map((g) => (
                                <optgroup key={g.market} label={g.label}>
                                    {g.items.map((s) => (
                                        <option key={s.symbol} value={s.symbol}>
                                            {s.name}
                                        </option>
                                    ))}
                                </optgroup>
                            ))}
                        </select>
                        <span className="font-mono text-2xl font-bold text-white">{last ? last.close.toFixed(pip) : "-"}</span>
                        {move !== null && (
                            <span className={`text-xs font-semibold ${move >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
                                {move >= 0 ? "▲" : "▼"} {Math.abs(move).toFixed(pip)}
                            </span>
                        )}
                    </div>
                </div>
                <div className="flex gap-1" role="group" aria-label="Timeframe">
                    {TIMEFRAMES.map((t) => (
                        <button key={t.sec} type="button" aria-pressed={gran === t.sec} onClick={() => setGran(t.sec)} className={chip(gran === t.sec)}>
                            {t.label}
                        </button>
                    ))}
                </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
                {TOGGLES.map((t) => (
                    <button key={t.key} type="button" aria-pressed={overlays[t.key]} onClick={() => setOverlays((o) => ({ ...o, [t.key]: !o[t.key] }))} className={chip(overlays[t.key])}>
                        {t.label}
                    </button>
                ))}
                <span className="ml-auto flex gap-1" role="group" aria-label="Zoom">
                    {VISIBLE.map((v, i) => (
                        <button key={v} type="button" aria-pressed={visibleIdx === i} onClick={() => setVisibleIdx(i)} className={chip(visibleIdx === i)}>
                            {v}
                        </button>
                    ))}
                </span>
            </div>

            {own.error && gran !== 60 && <p className="mt-2 text-xs text-amber-300">Deriv did not return {TIMEFRAMES.find((t) => t.sec === gran)?.label} history ({own.error}). Building candles from live ticks instead.</p>}

            <div className="mt-3">
                <CandleChart candles={candles} overlays={overlays} visible={VISIBLE[visibleIdx]} signal={verdict.verdict === "WAIT" ? null : verdict.verdict} pip={pip} />
            </div>

            <div className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                {[
                    ["Range high", viewHigh?.toFixed(pip) ?? "-"],
                    ["Range low", viewLow?.toFixed(pip) ?? "-"],
                    ["ATR 14", a === null ? "-" : a.toFixed(pip + 1)],
                    ["Analyst", verdict.verdict === "WAIT" ? "Wait" : verdict.verdict === "CALL" ? "Higher" : "Lower"],
                ].map(([k, v]) => (
                    <div key={k} className="rounded-lg border border-slate-800 bg-slate-950 p-2">
                        <p className="text-[10px] text-slate-500">{k}</p>
                        <p className="mt-0.5 font-mono font-semibold text-slate-100">{v}</p>
                    </div>
                ))}
            </div>

            <div className="mt-5">
                <h3 className="text-sm font-semibold text-slate-200">Market watch</h3>
                <p className="text-[11px] text-slate-500">Every row runs through the same analyst as the bot. Click a row to chart it.</p>
                <div className="mt-2 overflow-x-auto">
                    <table className="w-full text-left text-xs">
                        <thead className="text-slate-500">
                            <tr>
                                <th className="py-1 pr-3 font-medium">Market</th>
                                <th className="py-1 pr-3 font-medium">Price</th>
                                <th className="py-1 pr-3 font-medium">Change</th>
                                <th className="py-1 pr-3 font-medium">Regime</th>
                                <th className="py-1 pr-3 font-medium">RSI</th>
                                <th className="py-1 pr-3 font-medium">1m trend</th>
                                <th className="py-1 font-medium">Analyst</th>
                            </tr>
                        </thead>
                        <tbody>
                            {rows.length === 0 && (
                                <tr>
                                    <td colSpan={7} className="py-3 text-slate-500">Loading markets…</td>
                                </tr>
                            )}
                            {rows.map(({ feed, verdict: v, change }) => (
                                <tr key={feed.symbol} onClick={() => ws.changeSymbol(feed.symbol)} className={`cursor-pointer border-t border-slate-800 hover:bg-slate-800/50 ${feed.symbol === symbol ? "bg-slate-800/40" : ""}`}>
                                    <td className="py-1.5 pr-3 font-semibold text-slate-200">{markets.nameOf(feed.symbol)}</td>
                                    <td className="py-1.5 pr-3 font-mono">{feed.last?.toFixed(pip) ?? "-"}</td>
                                    <td className={`py-1.5 pr-3 font-mono ${change === null ? "text-slate-500" : change >= 0 ? "text-emerald-400" : "text-rose-400"}`}>{change === null ? "-" : `${change >= 0 ? "+" : ""}${change.toFixed(2)}%`}</td>
                                    <td className="py-1.5 pr-3 capitalize text-slate-300">{v.analysis.regime.replace("_", " ")}</td>
                                    <td className="py-1.5 pr-3 font-mono text-slate-300">{v.analysis.rsi === null ? "-" : v.analysis.rsi.toFixed(0)}</td>
                                    <td className="py-1.5 pr-3 capitalize text-slate-300">{v.context.ready ? v.context.htf : "…"}</td>
                                    <td className="py-1.5">
                                        <span className={`rounded px-2 py-0.5 font-bold ${v.verdict === "CALL" ? "bg-emerald-500/10 text-emerald-300" : v.verdict === "PUT" ? "bg-rose-500/10 text-rose-300" : "bg-slate-800 text-slate-400"}`}>
                                            {v.verdict === "WAIT" ? "Wait" : v.verdict === "CALL" ? `Higher ${v.score}` : `Lower ${v.score}`}
                                        </span>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </div>
        </section>
    );
}
