import { edgeKey, proofFor, type EdgeAssessment, type EdgeBook } from "./edge-book";
import { classifyRegime, type RegimeReading } from "./regime";
import type { RiskGuard } from "./risk";
import { STRATEGIES } from "./strategies";
import type { Side, Strategy } from "./types";

export type Mode = "paper" | "live";

export interface Check {
    name: string;
    pass: boolean;
    detail: string;
}

export interface DecideInput {
    symbol: string;
    /** Oldest first, last = current tick. */
    prices: readonly number[];
    horizonTicks: number;
    /** Profit per unit stake from the CURRENT proposal quote. */
    payoutRatio: number;
    now: number;
    mode: Mode;
    balance: number;
    edgeBook: EdgeBook;
    risk: RiskGuard;
    /** Reject quotes whose payout is too thin to ever beat. Default 0.80. */
    minPayoutRatio?: number;
    strategies?: readonly Strategy[];
}

export interface Decision {
    action: "TRADE" | "WAIT";
    side: Side | null;
    strategyId: string | null;
    stake: number | null;
    mode: Mode;
    headline: string;
    regime: RegimeReading;
    edge: EdgeAssessment | null;
    /** Ordered, human-readable pipeline for the UI ("why did / didn't it trade?"). */
    checks: Check[];
}

/**
 * THE decision function. One path, in order:
 *   data -> regime -> strategy signals -> conflict -> evidence gate -> payout -> risk -> stake.
 * Any failed step yields WAIT with the reason. There are no scores to tune and no way to bypass the evidence gate
 * in live mode. Paper mode trades anything not retired so that evidence can accumulate at zero cost.
 */
export function decide(input: DecideInput): Decision {
    const checks: Check[] = [];
    const strategies = input.strategies ?? STRATEGIES;
    const regime = classifyRegime(input.prices);
    const wait = (headline: string, edge: EdgeAssessment | null = null, strategyId: string | null = null): Decision => ({
        action: "WAIT", side: null, strategyId, stake: null, mode: input.mode, headline, regime, edge, checks,
    });

    const dataOk = regime.regime !== "insufficient" || input.prices.length >= 80;
    checks.push({ name: "Market data", pass: dataOk, detail: dataOk ? `${input.prices.length} ticks loaded.` : regime.detail });
    if (!dataOk) return wait(`Waiting for data: ${regime.detail}`);

    const minPayout = input.minPayoutRatio ?? 0.8;
    const payoutOk = input.payoutRatio >= minPayout;
    checks.push({ name: "Payout", pass: payoutOk, detail: `Pays ${(input.payoutRatio * 100).toFixed(0)}% profit on a win (minimum ${(minPayout * 100).toFixed(0)}%).` });
    if (!payoutOk) return wait("Payout too thin to have a realistic chance of beating break-even.");

    const tradable = regime.regime !== "volatile" && regime.regime !== "insufficient";
    checks.push({ name: "Market regime", pass: tradable, detail: regime.detail });
    if (!tradable) return wait(`Standing aside: ${regime.detail}`);

    const fired = strategies
        .filter((s) => s.regimes.includes(regime.regime) && input.prices.length >= s.minHistory)
        .map((s) => ({ s, sig: s.signal(input.prices) }))
        .filter((x): x is { s: Strategy; sig: NonNullable<typeof x.sig> } => x.sig !== null);
    checks.push({ name: "Setup", pass: fired.length > 0, detail: fired.length ? fired.map((f) => `${f.s.label}: ${f.sig.side}`).join("; ") : "No setup is complete." });
    if (!fired.length) return wait("No setup yet. Patience is part of the edge.");

    const sides = new Set(fired.map((f) => f.sig.side));
    const agree = sides.size === 1;
    checks.push({ name: "Agreement", pass: agree, detail: agree ? "All active setups point the same way." : "Setups conflict; standing aside." });
    if (!agree) return wait("Strategies disagree, so there is no clear trade.");

    // Evidence gate: choose the candidate with the best measured margin that is allowed in this mode.
    const scored = fired.map((f) => {
        const edge = input.edgeBook.assess(edgeKey(input.symbol, f.s.id, input.horizonTicks), input.payoutRatio, proofFor(f.s));
        const allowed = input.mode === "live" ? edge.status === "proven" : edge.status !== "retired";
        return { ...f, edge, allowed };
    });
    const eligible = scored.filter((x) => x.allowed).sort((a, b) => (b.edge.margin ?? -1) - (a.edge.margin ?? -1));
    const best = eligible[0];
    if (!best) {
        const top = scored[0];
        checks.push({ name: "Evidence", pass: false, detail: `${top.s.label} is ${top.edge.status}. ${top.edge.detail}` });
        return wait(input.mode === "live" ? `${top.s.label} has a setup, but it has not proven an edge, so no real money is risked.` : `${top.s.label} is retired.`, top.edge, top.s.id);
    }
    checks.push({ name: "Evidence", pass: true, detail: `${best.s.label}: ${best.edge.detail}` });

    const rc = input.risk.check(input.now, input.balance);
    checks.push({ name: "Risk limits", pass: rc.ok, detail: rc.ok ? "Within all limits." : rc.reason });
    if (!rc.ok) return wait(rc.reason, best.edge, best.s.id);

    const lower = best.edge.status === "proven" ? best.edge.lower : null;
    const stake = input.risk.stake(input.balance, lower, input.payoutRatio);
    checks.push({ name: "Stake", pass: true, detail: `$${stake.toFixed(2)} (${((stake / input.balance) * 100).toFixed(2)}% of balance).` });

    return {
        action: "TRADE", side: best.sig.side, strategyId: best.s.id, stake, mode: input.mode,
        headline: `${best.sig.side === "CALL" ? "Higher" : "Lower"} via ${best.s.label}${input.mode === "paper" ? " (paper)" : ""}: ${best.sig.reason}`,
        regime, edge: best.edge, checks,
    };
}
