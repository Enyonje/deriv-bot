"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { PRESETS, type Mode, type PresetId } from "../core";
import { clearRisk, loadEdgeBook, loadRisk, saveEdgeBook, saveRisk } from "../lib/coreStore";
import { CoreEngine } from "../strategy/coreEngine";
import { EMPTY_SNAPSHOT, type BotSnapshot } from "../strategy/engine";
import type { ConnectionStatus } from "./useDerivWebSocket";

interface Params {
    status: ConnectionStatus;
    currency: string | null;
    symbol: string;
    /** Used to scope the persisted risk state (daily loss / drawdown halt) to one account. */
    accountKey: string;
    balance: number | null;
    send: (payload: Record<string, unknown>) => boolean;
    // Deriv wire messages are untyped JSON; the same shape the other hooks use.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    addMessageListener: (listener: (msg: Record<string, any>) => void) => () => void;
    log: (message: string) => void;
}

/** Runs the evidence-first engine. Returns a list of problems from `start`; empty means it started. */
export function useCoreBot({ status, currency, symbol, accountKey, balance, send, addMessageListener, log }: Params) {
    const [snapshot, setSnapshot] = useState<BotSnapshot>(EMPTY_SNAPSHOT);
    const engineRef = useRef<CoreEngine | null>(null);
    const prevStatus = useRef<ConnectionStatus>(status);
    const balanceRef = useRef<number | null>(balance);
    useEffect(() => {
        balanceRef.current = balance;
    }, [balance]);

    useEffect(() => addMessageListener((msg) => engineRef.current?.handleMessage(msg)), [addMessageListener]);

    useEffect(() => {
        const was = prevStatus.current;
        prevStatus.current = status;
        const engine = engineRef.current;
        if (!engine) return;
        if (was === "connected" && status !== "connected") engine.onConnectionLost();
        if (was !== "connected" && status === "connected") engine.onConnectionRestored();
    }, [status]);

    const start = useCallback(
        (mode: Mode, presetId: PresetId, horizonTicks?: number): string[] => {
            if (status !== "connected") return ["Connect to Deriv first."];
            if (!currency) return ["Waiting for the account currency from Deriv. Try again in a moment."];
            if (engineRef.current?.isActive) return ["The bot is already running."];
            if (mode === "live" && !(balanceRef.current !== null && balanceRef.current > 0)) return ["Waiting for your account balance from Deriv. Try again in a moment."];

            const engine = new CoreEngine({
                symbol,
                currency,
                mode,
                preset: { ...PRESETS[presetId], horizonTicks: horizonTicks ?? PRESETS[presetId].horizonTicks },
                send,
                log,
                onChange: setSnapshot,
                getBalance: () => balanceRef.current,
                edgeBook: loadEdgeBook(),
                riskRestore: mode === "live" ? loadRisk(accountKey) : undefined,
                onPersist: ({ edge, risk }) => {
                    saveEdgeBook(edge);
                    if (mode === "live") saveRisk(accountKey, risk);
                },
            });
            engineRef.current = engine;
            setSnapshot(EMPTY_SNAPSHOT);
            engine.start();
            return [];
        },
        [status, currency, symbol, accountKey, send, log],
    );

    const stop = useCallback(() => engineRef.current?.stop(), []);

    /** Stops at once (used when the streamed market changes under the bot). */
    const abort = useCallback((reason: string) => engineRef.current?.abort(reason), []);

    /** Clears a saved drawdown halt / loss counters for this account (the user must choose to do this). */
    const resetRisk = useCallback(() => clearRisk(accountKey), [accountKey]);

    return { snapshot, start, stop, abort, resetRisk };
}
