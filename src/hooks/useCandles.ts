"use client";

import { useEffect, useRef, useState } from "react";
import { CandleBuilder, parseCandles, type Candle } from "../agents/technicals";
import type { ConnectionStatus } from "./useDerivWebSocket";

interface Params {
    status: ConnectionStatus;
    symbol: string | null;
    /** Candle width in seconds (60, 120, 300, 900, 3600, 14400 ...). */
    granularity: number;
    enabled?: boolean;
    count?: number;
    /** Latest live tick, used to keep candles moving if the history stream is unavailable. */
    liveTick?: { quote: number } | null;
    send: (payload: Record<string, unknown>) => boolean;
    addMessageListener: (listener: (msg: Record<string, any>) => void) => () => void;
}

const REQ_BASE = 6_000_000;
let reqCounter = 0;

/** Historical candles plus a live subscription for one market and timeframe. */
export function useCandles({ status, symbol, granularity, enabled = true, count = 200, liveTick, send, addMessageListener }: Params) {
    const [candles, setCandles] = useState<Candle[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const reqRef = useRef(0);
    const subRef = useRef<string | null>(null);
    const fallback = useRef(new CandleBuilder(granularity, 1000));

    useEffect(
        () =>
            addMessageListener((msg) => {
                const mine = msg.req_id === reqRef.current;
                if (msg.msg_type === "candles" && mine) {
                    setLoading(false);
                    if (msg.error) {
                        setError(msg.error.message ?? "Candle history unavailable");
                        return;
                    }
                    setError(null);
                    if (typeof msg.subscription?.id === "string") subRef.current = msg.subscription.id;
                    setCandles(parseCandles(msg.candles));
                    return;
                }
                if (msg.error && mine) {
                    setLoading(false);
                    setError(msg.error.message ?? "Candle history unavailable");
                    return;
                }
                if (msg.msg_type === "ohlc" && (mine || (subRef.current && msg.ohlc?.id === subRef.current))) {
                    const [c] = parseCandles([{ ...msg.ohlc, epoch: msg.ohlc?.open_time }]);
                    if (!c) return;
                    setCandles((prev) => {
                        const last = prev[prev.length - 1];
                        if (last && last.time === c.time) return [...prev.slice(0, -1), c];
                        if (!last || c.time > last.time) return [...prev.slice(-(count + 50)), c];
                        return prev;
                    });
                }
            }),
        [addMessageListener, count],
    );

    useEffect(() => {
        if (!enabled || status !== "connected" || !symbol) return;
        const reqId = REQ_BASE + ++reqCounter;
        reqRef.current = reqId;
        subRef.current = null;
        setLoading(true);
        setCandles([]);
        setError(null);
        fallback.current = new CandleBuilder(granularity, 1000);
        send({ ticks_history: symbol, adjust_start_time: 1, count, end: "latest", style: "candles", granularity, subscribe: 1, req_id: reqId });
        return () => {
            if (subRef.current) send({ forget: subRef.current });
            subRef.current = null;
            reqRef.current = 0;
        };
    }, [enabled, status, symbol, granularity, count, send]);

    // If Deriv refuses the history request, build candles from the live tick stream instead.
    useEffect(() => {
        if (!error || !liveTick) return;
        fallback.current.push(Date.now() / 1000, liveTick.quote);
        setCandles(fallback.current.candles.slice());
    }, [error, liveTick]);

    return { candles, loading, error };
}
