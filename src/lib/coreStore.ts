import { EdgeBook, type RiskSnapshot, type ScanRow } from "../core";

/**
 * Browser persistence for the evidence-first engine.
 *  - Evidence (EdgeBook) is about the MARKET, so it is shared across accounts.
 *  - Risk state (daily loss, drawdown halt) is about the ACCOUNT, so it is keyed by account id.
 * Storage can be unavailable or corrupt; every function fails soft and the bot simply starts fresh.
 */

const EDGE_KEY = "deriv-bot:core:edge:v1";
const riskKey = (account: string) => `deriv-bot:core:risk:v1:${account}`;

export function loadEdgeBook(): EdgeBook {
    try {
        const raw = window.localStorage.getItem(EDGE_KEY);
        return raw ? EdgeBook.fromJSON(JSON.parse(raw)) : new EdgeBook();
    } catch {
        return new EdgeBook();
    }
}

export function saveEdgeBook(book: unknown): void {
    try { window.localStorage.setItem(EDGE_KEY, JSON.stringify(book)); } catch { /* storage full/blocked */ }
}

export function clearEdgeBook(): void {
    try { window.localStorage.removeItem(EDGE_KEY); } catch { /* ignore */ }
}

export function loadRisk(account: string): RiskSnapshot | undefined {
    try {
        const raw = window.localStorage.getItem(riskKey(account));
        if (!raw) return undefined;
        const s = JSON.parse(raw) as Partial<RiskSnapshot>;
        const ok = typeof s.dayKey === "string" && [s.dayStartBalance, s.dayTrades, s.peakBalance, s.consecutiveLosses, s.pausedUntil, s.lastTradeAt].every((x) => typeof x === "number" && Number.isFinite(x));
        return ok ? (s as RiskSnapshot) : undefined;
    } catch {
        return undefined;
    }
}

export function saveRisk(account: string, snap: RiskSnapshot): void {
    try { window.localStorage.setItem(riskKey(account), JSON.stringify(snap)); } catch { /* ignore */ }
}

export function clearRisk(account: string): void {
    try { window.localStorage.removeItem(riskKey(account)); } catch { /* ignore */ }
}

// ── last market scan (so a 3-minute scan is not lost on reload) ──
const SCAN_KEY = "deriv-bot:scan:v1";

export interface SavedScan {
    savedAt: number;
    plannedTests: number;
    rows: ScanRow[];
}

export function saveScan(scan: SavedScan): void {
    try { window.localStorage.setItem(SCAN_KEY, JSON.stringify(scan)); } catch { /* storage full/blocked */ }
}

/** Raw stored string (stable between calls while storage is unchanged, as useSyncExternalStore requires). */
export function readScanRaw(): string | null {
    try { return window.localStorage.getItem(SCAN_KEY); } catch { return null; }
}

export function parseScan(raw: string | null): SavedScan | null {
    try {
        if (!raw) return null;
        const s = JSON.parse(raw) as Partial<SavedScan>;
        const ok = typeof s.savedAt === "number" && typeof s.plannedTests === "number" && Array.isArray(s.rows)
            && s.rows.every((r) => r && typeof r.symbol === "string" && typeof r.status === "string" && typeof r.horizonTicks === "number" && Array.isArray(r.reports));
        return ok ? (s as SavedScan) : null;
    } catch {
        return null;
    }
}

export function loadScan(): SavedScan | null {
    return parseScan(readScanRaw());
}
