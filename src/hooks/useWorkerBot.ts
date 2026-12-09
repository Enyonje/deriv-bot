"use client";

import { useCallback, useEffect, useState } from "react";
import type { BotSettings, ScanSettings } from "../strategy/settings";
import { EMPTY_WORKER_STATUS, type WorkerStatus } from "../lib/workerTypes";

export interface WorkerStartPayload {
    settings: BotSettings;
    scan: ScanSettings;
    symbols: string[];
    currency: string;
    acknowledgedReal?: boolean;
}

async function readError(res: Response, fallback: string): Promise<string> {
    const body = await res.json().catch(() => null);
    return typeof body?.error === "string" ? body.error : fallback;
}

/** Control and status for the server-side background bot. */
export function useWorkerBot() {
    const [status, setStatus] = useState<WorkerStatus>(EMPTY_WORKER_STATUS);
    const [loaded, setLoaded] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const refresh = useCallback(async () => {
        try {
            const res = await fetch("/api/worker/status", { cache: "no-store" });
            if (!res.ok) throw new Error(await readError(res, "Could not read the background worker."));
            setStatus((await res.json()) as WorkerStatus);
            setError(null);
        } catch (e) {
            setError(e instanceof Error ? e.message : "Could not read the background worker.");
        } finally {
            setLoaded(true);
        }
    }, []);

    const active = status.mine && status.desiredRunning;
    const pollMs = !status.configured && loaded ? 60_000 : active ? 3_000 : 8_000;

    useEffect(() => {
        void refresh();
        const id = setInterval(() => void refresh(), pollMs);
        return () => clearInterval(id);
    }, [refresh, pollMs]);

    /** Returns a list of problems; empty means the command was queued. */
    const start = useCallback(
        async (payload: WorkerStartPayload): Promise<string[]> => {
            setBusy(true);
            try {
                const res = await fetch("/api/worker/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
                if (!res.ok) return [await readError(res, "Could not start the background bot.")];
                await refresh();
                return [];
            } catch {
                return ["Could not reach the server."];
            } finally {
                setBusy(false);
            }
        },
        [refresh],
    );

    const stop = useCallback(async (): Promise<string[]> => {
        setBusy(true);
        try {
            const res = await fetch("/api/worker/stop", { method: "POST" });
            if (!res.ok) return [await readError(res, "Could not stop the background bot.")];
            await refresh();
            return [];
        } catch {
            return ["Could not reach the server."];
        } finally {
            setBusy(false);
        }
    }, [refresh]);

    return { status, loaded, busy, error, active, start, stop, refresh };
}
