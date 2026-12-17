import { adjustedConfidence } from "./math";
import { STRATEGIES } from "./strategies";
import type { BacktestReport } from "./backtest";

/**
 * Pure helpers for scanning many markets. Scanning is a data-mining exercise: test enough markets and some
 * strategy will "win" by luck. Every backtest in a scan therefore uses a confidence level corrected for the
 * TOTAL number of tests planned, and a scan result is only ever a shortlist for forward (paper) confirmation.
 */

export type ScanStatus = "ok" | "no_tick_contract" | "closed" | "no_data" | "error" | "cancelled";

export interface ScanRow {
    symbol: string;
    name: string;
    market: string;
    horizonTicks: number;
    status: ScanStatus;
    /** Profit per unit stake on a win; the WORSE of the Higher/Lower quotes, so break-even is never flattered. */
    payoutRatio: number | null;
    breakeven: number | null;
    ticks: number;
    reports: BacktestReport[];
    /** Report with the smallest gap to (or biggest margin over) break-even. */
    best: BacktestReport | null;
    /** True when at least one strategy beat break-even out-of-sample at the multiple-testing-adjusted bar. */
    candidate: boolean;
    note: string;
}

export const plannedTests = (markets: number, horizons: number, strategies = STRATEGIES.length): number => Math.max(1, markets * horizons * strategies);

/** Fluke-probability statement for the whole scan (family-wise error rate). */
export function scanConfidenceNote(tests: number, baseConfidence = 0.95): string {
    const adj = adjustedConfidence(baseConfidence, tests);
    return `${tests} tests at ${(adj * 100).toFixed(2)}% confidence each, so the chance that ANY pass is pure luck is at most ${((1 - baseConfidence) * 100).toFixed(0)}%.`;
}

/** Margin of the OOS lower bound over break-even (positive = edge). Null if nothing measurable. */
export function marginOf(r: BacktestReport): number | null {
    const lb = r.outOfSample.lower;
    return lb === null ? null : lb - r.breakeven;
}

export function bestReport(reports: readonly BacktestReport[]): BacktestReport | null {
    let best: BacktestReport | null = null;
    let bestM = -Infinity;
    for (const r of reports) {
        const m = marginOf(r);
        if (m !== null && m > bestM) { best = r; bestM = m; }
    }
    return best;
}

export function makeRow(base: Pick<ScanRow, "symbol" | "name" | "market" | "horizonTicks">, status: ScanStatus, note: string, extra: Partial<ScanRow> = {}): ScanRow {
    const reports = extra.reports ?? [];
    return {
        ...base, status, payoutRatio: null, breakeven: null, ticks: 0, reports, best: bestReport(reports),
        candidate: reports.some((r) => r.passes), note, ...extra,
    };
}

export type ScanSort = "evidence" | "payout";

/**
 * "evidence": candidates first (largest margin), then measurable markets closest to passing, then the rest.
 * "payout": cheapest break-even first (the only thing a trader can control for certain), unusable markets last.
 */
export function rankRows(rows: readonly ScanRow[], sort: ScanSort): ScanRow[] {
    const usable = (r: ScanRow) => r.status === "ok" && r.breakeven !== null;
    const score = (r: ScanRow) => (r.best ? marginOf(r.best) ?? -1 : -1);
    return [...rows].sort((a, b) => {
        if (usable(a) !== usable(b)) return usable(a) ? -1 : 1;
        if (!usable(a)) return a.symbol.localeCompare(b.symbol);
        if (sort === "payout") return (a.breakeven! - b.breakeven!) || (score(b) - score(a));
        if (a.candidate !== b.candidate) return a.candidate ? -1 : 1;
        return (score(b) - score(a)) || (a.breakeven! - b.breakeven!);
    });
}

export interface ScanSummary {
    markets: number;
    usable: number;
    notOffered: number;
    closed: number;
    failed: number;
    candidates: number;
    bestPayout: { symbol: string; payoutRatio: number } | null;
}

export function summarize(rows: readonly ScanRow[]): ScanSummary {
    const symbols = new Set(rows.map((r) => r.symbol));
    const ok = rows.filter((r) => r.status === "ok");
    const best = ok.reduce<ScanRow | null>((a, r) => (r.payoutRatio !== null && (!a || r.payoutRatio > a.payoutRatio!) ? r : a), null);
    return {
        markets: symbols.size,
        usable: new Set(ok.map((r) => r.symbol)).size,
        notOffered: rows.filter((r) => r.status === "no_tick_contract").length,
        closed: rows.filter((r) => r.status === "closed").length,
        failed: rows.filter((r) => r.status === "error" || r.status === "no_data").length,
        candidates: rows.filter((r) => r.candidate).length,
        bestPayout: best ? { symbol: best.symbol, payoutRatio: best.payoutRatio! } : null,
    };
}

/** CSV for traders who want to analyse the scan elsewhere. */
export function rowsToCsv(rows: readonly ScanRow[]): string {
    const head = ["symbol", "name", "market", "horizon_ticks", "status", "payout_profit_pct", "breakeven_pct", "ticks", "best_strategy", "oos_trades", "oos_win_pct", "oos_lower_pct", "oos_ev_per_stake", "candidate", "note"];
    const esc = (v: unknown) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const p = (x: number | null | undefined) => (x === null || x === undefined ? "" : (x * 100).toFixed(2));
    const lines = rows.map((r) => [
        r.symbol, r.name, r.market, r.horizonTicks, r.status, p(r.payoutRatio), p(r.breakeven), r.ticks, r.best?.strategyId ?? "",
        r.best?.outOfSample.tally.n ?? "", p(r.best?.outOfSample.winRate), p(r.best?.outOfSample.lower),
        r.best?.outOfSample.expectancyPerStake?.toFixed(4) ?? "", r.candidate, r.note,
    ].map(esc).join(","));
    return [head.join(","), ...lines].join("\n");
}
