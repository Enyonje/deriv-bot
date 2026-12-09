import { readAccount } from "@/lib/credentials";
import { isSameOrigin, jsonError, jsonOk } from "@/lib/http";
import { queueStop, workerConfigured } from "@/lib/workerDb";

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
        console.error("[worker/stop] failed:", err instanceof Error ? err.message : err);
        return jsonError(500, "Could not send the stop command.", true);
    }
}
