import { readAccount } from "@/lib/credentials";
import { isSameOrigin, jsonError, jsonOk } from "@/lib/http";
import { isWorkerDatabaseUnavailable, queueStop, workerConfigured } from "@/lib/workerDb";

/** Asks the worker to stop. It finishes settling any open contract before disconnecting. */
export async function POST(req: Request) {
    if (!isSameOrigin(req)) return jsonError(403, "Cross-origin request blocked.");
    try {
        const account = await readAccount();
        if (!account) return jsonError(401, "No Deriv account connected.");
        if (!workerConfigured()) return jsonError(503, "The background worker is not configured on this server.");

        const result = await queueStop(account.accountId);
        if (!result.ok) return jsonError(result.code, result.error);
        return jsonOk({ ok: true });
    } catch (err) {
        console.error("[worker/stop] failed:", err instanceof Error ? `${err.name} (${(err as NodeJS.ErrnoException).code ?? "no-code"}): ${err.message}` : err);
        if (isWorkerDatabaseUnavailable(err)) {
            return jsonError(503, "The web server cannot connect to the worker PostgreSQL database. Check WORKER_DATABASE_URL (or DATABASE_URL).", true);
        }
        return jsonError(500, "Could not send the stop command. Check the web deployment logs for [worker/stop].", true);
    }
}
