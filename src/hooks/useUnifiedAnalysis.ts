"use client";

import { useEffect, useMemo, useState } from "react";
import { analyseUnified, type Profile, type UnifiedVerdict } from "../agents/unified-analyst";
import type { Candle } from "../agents/technicals";
import { getLedger, subscribeLedger } from "../lib/ledgerStore";

/** The single analysis the chart, the strategy panel and the bot all agree on. */
export function useUnifiedAnalysis(params: {
    symbol: string;
    ticks: number[];
    candles: Candle[];
    profile: Profile;
    breakevenPct?: number;
}): UnifiedVerdict {
    const { symbol, ticks, candles, profile, breakevenPct } = params;
    const [ledgerVersion, setLedgerVersion] = useState(0);
    const [nowMs, setNowMs] = useState<number | null>(null);

    useEffect(() => subscribeLedger(() => setLedgerVersion((v) => v + 1)), []);

    useEffect(() => {
        setNowMs(Date.now());
        const id = window.setInterval(() => setNowMs(Date.now()), 1000);
        return () => window.clearInterval(id);
    }, []);

    return useMemo(
        () =>
            analyseUnified({
                symbol,
                ticks,
                candles,
                ledger: getLedger(),
                profile,
                breakevenPct,
                now: nowMs ?? 0,
            }),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [symbol, ticks, candles, profile, breakevenPct, ledgerVersion, nowMs],
    );
}