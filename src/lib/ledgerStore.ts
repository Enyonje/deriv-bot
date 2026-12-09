import { StrategyLedger } from "../agents/unified-analyst";

const KEY = "deriv-bot:strategy-ledger:v1";
let ledger: StrategyLedger | null = null;
const listeners = new Set<() => void>();

/** Browser-persisted record of strategy results, shared by the analyst and the trading engines. */
export function getLedger(): StrategyLedger {
    if (ledger) return ledger;
    let initial: unknown = null;
    try {
        if (typeof window !== "undefined") initial = JSON.parse(window.localStorage.getItem(KEY) ?? "null");
    } catch {
        initial = null;
    }
    ledger = new StrategyLedger(initial as ConstructorParameters<typeof StrategyLedger>[0]);
    return ledger;
}

export function notifyLedgerChanged(): void {
    try {
        if (typeof window !== "undefined") window.localStorage.setItem(KEY, JSON.stringify(getLedger().toJSON()));
    } catch {
        /* storage unavailable: keep in memory */
    }
    listeners.forEach((l) => l());
}

export function resetLedger(): void {
    getLedger().clear();
    notifyLedgerChanged();
}

export function subscribeLedger(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
