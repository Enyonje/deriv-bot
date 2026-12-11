import { Pool } from "pg";
import type { BotSettings, ScanSettings } from "../strategy/settings";
import { encryptWorkerValue } from "./workerCrypto";
import { EMPTY_WORKER_STATUS, WORKER_ONLINE_WINDOW_SEC, type WorkerStatus } from "./workerTypes";

/** Server-side only. Talks to the same database the background worker polls. */

export interface WorkerAccount {
    appId: string;
    pat: string;
    accountId: string;
    symbol: string;
    accountType: "demo" | "real";
}

export interface WorkerRunConfig {
    settings: BotSettings;
    scan: ScanSettings;
    symbols: string[];
    currency: string;
}

export type CommandResult = { ok: true } | { ok: false; code: number; error: string };

const MISSING_TABLE = "42P01";
const CONNECTION_CODES = new Set(["08000", "08003", "08006", "57P01", "57P02", "57P03", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"]);

/** True when the web API cannot reach its configured PostgreSQL database. */
export function isWorkerDatabaseUnavailable(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const value = err as { code?: string; message?: string };
    if (value.code && CONNECTION_CODES.has(value.code)) return true;
    const message = (value.message ?? "").toLowerCase();
    return message.includes("timeout exceeded when trying to connect") ||
        message.includes("connection terminated unexpectedly") ||
        message.includes("connection refused") || message.includes("connection timeout");
}

export function workerConfigured(): boolean {
    const url = process.env.WORKER_DATABASE_URL || process.env.DATABASE_URL;
    return Boolean(url) && (process.env.WORKER_ENCRYPTION_KEY?.length ?? 0) >= 32;
}

let pool: Pool | null = null;
function getPool(): Pool {
    if (!pool) {
        pool = new Pool({
            connectionString: process.env.WORKER_DATABASE_URL || process.env.DATABASE_URL,
            ssl: process.env.PGSSLMODE === "disable" ? false : { rejectUnauthorized: false },
            max: 2,
            idleTimeoutMillis: 10_000,
            connectionTimeoutMillis: 15_000,
        });
        pool.on("error", (err) => console.error("[worker-db] pool error:", err.message));
    }
    return pool;
}

function isMissingTable(err: unknown): boolean {
    return typeof err === "object" && err !== null && (err as { code?: string }).code === MISSING_TABLE;
}

const NOT_INITIALISED: CommandResult = {
    ok: false,
    code: 503,
    error: "The background worker has not initialised its database yet. Start the worker once (npm run worker), then try again.",
};

/** Queues a start command. Refuses if the worker is offline or the single slot is taken. */
export async function queueStart(account: WorkerAccount, config: WorkerRunConfig): Promise<CommandResult> {
    let client: import("pg").PoolClient | null = null;
    try {
        client = await getPool().connect();
        await client.query("BEGIN");
        await client.query("INSERT INTO bot_runtime(id) VALUES(1) ON CONFLICT(id) DO NOTHING");
        const { rows } = await client.query(
            `SELECT desired_running, account_id,
                    EXTRACT(EPOCH FROM (NOW() - worker_heartbeat_at)) AS heartbeat_age
             FROM bot_runtime WHERE id=1 FOR UPDATE`,
        );
        const row = rows[0];
        const age = row?.heartbeat_age === null || row?.heartbeat_age === undefined ? null : Number(row.heartbeat_age);

        if (age === null || age > WORKER_ONLINE_WINDOW_SEC) {
            await client.query("ROLLBACK");
            return { ok: false, code: 503, error: "The background worker is offline. Start it on your server, then try again." };
        }
        if (row.desired_running) {
            await client.query("ROLLBACK");
            return {
                ok: false,
                code: 409,
                error: row.account_id === account.accountId ? "A background bot is already running for this account." : "The background worker is busy with another account.",
            };
        }

        // A fresh snapshot and log so the dashboard never shows a previous session's numbers.
        await client.query(
            `UPDATE bot_runtime
             SET desired_running=true, status='starting',
                 account_ciphertext=$1, account_id=$2, account_type=$3, config=$4::jsonb,
                 snapshot='{"phase":"stopped","trades":[]}'::jsonb, logs='[]'::jsonb,
                 updated_at=NOW()
             WHERE id=1`,
            [encryptWorkerValue(account), account.accountId, account.accountType, JSON.stringify(config)],
        );
        await client.query("COMMIT");
        return { ok: true };
    } catch (err) {
        await client?.query("ROLLBACK").catch(() => undefined);
        if (isMissingTable(err)) return NOT_INITIALISED;
        throw err;
    } finally {
        client?.release();
    }
}

/** Queues a stop. The worker settles any open contract first, then disconnects. */
export async function queueStop(accountId: string): Promise<CommandResult> {
    try {
        const res = await getPool().query(
            `UPDATE bot_runtime
             SET desired_running=false, account_ciphertext=NULL, updated_at=NOW()
             WHERE id=1 AND (account_id IS NULL OR account_id=$1)`,
            [accountId],
        );
        if (res.rowCount === 0) return { ok: false, code: 409, error: "The background worker belongs to a different account." };
        return { ok: true };
    } catch (err) {
        if (isMissingTable(err)) return NOT_INITIALISED;
        throw err;
    }
}

export async function readWorkerStatus(accountId: string): Promise<WorkerStatus> {
    if (!workerConfigured()) return { ...EMPTY_WORKER_STATUS };
    try {
        const { rows } = await getPool().query(
            `SELECT desired_running, status, account_id, snapshot, logs, updated_at,
                    EXTRACT(EPOCH FROM (NOW() - worker_heartbeat_at)) AS heartbeat_age
             FROM bot_runtime WHERE id=1`,
        );
        const row = rows[0];
        if (!row) return { ...EMPTY_WORKER_STATUS, configured: true, initialised: true, status: "stopped" };

        const age = row.heartbeat_age === null || row.heartbeat_age === undefined ? null : Number(row.heartbeat_age);
        const mine = !row.account_id || row.account_id === accountId;
        const snap = (row.snapshot ?? {}) as Record<string, any>;
        return {
            configured: true,
            initialised: true,
            workerOnline: age !== null && age <= WORKER_ONLINE_WINDOW_SEC,
            heartbeatAgeSec: age === null ? null : Math.round(age),
            desiredRunning: Boolean(row.desired_running),
            status: String(row.status ?? "stopped"),
            mine,
            busyOther: !mine && Boolean(row.desired_running),
            phase: mine ? String(snap.phase ?? "stopped") : "stopped",
            haltReason: mine && typeof snap.haltReason === "string" ? snap.haltReason : null,
            stats: mine && snap.stats ? snap.stats : null,
            snapshot: mine && snap && typeof snap === "object" ? snap as import("../strategy/engine").BotSnapshot : null,
            trades: mine && Array.isArray(snap.trades) ? snap.trades.slice(-15) : [],
            logs: mine && Array.isArray(row.logs) ? (row.logs as string[]).slice(-30) : [],
            updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
        };
    } catch (err) {
        if (isMissingTable(err)) return { ...EMPTY_WORKER_STATUS, configured: true };
        throw err;
    }
}
