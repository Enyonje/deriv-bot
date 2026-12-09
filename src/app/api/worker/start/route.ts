import { isRealAccountAllowed } from "@/lib/config";
import { readAccount } from "@/lib/credentials";
import { isSameOrigin, jsonError, jsonOk } from "@/lib/http";
import { isWorkerDatabaseUnavailable, queueStart, workerConfigured, type WorkerRunConfig } from "@/lib/workerDb";
import { DEFAULT_SCAN_SETTINGS, DEFAULT_SETTINGS, validateScanSettings, validateSettings, type BotSettings, type ScanSettings } from "@/strategy/settings";

const SYMBOL_RE = /^[A-Za-z0-9_]{1,32}$/;
const CURRENCY_RE = /^[A-Za-z]{2,10}$/;

/** Keeps only the known keys, so nothing unexpected is stored or executed by the worker. */
function pick<T extends object>(template: T, input: unknown): T {
    const src = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
    return Object.fromEntries(Object.keys(template).map((k) => [k, src[k]])) as T;
}

/**
 * Hands the bot's settings and the account's credentials (encrypted) to the background worker.
 * The token never reaches the browser and is not written anywhere in plain text.
 */
export async function POST(req: Request) {
    if (!isSameOrigin(req)) return jsonError(403, "Cross-origin request blocked.");

    try {
        const account = await readAccount();
        if (!account) return jsonError(401, "No Deriv account connected.");
        if (!workerConfigured()) return jsonError(503, "The background worker is not configured on this server.");

        const body = await req.json().catch(() => null);
        if (!body || typeof body !== "object") return jsonError(400, "Invalid request body.");

        if (account.accountType === "real") {
            if (!isRealAccountAllowed()) return jsonError(403, "Real-money trading is disabled on this deployment.");
            if (body.acknowledgedReal !== true) return jsonError(400, "Acknowledge the real-account risk warning first.");
        }

        const settings = pick<BotSettings>(DEFAULT_SETTINGS, body.settings);
        const scan = pick<ScanSettings>(DEFAULT_SCAN_SETTINGS, body.scan);
        const symbols: string[] = Array.isArray(body.symbols) ? body.symbols.map(String) : [];
        const currency = String(body.currency ?? "").toUpperCase();

        const problems = [
            ...validateSettings(settings),
            ...validateScanSettings(scan),
            ...(!scan.adaptive ? ["Background trading requires adaptive mode to be switched on."] : []),
            ...(symbols.length === 0 || symbols.length > 10 ? ["Choose between 1 and 10 markets for the background bot."] : []),
            ...(symbols.some((s) => !SYMBOL_RE.test(s)) ? ["One of the market symbols is invalid."] : []),
            ...(!CURRENCY_RE.test(currency) ? ["Account currency is missing."] : []),
        ];
        if (problems.length) return jsonError(400, problems.join(" "));

        const config: WorkerRunConfig = { settings, scan, symbols, currency };
        const result = await queueStart(
            { appId: account.appId, pat: account.pat, accountId: account.accountId, symbol: account.symbol, accountType: account.accountType },
            config,
        );
        if (!result.ok) return jsonError(result.code, result.error);
        return jsonOk({ ok: true });
    } catch (err) {
        console.error("[worker/start] failed:", err instanceof Error ? `${err.name} (${(err as NodeJS.ErrnoException).code ?? "no-code"}): ${err.message}` : err);
        if (isWorkerDatabaseUnavailable(err)) {
            return jsonError(503, "The web server cannot connect to the worker PostgreSQL database. Check that WORKER_DATABASE_URL (or DATABASE_URL) points to the same reachable Neon database used by the worker.", true);
        }
        return jsonError(500, "Could not send the start command. Check the web deployment logs for [worker/start].", true);
    }
}
