"use client";

import { useMemo, useState } from "react";
import { bollingerSeries, emaSeries, macdSeries, rsiSeries, swingLevels, type Candle, type Series } from "../agents/technicals";

export interface Overlays {
    ema: boolean;
    bollinger: boolean;
    levels: boolean;
    rsi: boolean;
    macd: boolean;
}

interface Props {
    candles: Candle[];
    overlays: Overlays;
    visible: number;
    signal?: "CALL" | "PUT" | null;
    pip?: number;
}

const W = 760;
const PAD_L = 8;
const PAD_R = 64;
const UP = "#34d399";
const DOWN = "#fb7185";

function fmt(v: number, pip: number) {
    return v.toFixed(pip);
}

function polyline(series: Series, from: number, x: (i: number) => number, y: (v: number) => number) {
    let d = "";
    for (let i = from; i < series.length; i++) {
        const v = series[i];
        if (v === null) continue;
        d += `${d ? "L" : "M"}${x(i - from).toFixed(1)},${y(v).toFixed(1)}`;
    }
    return d;
}

/** Dependency-free SVG candlestick chart with EMA, Bollinger, RSI, MACD and swing levels. */
export default function CandleChart({ candles, overlays, visible, signal, pip = 2 }: Props) {
    const [hover, setHover] = useState<number | null>(null);

    const data = useMemo(() => {
        const closes = candles.map((c) => c.close);
        return {
            e20: emaSeries(closes, 20),
            e50: emaSeries(closes, 50),
            bb: bollingerSeries(closes, 20, 2),
            rsi: rsiSeries(closes, 14),
            macd: macdSeries(closes),
            levels: swingLevels(candles.slice(0, -1)),
        };
    }, [candles]);

    const showRsi = overlays.rsi;
    const showMacd = overlays.macd;
    const priceH = 280;
    const subH = 74;
    const gap = 10;
    const H = priceH + (showRsi ? subH + gap : 0) + (showMacd ? subH + gap : 0) + 22;

    if (candles.length < 2) {
        return (
            <div className="flex h-72 items-center justify-center rounded-lg border border-slate-800 bg-slate-950 text-sm text-slate-500">
                Waiting for candles…
            </div>
        );
    }

    const n = Math.min(visible, candles.length);
    const from = candles.length - n;
    const view = candles.slice(from);
    const plotW = W - PAD_L - PAD_R;
    const step = plotW / n;
    const bodyW = Math.max(1.5, step * 0.62);
    const x = (i: number) => PAD_L + step * (i + 0.5);

    let lo = Math.min(...view.map((c) => c.low));
    let hi = Math.max(...view.map((c) => c.high));
    if (overlays.bollinger) {
        for (let i = from; i < candles.length; i++) {
            const u = data.bb.upper[i];
            const l = data.bb.lower[i];
            if (u !== null) hi = Math.max(hi, u);
            if (l !== null) lo = Math.min(lo, l);
        }
    }
    const padY = (hi - lo || 1) * 0.06;
    lo -= padY;
    hi += padY;
    const y = (v: number) => 4 + ((hi - v) / (hi - lo)) * (priceH - 8);

    const last = candles[candles.length - 1];
    const lastUp = last.close >= last.open;
    const ticks = Array.from({ length: 5 }, (_, i) => lo + ((hi - lo) * i) / 4);

    let cursor = priceH + gap;
    const rsiTop = showRsi ? cursor : 0;
    if (showRsi) cursor += subH + gap;
    const macdTop = showMacd ? cursor : 0;

    const rsiY = (v: number) => rsiTop + ((100 - v) / 100) * subH;
    const hist = data.macd.hist.slice(from).filter((v): v is number => v !== null);
    const mMax = Math.max(1e-12, ...hist.map(Math.abs), ...data.macd.macd.slice(from).filter((v): v is number => v !== null).map(Math.abs));
    const macdY = (v: number) => macdTop + subH / 2 - (v / mMax) * (subH / 2 - 3);

    const h = hover !== null && hover >= 0 && hover < n ? view[hover] : null;
    const timeLabel = (t: number) => new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

    return (
        <div className="relative">
            <svg
                viewBox={`0 0 ${W} ${H}`}
                className="w-full select-none rounded-lg border border-slate-800 bg-slate-950"
                role="img"
                aria-label="Live candlestick chart"
                onPointerMove={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    const px = ((e.clientX - r.left) / r.width) * W;
                    setHover(Math.floor((px - PAD_L) / step));
                }}
                onPointerLeave={() => setHover(null)}
            >
                {ticks.map((t) => (
                    <g key={t}>
                        <line x1={PAD_L} x2={W - PAD_R} y1={y(t)} y2={y(t)} stroke="#1e293b" strokeWidth={1} />
                        <text x={W - PAD_R + 6} y={y(t) + 3} fontSize={10} fill="#64748b">
                            {fmt(t, pip)}
                        </text>
                    </g>
                ))}

                {overlays.bollinger && (
                    <>
                        <path d={polyline(data.bb.upper, from, x, y)} fill="none" stroke="#818cf8" strokeWidth={1} opacity={0.6} />
                        <path d={polyline(data.bb.lower, from, x, y)} fill="none" stroke="#818cf8" strokeWidth={1} opacity={0.6} />
                    </>
                )}

                {overlays.levels && data.levels.resistance !== null && data.levels.resistance < hi && (
                    <g>
                        <line x1={PAD_L} x2={W - PAD_R} y1={y(data.levels.resistance)} y2={y(data.levels.resistance)} stroke={DOWN} strokeDasharray="5 4" opacity={0.7} />
                        <text x={PAD_L + 4} y={y(data.levels.resistance) - 3} fontSize={10} fill={DOWN}>Resistance</text>
                    </g>
                )}
                {overlays.levels && data.levels.support !== null && data.levels.support > lo && (
                    <g>
                        <line x1={PAD_L} x2={W - PAD_R} y1={y(data.levels.support)} y2={y(data.levels.support)} stroke={UP} strokeDasharray="5 4" opacity={0.7} />
                        <text x={PAD_L + 4} y={y(data.levels.support) + 11} fontSize={10} fill={UP}>Support</text>
                    </g>
                )}

                {view.map((c, i) => {
                    const up = c.close >= c.open;
                    const colour = up ? UP : DOWN;
                    const top = y(Math.max(c.open, c.close));
                    const bot = y(Math.min(c.open, c.close));
                    return (
                        <g key={c.time}>
                            <line x1={x(i)} x2={x(i)} y1={y(c.high)} y2={y(c.low)} stroke={colour} strokeWidth={1} />
                            <rect x={x(i) - bodyW / 2} y={top} width={bodyW} height={Math.max(1, bot - top)} fill={colour} />
                        </g>
                    );
                })}

                {overlays.ema && (
                    <>
                        <path d={polyline(data.e20, from, x, y)} fill="none" stroke="#fbbf24" strokeWidth={1.4} />
                        <path d={polyline(data.e50, from, x, y)} fill="none" stroke="#38bdf8" strokeWidth={1.4} />
                    </>
                )}

                <line x1={PAD_L} x2={W - PAD_R} y1={y(last.close)} y2={y(last.close)} stroke={lastUp ? UP : DOWN} strokeDasharray="2 3" />
                <rect x={W - PAD_R + 2} y={y(last.close) - 8} width={PAD_R - 4} height={16} rx={3} fill={lastUp ? UP : DOWN} />
                <text x={W - PAD_R + 6} y={y(last.close) + 4} fontSize={10} fontWeight={700} fill="#020617">
                    {fmt(last.close, pip)}
                </text>

                {signal && (
                    <g transform={`translate(${x(n - 1)},${signal === "CALL" ? y(last.low) + 16 : y(last.high) - 16})`}>
                        <path d={signal === "CALL" ? "M0,-9 L8,5 L-8,5 Z" : "M0,9 L8,-5 L-8,-5 Z"} fill={signal === "CALL" ? UP : DOWN} />
                    </g>
                )}

                {showRsi && (
                    <g>
                        <rect x={PAD_L} y={rsiTop} width={plotW} height={subH} fill="none" stroke="#1e293b" />
                        <line x1={PAD_L} x2={W - PAD_R} y1={rsiY(70)} y2={rsiY(70)} stroke="#334155" strokeDasharray="3 3" />
                        <line x1={PAD_L} x2={W - PAD_R} y1={rsiY(30)} y2={rsiY(30)} stroke="#334155" strokeDasharray="3 3" />
                        <path d={polyline(data.rsi, from, x, rsiY)} fill="none" stroke="#c084fc" strokeWidth={1.4} />
                        <text x={PAD_L + 4} y={rsiTop + 11} fontSize={10} fill="#94a3b8">RSI 14</text>
                        <text x={W - PAD_R + 6} y={rsiY(70) + 3} fontSize={9} fill="#64748b">70</text>
                        <text x={W - PAD_R + 6} y={rsiY(30) + 3} fontSize={9} fill="#64748b">30</text>
                    </g>
                )}

                {showMacd && (
                    <g>
                        <rect x={PAD_L} y={macdTop} width={plotW} height={subH} fill="none" stroke="#1e293b" />
                        <line x1={PAD_L} x2={W - PAD_R} y1={macdY(0)} y2={macdY(0)} stroke="#334155" />
                        {view.map((_, i) => {
                            const v = data.macd.hist[from + i];
                            if (v === null) return null;
                            return <rect key={i} x={x(i) - bodyW / 2} y={Math.min(macdY(0), macdY(v))} width={bodyW} height={Math.max(1, Math.abs(macdY(v) - macdY(0)))} fill={v >= 0 ? UP : DOWN} opacity={0.6} />;
                        })}
                        <path d={polyline(data.macd.macd, from, x, macdY)} fill="none" stroke="#fbbf24" strokeWidth={1.2} />
                        <path d={polyline(data.macd.signal, from, x, macdY)} fill="none" stroke="#38bdf8" strokeWidth={1.2} />
                        <text x={PAD_L + 4} y={macdTop + 11} fontSize={10} fill="#94a3b8">MACD 12/26/9</text>
                    </g>
                )}

                {h && hover !== null && <line x1={x(hover)} x2={x(hover)} y1={0} y2={H - 18} stroke="#475569" strokeDasharray="3 3" />}
                <text x={PAD_L} y={H - 6} fontSize={10} fill="#64748b">{timeLabel(view[0].time)}</text>
                <text x={W - PAD_R} y={H - 6} fontSize={10} fill="#64748b" textAnchor="end">{timeLabel(last.time)}</text>
            </svg>

            {h && (
                <div className="pointer-events-none absolute left-2 top-2 rounded-md border border-slate-700 bg-slate-900/90 px-2 py-1 font-mono text-[11px] text-slate-200">
                    {timeLabel(h.time)} O {fmt(h.open, pip)} H {fmt(h.high, pip)} L {fmt(h.low, pip)} C {fmt(h.close, pip)}
                </div>
            )}
        </div>
    );
}
