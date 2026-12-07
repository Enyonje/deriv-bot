export class ConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ConfigError";
    }
}

const ACCOUNT_TYPES = ["demo", "real"] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

export interface DerivConfig {
    apiBase: string;
    appId: string;
    pat: string;
    accountId: string;
    accountType: AccountType;
    symbol: string;
}

function required(name: string): string {
    const value = process.env[name]?.trim();
    if (!value) {
        throw new ConfigError(`Missing required environment variable ${name}`);
    }
    return value;
}

/** Checks if real account trading is explicitly enabled via environment variables. */
export function isRealAccountAllowed(): boolean {
    return process.env.DERIV_ALLOW_REAL?.trim() === "true";
}

/** Returns the maximum session age in seconds. Defaults to 24 hours (86400s) if not specified. */
export function getSessionMaxAgeSeconds(): number {
    const raw = (process.env.SESSION_MAX_AGE || process.env.DERIV_SESSION_MAX_AGE)?.trim();
    if (raw && /^\d+$/.test(raw)) {
        const parsed = Number(raw);
        if (Number.isSafeInteger(parsed) && parsed > 0) {
            return parsed;
        }
    }
    return 86400;
}

/** Reads and validates the Deriv API base HTTPS URL at request time. */
export function getApiBase(): string {
    const apiBase = required("DERIV_API_BASE").replace(/\/+$/, "");
    let parsed: URL;
    try {
        parsed = new URL(apiBase);
    } catch {
        throw new ConfigError("DERIV_API_BASE must be a valid URL");
    }
    if (parsed.protocol !== "https:") {
        throw new ConfigError("DERIV_API_BASE must use https");
    }
    return apiBase;
}

/** Reads and validates server-side fallback credentials at request time. */
export function getConfig(): DerivConfig {
    const apiBase = getApiBase();

    const rawAccountType = required("DERIV_ACCOUNT_TYPE").toLowerCase();
    if (!(ACCOUNT_TYPES as readonly string[]).includes(rawAccountType)) {
        throw new ConfigError("DERIV_ACCOUNT_TYPE must be 'demo' or 'real'");
    }
    const accountType = rawAccountType as AccountType;

    if (accountType === "real" && !isRealAccountAllowed()) {
        throw new ConfigError("DERIV_ACCOUNT_TYPE=real requires DERIV_ALLOW_REAL=true");
    }

    const symbol = required("DERIV_SYMBOL");
    if (!/^[A-Za-z0-9_]+$/.test(symbol)) {
        throw new ConfigError("DERIV_SYMBOL contains invalid characters");
    }

    return {
        apiBase,
        appId: required("DERIV_APP_ID"),
        pat: required("DERIV_PAT"),
        accountId: required("DERIV_ACCOUNT_ID"),
        accountType,
        symbol,
    };
}