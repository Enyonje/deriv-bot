"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { backtestAnalyst, type BacktestResult } from "../agents/backtest";
import type { Profile } from "../agents/unified-analyst";
import type { ConnectionStatus } from "./useDerivWebSocket";

const REQ_BASE = 6_400_000;
let counter = 0;

interface Params {
    status: ConnectionStatus;
    send: (payload: Record<string, unknown>) => boolean;
    addMessageListener: (listener: (msg: Record<string, any>) => void) => () => void;
}

/** Replays the analyst over the last ~5,000 ticks of a market, so win-rate claims rest on data. */
export function useBacktest({ status, send, addMessageListener }: Params) {
    const [result, setResult] = useState<(BacktestResult & { symbol: string; profile: Profile; horizon: number }) | null>(null);
    const [running, setRunning] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const pending = useRef<{ req: number; symbol: string; profile: Profile; horizon: number; breakevenPct?: number } | null>(null);

    useEffect(
        () =>
            addMessageListener((msg) => {
                const p = pending.current;
                if (!p || msg.req_id !== p.req) return;
                pending.current = null;
                setRunning(false);
                if (msg.error) {
                    setError(msg.error.message ?? "Could not load tick history.");
                    return;
                }
                const prices: number[] = (msg.history?.prices ?? []).map(Number);
                const times: number[] = (msg.history?.times ?? []).map(Number);
                if (prices.length < 500 || prices.length !== times.length) {
                    setError("Not enough tick history returned to test.");
                    return;
                }
                setError(null);
                setResult({ ...backtestAnalyst(prices, times, { horizonTicks: p.horizon, profile: p.profile, breakevenPct: p.breakevenPct }), symbol: p.symbol, profile: p.profile, horizon: p.horizon });
            }),
        [addMessageListener],
    );

    const run = useCallback(
        (symbol: string, profile: Profile, horizon: number, breakevenPct?: number) => {
            if (status !== "connected") {
                setError("Connect to Deriv first.");
                return;
            }
            const req = REQ_BASE + ++counter;
            pending.current = { req, symbol, profile, horizon, breakevenPct };
            setRunning(true);
            setError(null);
            send({ ticks_history: symbol, adjust_start_time: 1, count: 5000, end: "latest", style: "ticks", req_id: req });
        },
        [status, send],
    );

    return { result, running, error, run };
}
