import { breakevenWinRate, wilson, zOneSided } from "./math";
import { emptyTally, type Tally } from "./types";

/**
 * The EdgeBook is the app's memory of what has actually worked. A strategy may only risk real money
 * when BOTH a held-out backtest AND forward paper trading beat the break-even of the current payout.
 * If its recent results decay, it is retired automatically.
 */

export type EdgeStatus = "unproven" | "proving" | "proven" | "retired";

export interface EdgeRecord {
    backtestPassed: boolean;
    backtestAt: number | null;
    paper: Tally;
    live: Tally;
    /** Most recent outcomes (1 win / 0 loss), paper and live pooled, newest last. */
    recent: number[];
}

export interface EdgeAssessment {
    status: EdgeStatus;
    /** Pooled paper+live evidence. */
    n: number;
    winRate: number | null;
    /** Wilson lower bound (95% one-sided) of the pooled win rate, or null if no data. */
    lower: number | null;
    breakeven: number;
    /** lower - breakeven; positive means a measured edge. */
    margin: number | null;
    detail: string;
}

export const MIN_PAPER_TRADES = 100;
export const MIN_FORWARD_ONLY_TRADES = 200;
export const RETIRE_WINDOW = 100;
export const RETIRE_MIN_SAMPLE = 60;
const RECENT_CAP = 150;

/** What a strategy must show before it may trade real money. */
export interface ProofRequirements {
    needBacktest: boolean;
    minForward: number;
}
export const DEFAULT_PROOF: ProofRequirements = { needBacktest: true, minForward: MIN_PAPER_TRADES };
export const FORWARD_ONLY_PROOF: ProofRequirements = { needBacktest: false, minForward: MIN_FORWARD_ONLY_TRADES };
export const proofFor = (s: { forwardOnly?: boolean }): ProofRequirements => (s.forwardOnly ? FORWARD_ONLY_PROOF : DEFAULT_PROOF);

export const edgeKey = (symbol: string, strategyId: string, horizonTicks: number): string => `${symbol}|${strategyId}|${horizonTicks}`;

const blank = (): EdgeRecord => ({ backtestPassed: false, backtestAt: null, paper: emptyTally(), live: emptyTally(), recent: [] });

export class EdgeBook {
    private readonly rec = new Map<string, EdgeRecord>();

    get(key: string): EdgeRecord {
        let r = this.rec.get(key);
        if (!r) { r = blank(); this.rec.set(key, r); }
        return r;
    }

    recordBacktest(key: string, passed: boolean, at: number): void {
        const r = this.get(key);
        r.backtestPassed = passed;
        r.backtestAt = at;
    }

    recordOutcome(key: string, kind: "paper" | "live", won: boolean, payoutRatio: number): void {
        const r = this.get(key);
        const t = kind === "paper" ? r.paper : r.live;
        t.n++;
        if (won) { t.wins++; t.units += payoutRatio; } else { t.units -= 1; }
        r.recent.push(won ? 1 : 0);
        if (r.recent.length > RECENT_CAP) r.recent.shift();
    }

    /** Status is recomputed against the CURRENT payout, so a worse quote automatically raises the bar. */
    assess(key: string, payoutRatio: number, req: ProofRequirements = DEFAULT_PROOF): EdgeAssessment {
        const r = this.get(key);
        const breakeven = breakevenWinRate(payoutRatio);
        const n = r.paper.n + r.live.n;
        const wins = r.paper.wins + r.live.wins;
        const w = n > 0 ? wilson(wins, n, zOneSided(0.95)) : null;
        const winRate = n > 0 ? wins / n : null;
        const lower = w?.lower ?? null;
        const margin = lower === null ? null : lower - breakeven;

        const recent = r.recent.slice(-RETIRE_WINDOW);
        if (recent.length >= RETIRE_MIN_SAMPLE) {
            const rw = recent.reduce((a, b) => a + b, 0);
            const rb = wilson(rw, recent.length, zOneSided(0.95));
            if (rb && rb.upper < breakeven) {
                return { status: "retired", n, winRate, lower, breakeven, margin, detail: `Recent ${recent.length} trades are statistically below break-even; strategy retired.` };
            }
        }
        const paperOk = n >= req.minForward && lower !== null && lower > breakeven;
        const backtestOk = !req.needBacktest || r.backtestPassed;
        if (backtestOk && paperOk) {
            return { status: "proven", n, winRate, lower, breakeven, margin, detail: `Proven: lower bound ${(lower! * 100).toFixed(1)}% > break-even ${(breakeven * 100).toFixed(1)}% over ${n} forward trades.` };
        }
        if (backtestOk) {
            const need = Math.max(0, req.minForward - n);
            return { status: "proving", n, winRate, lower, breakeven, margin, detail: `${req.needBacktest ? "Backtest passed; n" : "N"}eeds ${need} more forward trades and a win-rate lower bound above ${(breakeven * 100).toFixed(1)}%.` };
        }
        return { status: "unproven", n, winRate, lower, breakeven, margin, detail: "No out-of-sample backtest edge yet." };
    }

    toJSON(): Record<string, EdgeRecord> {
        return Object.fromEntries(this.rec);
    }

    static fromJSON(data: unknown): EdgeBook {
        const book = new EdgeBook();
        if (data && typeof data === "object") {
            for (const [k, v] of Object.entries(data as Record<string, Partial<EdgeRecord>>)) {
                const r = blank();
                r.backtestPassed = v.backtestPassed === true;
                r.backtestAt = typeof v.backtestAt === "number" ? v.backtestAt : null;
                if (v.paper) r.paper = { ...emptyTally(), ...v.paper };
                if (v.live) r.live = { ...emptyTally(), ...v.live };
                if (Array.isArray(v.recent)) r.recent = v.recent.filter((x) => x === 0 || x === 1).slice(-RECENT_CAP);
                book.rec.set(k, r);
            }
        }
        return book;
    }
}
