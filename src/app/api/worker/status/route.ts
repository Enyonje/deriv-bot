import { readAccount } from "@/lib/credentials";
import { jsonError, jsonOk } from "@/lib/http";
import { isWorkerDatabaseUnavailable, readWorkerStatus } from "@/lib/workerDb";

/** Background worker state for the connected account. Never includes credentials. */
export async function GET() {
    try {
        const account = await readAccount();
        if (!account) return jsonError(401, "No Deriv account connected.");
        return jsonOk(await readWorkerStatus(account.accountId));
    } catch (err) {
        console.error("[worker/status] failed:", err instanceof Error ? `${err.name} (${(err as NodeJS.ErrnoException).code ?? "no-code"}): ${err.message}` : err);
        if (isWorkerDatabaseUnavailable(err)) {
            return jsonError(503, "The web server cannot connect to the worker PostgreSQL database. Check that WORKER_DATABASE_URL (or DATABASE_URL) points to the same reachable Neon database used by the worker.", true);
        }
        return jsonError(500, "Could not read the background worker status. Check the web deployment logs for [worker/status].", true);
    }
}
