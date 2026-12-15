import { cappedKellyFraction } from "./math";

export interface RiskLimits {
    /** Max stake as % of balance for any single trade. */
    maxStakePct: number;
    /** Stop for the UTC day once losses reach this % of the day's opening balance. */
    maxDailyLossPct: number;
    /** Stop everything when balance falls this % below its peak. */
    maxDrawdownPct: number;
    /** After this many losses in a row, pause (never increase stake). */
    maxConsecutiveLosses: number;
    pauseMinutesAfterStreak: number;
    cooldownSeconds: number;
    maxTradesPerDay: number;
    /** Exchange minimum stake. */
    minStake: number;
    /** Absolute stake ceiling in account currency. */
    maxStake: number;
}

export type RiskCheck = { ok: true } | { ok: false; reason: string; hard: boolean };

export interface RiskSnapshot {
    dayKey: string;
    dayStartBalance: number;
    dayTrades: number;
    peakBalance: number;
    consecutiveLosses: number;
    pausedUntil: number;
    lastTradeAt: number;
    halted: string | null;
}

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * Portfolio-level protection. Design rules:
 *  - Stake NEVER increases after a loss (no martingale / recovery staking, by construction).
 *  - Size is a small fixed fraction of balance and only rises with a *proven* edge (capped fractional Kelly).
 *  - State is a plain snapshot so it can live on the server and survive reloads.
 */
export class RiskGuard {
    private s: RiskSnapshot;

    constructor(private readonly limits: RiskLimits, startBalance: number, now: number, restore?: RiskSnapshot) {
        if (!(startBalance > 0)) throw new Error("Starting balance must be positive.");
        if (limits.maxStakePct <= 0 || limits.maxStakePct > 10) throw new Error("maxStakePct must be in (0, 10].");
        this.s = restore ?? { dayKey: utcDay(now), dayStartBalance: startBalance, dayTrades: 0, peakBalance: startBalance, consecutiveLosses: 0, pausedUntil: 0, lastTradeAt: 0, halted: null };
    }

    snapshot(): RiskSnapshot { return { ...this.s }; }

    private rollDay(now: number, balance: number): void {
        const k = utcDay(now);
        if (k !== this.s.dayKey) {
            this.s.dayKey = k;
            this.s.dayStartBalance = balance;
            this.s.dayTrades = 0;
        }
    }

    check(now: number, balance: number): RiskCheck {
        this.rollDay(now, balance);
        this.s.peakBalance = Math.max(this.s.peakBalance, balance);
        const L = this.limits;
        if (this.s.halted) return { ok: false, reason: this.s.halted, hard: true };

        const dd = ((this.s.peakBalance - balance) / this.s.peakBalance) * 100;
        if (dd >= L.maxDrawdownPct) {
            this.s.halted = `Max drawdown ${L.maxDrawdownPct}% reached. Bot stopped; review before restarting.`;
            return { ok: false, reason: this.s.halted, hard: true };
        }
        const dayLoss = ((this.s.dayStartBalance - balance) / this.s.dayStartBalance) * 100;
        if (dayLoss >= L.maxDailyLossPct) return { ok: false, reason: `Daily loss limit ${L.maxDailyLossPct}% reached. Resumes tomorrow (UTC).`, hard: false };
        if (this.s.dayTrades >= L.maxTradesPerDay) return { ok: false, reason: `Daily trade limit (${L.maxTradesPerDay}) reached.`, hard: false };
        if (now < this.s.pausedUntil) return { ok: false, reason: `Paused after ${L.maxConsecutiveLosses} losses in a row; resumes in ${Math.ceil((this.s.pausedUntil - now) / 60000)} min.`, hard: false };
        if (now - this.s.lastTradeAt < L.cooldownSeconds * 1000) return { ok: false, reason: "Cooling down between trades.", hard: false };
        return { ok: true };
    }

    /**
     * Stake for the next trade. `lowerWinRate` is the evidence lower bound (null => no evidence => minimum stake,
     * which is what paper/learning trades use).
     */
    stake(balance: number, lowerWinRate: number | null, payoutRatio: number): number {
        const L = this.limits;
        const cap = L.maxStakePct / 100;
        const frac = lowerWinRate === null ? 0 : cappedKellyFraction(lowerWinRate, payoutRatio, 0.25, cap);
        const raw = frac > 0 ? balance * frac : L.minStake;
        const s = Math.min(Math.max(raw, L.minStake), L.maxStake, balance * cap);
        return Math.round(s * 100) / 100;
    }

    onOpen(now: number): void {
        this.s.lastTradeAt = now;
        this.s.dayTrades++;
    }

    onClose(profit: number, now: number): void {
        if (profit < 0) {
            this.s.consecutiveLosses++;
            if (this.s.consecutiveLosses >= this.limits.maxConsecutiveLosses) {
                this.s.pausedUntil = now + this.limits.pauseMinutesAfterStreak * 60000;
                this.s.consecutiveLosses = 0;
            }
        } else if (profit > 0) {
            this.s.consecutiveLosses = 0;
        }
    }
}
