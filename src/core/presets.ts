import type { RiskLimits } from "./risk";

export type PresetId = "cautious" | "balanced" | "active";

export interface Preset {
    id: PresetId;
    label: string;
    tagline: string;
    limits: RiskLimits;
    horizonTicks: number;
}

/** What a new user picks instead of 25 raw settings. Limits only; strategy choice is decided by evidence. */
export const PRESETS: Record<PresetId, Preset> = {
    cautious: {
        id: "cautious",
        label: "Cautious",
        tagline: "Smallest stakes, stops early. Best for learning the bot.",
        horizonTicks: 5,
        limits: { maxStakePct: 0.5, maxDailyLossPct: 2, maxDrawdownPct: 6, maxConsecutiveLosses: 3, pauseMinutesAfterStreak: 60, cooldownSeconds: 10, maxTradesPerDay: 20, minStake: 0.35, maxStake: 10 },
    },
    balanced: {
        id: "balanced",
        label: "Balanced",
        tagline: "Moderate stakes with firm daily and drawdown stops.",
        horizonTicks: 5,
        limits: { maxStakePct: 1, maxDailyLossPct: 3, maxDrawdownPct: 10, maxConsecutiveLosses: 4, pauseMinutesAfterStreak: 30, cooldownSeconds: 5, maxTradesPerDay: 40, minStake: 0.35, maxStake: 25 },
    },
    active: {
        id: "active",
        label: "Active",
        tagline: "More trades, larger cap. Still never raises stake after a loss.",
        horizonTicks: 5,
        limits: { maxStakePct: 2, maxDailyLossPct: 5, maxDrawdownPct: 15, maxConsecutiveLosses: 5, pauseMinutesAfterStreak: 20, cooldownSeconds: 3, maxTradesPerDay: 80, minStake: 0.35, maxStake: 50 },
    },
};
