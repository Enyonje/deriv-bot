"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { EMPTY_SNAPSHOT, TradingEngine, type BotEngine, type BotSnapshot } from "../strategy/engine";
import { evidenceKey, loadEvidence, saveEvidence } from "../lib/evidenceStore";
import { ScanEngine } from "../strategy/scanEngine";
import { validateScanSettings, validateSettings, type BotSettings, type ScanSettings } from "../strategy/settings";
import type { ShadowState } from "../strategy/shadow";
import type { ConnectionStatus } from "./useDerivWebSocket";

interface Params {
    status: ConnectionStatus;
    currency: string | null;
    symbol: string;
    send: (payload: Record<string, unknown>) => boolean;
    addMessageListener: (listener: (msg: Record<string, any>) => void) => () => void;
    log: (message: string) => void;
}

/** Turns on auto-select: the bot watches `symbols` and picks the cheapest market for each trade. */
export interface AutoMode {
    scan: ScanSettings;
    symbols: string[];
}

export function useTradingBot({ status, currency, symbol, send, addMessageListener, log }: Params) {
    const [snapshot, setSnapshot] = useState<BotSnapshot>(EMPTY_SNAPSHOT);
    const engineRef = useRef<BotEngine | null>(null);
    const prevStatus = useRef<ConnectionStatus>(status);
    const [remoteError, setRemoteError] = useState<string | null>(null);
    const remoteMode = process.env.NEXT_PUBLIC_REMOTE_TRADING === "true";

    // Feed every socket message to the engine.
    useEffect(() => addMessageListener((msg) => engineRef.current?.handleMessage(msg)), [addMessageListener]);

    // Clean up local engine if component unmounts.
    useEffect(() => {
        return () => {
            engineRef.current?.stop();
            engineRef.current = null;
        };
    }, []);

    // In remote mode the Render background worker owns the Deriv socket and engine. The browser only observes state.
    useEffect(() => {
        if (!remoteMode) return;
        let active = true;
        const refresh = async () => {
            try {
                const response = await fetch("/api/worker", { cache: "no-store" });
                const data = await response.json();
                if (!response.ok) throw new Error(data.error || "Could not read background worker status.");
                if (active && data.snapshot && typeof data.snapshot === "object") {
                    setSnapshot(data.snapshot as BotSnapshot);
                }
                if (active && data.workerOnline === false) {
                    setRemoteError("The Render background worker is offline. Check its deployment and confirm it uses the same Neon database as Vercel.");
                } else if (active && data.status === "error") {
                    setRemoteError(data.logs?.slice(-1)[0] || "The Render worker could not start the session.");
                } else if (active && data.status === "interrupted") {
                    setRemoteError("The worker restarted and halted safely. Review open contracts in Deriv before starting again.");
                } else if (active) {
                    setRemoteError(null);
                }
            } catch (error) {
                if (active) setRemoteError(error instanceof Error ? error.message : "Worker status unavailable.");
            }
        };
        void refresh();
        const timer = setInterval(() => void refresh(), 2500);
        return () => {
            active = false;
            clearInterval(timer);
        };
    }, [remoteMode]);

    // Tell the engine about connection drops and recoveries.
    useEffect(() => {
        const was = prevStatus.current;
        prevStatus.current = status;
        const engine = engineRef.current;
        if (!engine) return;
        if (was === "connected" && status !== "connected") engine.onConnectionLost();
        if (was !== "connected" && status === "connected") engine.onConnectionRestored();
    }, [status]);

    /** Clears saved browser shadow-trading evidence so updated strategy logic starts fresh. */
    const resetEvidence = useCallback((settings: BotSettings, scan: ScanSettings) => {
        if (typeof window === "undefined") return;
        const key = evidenceKey(settings, scan);
        window.localStorage.removeItem(key);
        log("Cleared saved strategy evidence cache.");
    }, [log]);

    /** Returns a list of problems; empty means the bot started. */
    const start = useCallback(
        async (settings: BotSettings, auto?: AutoMode, options?: { freshEvidence?: boolean }): Promise<string[]> => {
            const errors = [...validateSettings(settings), ...(auto ? validateScanSettings(auto.scan) : [])];
            if (!auto) errors.push("Enable the adaptive multi-market scanner. Legacy EMA/RSI auto-trading is disabled.");
            if (auto && (!auto.scan.adaptive || !auto.scan.requireEvidence)) errors.push("Adaptive statistical evidence gates must remain enabled.");
            if (auto && auto.symbols.length === 0) errors.push("No tradable markets were found in that category.");
            if (!remoteMode && status !== "connected") errors.push("Connect to Deriv WebSocket before starting the bot.");
            if (errors.length) return errors;

            if (!currency) return ["Waiting for the account currency from Deriv. Try again in a moment."];

            if (remoteMode) {
                if (status !== "connected") return ["Connect to Deriv first."];
                try {
                    setRemoteError(null);
                    const response = await fetch("/api/worker", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            settings,
                            scan: auto?.scan,
                            symbols: auto?.symbols,
                            currency,
                            freshEvidence: options?.freshEvidence ?? false,
                        }),
                    });
                    const data = await response.json();
                    if (!response.ok) return [data.error || "Could not start the Render background worker."];
                    setSnapshot((current) => ({
                        ...current,
                        phase: "warming_up",
                        haltReason: null,
                        decision: "Render background worker is starting.",
                    }));
                    return [];
                } catch (error) {
                    return [error instanceof Error ? error.message : "Render background worker unavailable."];
                }
            }

            if (engineRef.current?.isActive) return ["The bot is already running."];

            const base = { settings, currency, send, log, onChange: setSnapshot };
            let engine: BotEngine;

            if (auto) {
                const key = evidenceKey(settings, auto.scan);
                if (options?.freshEvidence && typeof window !== "undefined") {
                    window.localStorage.removeItem(key);
                }

                engine = new ScanEngine({
                    ...base,
                    scan: auto.scan,
                    symbols: auto.symbols,
                    ...(auto.scan.adaptive
                        ? {
                            shadowState: loadEvidence(key),
                            onShadowSave: (state: ShadowState) => saveEvidence(key, state),
                        }
                        : {}),
                });
            } else {
                engine = new TradingEngine({ ...base, symbol });
            }

            engineRef.current = engine;
            setSnapshot(EMPTY_SNAPSHOT);
            engine.start();
            return [];
        },
        [status, currency, symbol, send, log, remoteMode],
    );

    const stop = useCallback(async () => {
        if (remoteMode) {
            // Optimistically update UI immediately so Stop never appears frozen
            setSnapshot((current) => ({
                ...current,
                phase: EMPTY_SNAPSHOT.phase,
                haltReason: "Stopped by user.",
                decision: "Stopping background worker...",
            }));

            try {
                const response = await fetch("/api/worker", { method: "DELETE" });
                const data = await response.json().catch(() => ({}));
                if (!response.ok) {
                    setRemoteError(data.error || "Could not stop the remote worker.");
                } else {
                    setRemoteError(null);
                    setSnapshot((current) => ({
                        ...current,
                        phase: EMPTY_SNAPSHOT.phase,
                        haltReason: "Stopped by user.",
                        decision: "Background worker stopped.",
                    }));
                }
            } catch (error) {
                setRemoteError(error instanceof Error ? error.message : "Worker unavailable.");
            }
            return;
        }

        // Local mode: stop the engine, clear the ref so Start works again, and force UI snapshot to idle
        const engine = engineRef.current;
        if (engine) {
            try {
                engine.stop();
            } finally {
                engineRef.current = null;
            }
        }

        setSnapshot((current) => ({
            ...current,
            phase: EMPTY_SNAPSHOT.phase,
            haltReason: "Stopped by user.",
            decision: "Bot stopped.",
        }));
        log("Bot stopped by user.");
    }, [remoteMode, log]);

    return { snapshot, start, stop, resetEvidence, remoteError };
}
