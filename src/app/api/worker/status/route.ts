import { readAccount } from "@/lib/credentials";
import { jsonError, jsonOk } from "@/lib/http";
import { readWorkerStatus } from "@/lib/workerDb";

/** Background worker state for the connected account. Never includes credentials. */
export async function GET() {
    try {
        const account = await readAccount();
        if (!account) return jsonError(401, "No Deriv account connected.");
        return jsonOk(await readWorkerStatus(account.accountId));
    } catch (err) {
        console.error("[worker/status] failed:", err instanceof Error ? err.message : err);
        return jsonError(500, "Could not read the background worker status.", true);
    }
}
