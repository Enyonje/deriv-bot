import type { RiskStats } from "../strategy/risk";
import type { BotSnapshot, TradeRecord } from "../strategy/engine";

/** What the browser may know about the background worker. Never contains credentials. */
export interface WorkerStatus {
    /** Database + encryption key are configured on this deployment. */
    configured: boolean;
    /** The worker has created its tables at least once. */
    initialised: boolean;
    /** The worker sent a heartbeat recently. */
    workerOnline: boolean;
    heartbeatAgeSec: number | null;
    desiredRunning: boolean;
    status: string;
    /** The running (or last) background bot belongs to the connected account. */
    mine: boolean;
    /** A different account's bot currently holds the single worker slot. */
    busyOther: boolean;
    phase: string;
    haltReason: string | null;
    stats: RiskStats | null;
    /** Full authoritative snapshot emitted by the background ScanEngine. */
    snapshot: BotSnapshot | null;
    trades: TradeRecord[];
    logs: string[];
    updatedAt: string | null;
}

export const EMPTY_WORKER_STATUS: WorkerStatus = {
    configured: false,
    initialised: false,
    workerOnline: false,
    heartbeatAgeSec: null,
    desiredRunning: false,
    status: "unknown",
    mine: false,
    busyOther: false,
    phase: "stopped",
    haltReason: null,
    stats: null,
    snapshot: null,
    trades: [],
    logs: [],
    updatedAt: null,
};

/** Worker counts as online if it checked in within this window. */
export const WORKER_ONLINE_WINDOW_SEC = 45;
