import { isRealAccountAllowed } from "@/lib/config";
import { readAccount } from "@/lib/credentials";
import { isSameOrigin, jsonError, jsonOk } from "@/lib/http";
import {
    isWorkerDatabaseUnavailable,
    queueStart,
    workerConfigured,
    type WorkerRunConfig,
} from "@/lib/workerDb";
import {
    DEFAULT_SCAN_SETTINGS,
    DEFAULT_SETTINGS,
    validateScanSettings,
    validateSettings,
    type BotSettings,
    type ScanSettings,
} from "@/strategy/settings";
import { ALL_STRATEGY_IDS, type StrategyId } from "@/strategy/strategies";

const SYMBOL_RE = /^[A-Za-z0-9_]{1,32}$/;
const CURRENCY_RE = /^[A-Za-z]{2,10}$/;
const MAX_WORKER_SYMBOLS = 10;

/** Keeps only the known keys, so nothing unexpected is stored or executed by the worker. */
function pick<T extends object>(template: T, input: unknown): T {
    const src = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    return Object.fromEntries(
        Object.keys(template).map((k) => [k, src[k] !== undefined ? src[k] : (template as Record<string, unknown>)[k]])
    ) as T;
}

function sanitizeAllowedStrategies(input: unknown): StrategyId[] | undefined {
    if (!Array.isArray(input)) return undefined;
    const valid = ALL_STRATEGY_IDS.filter((id) => input.includes(id));
    return valid.length > 0 ? valid : undefined;
}

export async function POST(req: Request) {
    if (!isSameOrigin(req)) return jsonError(403, "Cross-origin request blocked.");

    try {
        const account = await readAccount();
        if (!account) return jsonError(401, "No Deriv account connected.");
        if (!workerConfigured()) {
            return jsonError(503, "The background worker is not configured on this server.");
        }

        const body = await req.json().catch(() => null);
        if (!body || typeof body !== "object") {
            return jsonError(400, "Invalid request body.");
        }

        const rawBody = body as Record<string, unknown>;

        if (account.accountType === "real") {
            if (!isRealAccountAllowed()) {
                return jsonError(403, "Real-money trading is disabled on this deployment.");
            }
            if (rawBody.acknowledgedReal !== true) {
                return jsonError(400, "Acknowledge the real-account risk warning first.");
            }
        }

        const settings = pick<BotSettings>(DEFAULT_SETTINGS, rawBody.settings);
        const baseScan = pick<ScanSettings>(DEFAULT_SCAN_SETTINGS, rawBody.scan);
        const allowedStrategies = sanitizeAllowedStrategies(
            (rawBody.scan as Record<string, unknown> | undefined)?.allowedStrategies
        );

        const scan: ScanSettings & { allowedStrategies?: StrategyId[] } = {
            ...baseScan,
            ...(allowedStrategies ? { allowedStrategies } : {}),
        };

        const rawSymbols = Array.isArray(rawBody.symbols) ? rawBody.symbols.map(String) : [];
        const symbols = [...new Set(rawSymbols.map((s) => s.trim()).filter(Boolean))];
        const currency = String(rawBody.currency ?? "").trim().toUpperCase();

        const problems = [
            ...validateSettings(settings),
            ...validateScanSettings(scan),
            ...(!scan.adaptive ? ["Background trading requires adaptive mode to be switched on."] : []),
            ...(symbols.length === 0 || symbols.length > MAX_WORKER_SYMBOLS
                ? [`Choose between 1 and ${MAX_WORKER_SYMBOLS} markets for the background bot.`]
                : []),
            ...(symbols.some((s) => !SYMBOL_RE.test(s)) ? ["One of the market symbols is invalid."] : []),
            ...(!CURRENCY_RE.test(currency) ? ["Account currency is missing."] : []),
        ];

        if (problems.length) return jsonError(400, problems.join(" "));

        const config: WorkerRunConfig = { settings, scan, symbols, currency };
        const result = await queueStart(
            {
                appId: account.appId,
                pat: account.pat,
                accountId: account.accountId,
                symbol: account.symbol,
                accountType: account.accountType,
            },
            config,
        );

        if (!result.ok) return jsonError(result.code, result.error);
        return jsonOk({ ok: true });
    } catch (err) {
        console.error(
            "[worker/start] failed:",
            err instanceof Error
                ? `${err.name} (${(err as NodeJS.ErrnoException).code ?? "no-code"}): ${err.message}`
                : err,
        );
        if (isWorkerDatabaseUnavailable(err)) {
            return jsonError(
                503,
                "The web server cannot connect to the worker PostgreSQL database. Check that WORKER_DATABASE_URL (or DATABASE_URL) points to the same reachable Neon database used by the worker.",
                true,
            );
        }
        return jsonError(
            500,
            "Could not send the start command. Check the web deployment logs for [worker/start].",
            true,
        );
    }
}