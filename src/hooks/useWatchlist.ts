"use client";

import { useEffect, useRef, useState } from "react";
import { CandleBuilder, parseCandles, type Candle } from "../agents/technicals";
import type { ConnectionStatus } from "./useDerivWebSocket";

export interface WatchFeed {
    symbol: string;
    last: number | null;
    first: number | null;
    ticks: number[];
    candles: Candle[];
}

interface Params {
    status: ConnectionStatus;
    symbols: string[];
    send: (payload: Record<string, unknown>) => boolean;
    addMessageListener: (listener: (msg: Record<string, any>) => void) => () => void;
}

const TICK_BASE = 4_500_000; // inside the range the socket hook passes through as non-primary ticks
const HIST_BASE = 6_300_000;
const PUBLISH_EVERY_MS = 1000;

/** Live ticks and 1-minute candles for several markets, published about once a second. */
export function useWatchlist({ status, symbols, send, addMessageListener }: Params) {
    const [feeds, setFeeds] = useState<WatchFeed[]>([]);
    const books = useRef(new Map<string, { ticks: number[]; first: number | null; builder: CandleBuilder }>());
    const symbolKey = symbols.join(",");

    useEffect(() => {
        if (status !== "connected" || symbols.length === 0) return;
        const map = books.current;
        map.clear();
        const tickReq = new Map<number, string>();
        const histReq = new Map<number, string>();
        const subs = new Map<string, string>();
        let active = true;

        symbols.forEach((sym, i) => {
            map.set(sym, { ticks: [], first: null, builder: new CandleBuilder(60) });
            tickReq.set(TICK_BASE + i, sym);
            histReq.set(HIST_BASE + i, sym);
        });

        const off = addMessageListener((msg) => {
            const reqId: number | undefined = msg.req_id;
            if (reqId === undefined) return;
            if (msg.msg_type === "tick" && tickReq.has(reqId)) {
                const sym = tickReq.get(reqId)!;
                const sub = msg.subscription?.id;
                if (typeof sub === "string") subs.set(sym, sub);
                const q = Number(msg.tick?.quote);
                const e = Number(msg.tick?.epoch);
                const b = map.get(sym);
                if (b && Number.isFinite(q)) {
                    b.ticks.push(q);
                    if (b.ticks.length > 300) b.ticks.shift();
                    if (b.first === null) b.first = q;
                    b.builder.push(Number.isFinite(e) ? e : Date.now() / 1000, q);
                }
            } else if (histReq.has(reqId) && msg.msg_type === "candles" && !msg.error) {
                const b = map.get(histReq.get(reqId)!);
                if (b) {
                    const h = parseCandles(msg.candles);
                    const lastT = h.length ? h[h.length - 1].time : -1;
                    b.builder.seed([...h, ...b.builder.candles.filter((c) => c.time > lastT)]);
                    if (b.first === null && h.length) b.first = h[0].close;
                }
            }
        });

        symbols.forEach((sym, i) => {
            send({ ticks: sym, subscribe: 1, req_id: TICK_BASE + i });
            send({ ticks_history: sym, adjust_start_time: 1, count: 120, end: "latest", style: "candles", granularity: 60, req_id: HIST_BASE + i });
        });

        const timer = setInterval(() => {
            if (!active) return;
            setFeeds(
                symbols.map((sym) => {
                    const b = map.get(sym)!;
                    return { symbol: sym, last: b.ticks.at(-1) ?? null, first: b.first, ticks: b.ticks.slice(), candles: b.builder.candles.slice() };
                }),
            );
        }, PUBLISH_EVERY_MS);

        return () => {
            active = false;
            clearInterval(timer);
            off();
            for (const id of subs.values()) send({ forget: id });
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [status, symbolKey, send, addMessageListener]);

    return feeds;
}
