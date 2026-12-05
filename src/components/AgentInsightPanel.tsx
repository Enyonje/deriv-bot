"use client";

import { useMemo, useRef } from "react";
import { analyseMarket } from "@/agents/market-intelligence";
import { evaluateStrategies } from "@/agents/strategy-agent";

interface AgentInsightPanelProps {
  symbol: string;
  prices?: number[] | null;
  lastUpdatedAt?: number;
}

function formatConfidencePercent(raw: number): string {
  if (!Number.isFinite(raw)) return "0%";
  const pct = raw <= 1 ? raw * 100 : raw;
  return `${Math.max(0, Math.min(100, Math.round(pct)))}%`;
}

export default function AgentInsightPanel({
  symbol,
  prices,
  lastUpdatedAt,
}: AgentInsightPanelProps) {
  const observedAtRef = useRef<number>(Date.now());
  const prevLenRef = useRef<number>(0);
  const prevLastRef = useRef<number | undefined>(undefined);

  const validPrices = useMemo(() => {
    if (!Array.isArray(prices)) return [];
    return prices.filter(
      (p): p is number => typeof p === "number" && Number.isFinite(p) && p > 0
    );
  }, [prices]);

  const latestPrice = validPrices.at(-1);
  if (
    validPrices.length !== prevLenRef.current ||
    latestPrice !== prevLastRef.current
  ) {
    prevLenRef.current = validPrices.length;
    prevLastRef.current = latestPrice;
    observedAtRef.current =
      typeof lastUpdatedAt === "number" && Number.isFinite(lastUpdatedAt)
        ? lastUpdatedAt
        : Date.now();
  }

  const analysis = useMemo(
    () =>
      analyseMarket({
        symbol,
        prices: validPrices,
        timestamp: observedAtRef.current,
      }),
    [symbol, validPrices]
  );

  const signals = useMemo(() => evaluateStrategies(analysis), [analysis]);

  const regimeLabel = analysis.regime.replaceAll("_", " ");
  const rejectReasons =
    "rejectReasons" in analysis && Array.isArray(analysis.rejectReasons)
      ? analysis.rejectReasons
      : [];

  return (
    <section
      aria-labelledby="agent-insights"
      className="w-full rounded-2xl border border-cyan-900/60 bg-slate-900 p-5 shadow-lg"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs font-bold uppercase tracking-widest text-cyan-300">
            Agentic intelligence
          </p>
          <h2 id="agent-insights" className="mt-1 text-xl font-bold text-white">
            Unified market &amp; strategy desk
          </h2>
        </div>

        <span className="rounded-full border border-cyan-500/30 bg-cyan-500/10 px-3 py-1 text-xs font-semibold capitalize text-cyan-200">
          {regimeLabel}
        </span>
      </div>

      <p className="mt-2 text-xs text-slate-400">
        Explainable, rule-based analysis of the live price stream. Market structure
        and strategy candidates are evaluated together here; execution remains
        gated by risk controls.
      </p>

      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          ["Observations", String(analysis.observations)],
          [
            "Fast EMA",
            analysis.emaFast === null ? "Warming up" : analysis.emaFast.toFixed(4),
          ],
          [
            "Slow EMA",
            analysis.emaSlow === null ? "Warming up" : analysis.emaSlow.toFixed(4),
          ],
          ["RSI", analysis.rsi === null ? "—" : analysis.rsi.toFixed(1)],
        ].map(([label, value]) => (
          <div
            key={label}
            className="rounded-lg border border-slate-800 bg-slate-950 p-3"
          >
            <p className="text-[11px] text-slate-500">{label}</p>
            <p className="mt-1 break-all text-sm font-semibold text-slate-100 tabular-nums">
              {value}
            </p>
          </div>
        ))}
      </div>

      <div className="mt-4 rounded-lg border border-slate-800 bg-slate-950 p-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-100">
            Strategy consensus &amp; decision support
          </h3>
          <span className="text-xs text-slate-500">
            {signals.length} candidate(s)
          </span>
        </div>

        {signals.length > 0 ? (
          <div className="mt-3 space-y-2">
            {signals.map((signal, i) => (
              <div
                key={`${signal.strategyId}-${signal.side}-${i}`}
                className="rounded-lg border border-slate-800 p-3"
              >
                <div className="flex items-center justify-between gap-3">
                  <span className="text-sm font-semibold text-slate-100">
                    {signal.strategyId.replaceAll("_", " ")}
                  </span>
                  <span
                    className={`rounded px-2 py-1 text-xs font-bold ${signal.side === "CALL"
                      ? "bg-emerald-500/10 text-emerald-300"
                      : "bg-rose-500/10 text-rose-300"
                      }`}
                  >
                    {signal.side} · {formatConfidencePercent(signal.confidence)}
                  </span>
                </div>
                <p className="mt-2 text-xs leading-5 text-slate-400">
                  {signal.reason}
                </p>
              </div>
            ))}
          </div>
        ) : (
          <div className="mt-3 space-y-2">
            <p className="text-sm text-slate-400">
              {analysis.observations < 60
                ? "Collecting market history. At least 60 observations are required before full regime & strategy evaluation."
                : "No strategy currently qualifies. The agent will continue observing."}
            </p>
            {rejectReasons.length > 0 && (
              <ul className="list-disc space-y-1 pl-5 text-xs text-slate-500">
                {rejectReasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {analysis.warnings.length > 0 && (
        <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-amber-300">
          {analysis.warnings.map((w, idx) => (
            <li key={`${idx}-${w}`}>{w}</li>
          ))}
        </ul>
      )}

      <p className="mt-3 text-[11px] leading-5 text-slate-500">
        Confidence is a rule-based score, not a probability of winning.
        Conflicting or weak setups should be skipped; execution remains subject
        to the bot’s risk controls.
      </p>
    </section>
  );
}