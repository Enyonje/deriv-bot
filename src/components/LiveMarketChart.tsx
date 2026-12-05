"use client";

import { useMemo } from "react";

type Candle = { open: number; high: number; low: number; close: number };
function ema(values: number[], period: number): number[] {
  const out: number[] = [];
  const k = 2 / (period + 1);
  values.forEach((v, i) => out.push(i === 0 ? v : v * k + out[i - 1] * (1 - k)));
  return out;
}
function rsi(values: number[], period = 14): number | null {
  if (values.length <= period) return null;
  let gain = 0, loss = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}
export default function LiveMarketChart({ symbol, prices }: { symbol: string; prices?: number[] | null }) {
  const data = useMemo(() => {
    const valid = (Array.isArray(prices) ? prices : []).filter((p) => Number.isFinite(p) && p > 0).slice(-180);
    const candles: Candle[] = [];
    for (let i = 0; i < valid.length; i += 5) {
      const chunk = valid.slice(i, i + 5);
      if (!chunk.length) continue;
      candles.push({ open: chunk[0], close: chunk[chunk.length - 1], high: Math.max(...chunk), low: Math.min(...chunk) });
    }
    return { candles, fast: ema(candles.map(c => c.close), 9), slow: ema(candles.map(c => c.close), 21), rsi: rsi(valid) };
  }, [prices]);
  const candles = data.candles;
  const all = candles.flatMap(c => [c.high, c.low]);
  const min = all.length ? Math.min(...all) : 0, max = all.length ? Math.max(...all) : 1;
  const y = (v: number) => 14 + (max === min ? 0.5 : (max - v) / (max - min)) * 176;
  const step = 700 / Math.max(candles.length, 1), body = Math.max(2, step * 0.56);
  const path = (values: number[]) => values.map((v, i) => `${i ? "L" : "M"}${24 + i * step + step / 2},${y(v)}`).join(" ");
  const last = candles.at(-1)?.close;
  return <section className="w-full rounded-2xl border border-slate-700 bg-slate-950 p-4 text-white" aria-label="Live market chart">
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2"><div><p className="text-xs uppercase tracking-wider text-cyan-300">Live price action · {symbol}</p><h3 className="text-lg font-semibold">Candlestick market view</h3></div><div className="text-right"><p className="text-xs text-slate-400">Latest</p><p className="font-mono text-lg">{last?.toFixed(4) ?? "Waiting for ticks"}</p></div></div>
    <div className="overflow-hidden rounded-lg border border-slate-800 bg-[#080f1d]"><svg viewBox="0 0 750 220" role="img" aria-label="Candlestick chart with 9 and 21 period exponential moving averages" className="w-full">
      {[50, 95, 140, 185].map(v => <line key={v} x1="20" x2="730" y1={v} y2={v} stroke="#263449" strokeDasharray="3 5" />)}
      {candles.map((c, i) => { const x = 24 + i * step + step / 2; const up = c.close >= c.open; return <g key={i}><line x1={x} x2={x} y1={y(c.high)} y2={y(c.low)} stroke={up ? "#34d399" : "#fb7185"} strokeWidth="1.3"/><rect x={x-body/2} y={Math.min(y(c.open), y(c.close))} width={body} height={Math.max(1.5, Math.abs(y(c.open)-y(c.close)))} fill={up ? "#10b981" : "#f43f5e"}/></g>; })}
      {data.fast.length > 1 && <path d={path(data.fast)} fill="none" stroke="#fbbf24" strokeWidth="1.7"/>}
      {data.slow.length > 1 && <path d={path(data.slow)} fill="none" stroke="#60a5fa" strokeWidth="1.7"/>}
    </svg></div>
    <div className="mt-3 flex flex-wrap items-center gap-4 text-[11px] text-slate-300"><span><i className="mr-1 inline-block h-2 w-2 rounded-full bg-emerald-400"/>Bull candle</span><span><i className="mr-1 inline-block h-2 w-2 rounded-full bg-rose-400"/>Bear candle</span><span className="text-amber-300">━ EMA 9</span><span className="text-blue-300">━ EMA 21</span><span className="ml-auto">RSI(14): <b className="text-white">{data.rsi === null ? "Warming up" : data.rsi.toFixed(1)}</b></span></div>
    <p className="mt-2 text-[10px] leading-4 text-slate-500">Candles are grouped from the live tick stream (5 ticks per candle), not exchange-provided time candles. RSI is calculated from recent ticks; indicator values are informational, not a guaranteed entry signal.</p>
    {candles.length < 12 && <p className="mt-2 text-xs text-amber-300">Collecting live ticks to build the chart…</p>}
  </section>;
}
