"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { parseScan, readScanRaw, saveScan } from "../lib/coreStore";
import { MarketScan, type ScanConfig, type ScanState } from "../strategy/marketScan";
import type { ConnectionStatus } from "./useDerivWebSocket";

interface Params {
    status: ConnectionStatus;
    currency: string | null;
    send: (payload: Record<string, unknown>) => boolean;
    // Deriv wire messages are untyped JSON; the same shape the other hooks use.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    addMessageListener: (listener: (msg: Record<string, any>) => void) => () => void;
}

const IDLE: ScanState = { phase: "idle", totalMarkets: 0, finishedMarkets: 0, active: [], rows: [], plannedTests: 0, startedAt: null, finishedAt: null, message: "" };

/** Runs a multi-market scan over the shared Deriv connection. */
export function useMarketScan({ status, currency, send, addMessageListener }: Params) {
    const [state, setState] = useState<ScanState>(IDLE);
    const [savedAt, setSavedAt] = useState<number | null>(null);
    const scanRef = useRef<MarketScan | null>(null);

    useEffect(() => addMessageListener((msg) => scanRef.current?.handleMessage(msg)), [addMessageListener]);

    // The previous scan survives a reload. Read through useSyncExternalStore so server and client renders agree.
    const savedRaw = useSyncExternalStore(() => () => {}, readScanRaw, () => null);
    const saved = useMemo(() => parseScan(savedRaw), [savedRaw]);

    useEffect(() => {
        if (status !== "connected") scanRef.current?.cancel();
    }, [status]);

    useEffect(() => () => scanRef.current?.cancel(), []);

    const start = useCallback(
        (config: Omit<ScanConfig, "currency">): string[] => {
            if (status !== "connected") return ["Connect to Deriv first."];
            if (!currency) return ["Waiting for the account currency from Deriv. Try again in a moment."];
            if (!config.targets.length) return ["Pick at least one market group to scan."];
            if (!config.horizons.length) return ["Pick at least one contract length."];
            scanRef.current?.cancel();
            const scan = new MarketScan({
                send,
                onChange: (s) => {
                    setState(s);
                    if (s.phase === "done" || s.phase === "cancelled") {
                        const now = Date.now();
                        if (s.rows.length) { saveScan({ savedAt: now, plannedTests: s.plannedTests, rows: s.rows }); setSavedAt(now); }
                    }
                },
            });
            scanRef.current = scan;
            scan.start({ ...config, currency });
            return [];
        },
        [status, currency, send],
    );

    const cancel = useCallback(() => scanRef.current?.cancel(), []);

    const fresh = state.phase !== "idle" || state.rows.length > 0;
    const view: ScanState = !fresh && saved ? { ...IDLE, rows: saved.rows, plannedTests: saved.plannedTests, message: "Showing your last saved scan." } : state;

    return { state: view, savedAt: savedAt ?? (fresh ? null : saved?.savedAt ?? null), start, cancel };
}
