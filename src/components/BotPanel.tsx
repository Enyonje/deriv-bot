"use client";

import { useEffect, useRef, useState } from "react";
import { useActiveSymbols } from "../hooks/useActiveSymbols";
import type { useDerivWebSocket } from "../hooks/useDerivWebSocket";
import { useTradingBot, type AutoMode } from "../hooks/useTradingBot";
import { useBacktest } from "../hooks/useBacktest";
import { useCandles } from "../hooks/useCandles";
import { useUnifiedAnalysis } from "../hooks/useUnifiedAnalysis";
import { useBackgroundMode } from "../hooks/useBackgroundMode";
import type { Profile, UnifiedVerdict } from "../agents/unified-analyst";
import AnalystCard from "./AnalystCard";
import WorkerCard from "./WorkerCard";
import { useWorkerBot } from "../hooks/useWorkerBot";
import { EMPTY_SNAPSHOT, type BotSnapshot, type Phase } from "../strategy/engine";
import { clearEvidence, evidenceKey } from "../lib/evidenceStore";
import { breakevenWinRatePct, wilsonLowerPct } from "../strategy/scanner";
import {
    DEFAULT_SCAN_SETTINGS,
    DEFAULT_SETTINGS,
    type BotSettings,
    type DurationUnit,
    type ScanSettings,
} from "../strategy/settings";

type Ws = ReturnType<typeof useDerivWebSocket>;

type ScanNumberKey = Exclude<
    keyof ScanSettings,
    "universeMarket" | "durationUnit" | "adaptive" | "requireEvidence"
>;

interface Field<K extends string> {
    key: K;
    label: string;
    step: string;
}

const GROUPS: {
    title: string;
    subtitle: string;
    fields: Field<Exclude<keyof BotSettings, "useDynamicStaking">>[];
}[] = [
        {
            title: "Trade & Execution",
            subtitle: "Position size, contract horizon, and entry price protection.",
            fields: [
                { key: "stake", label: "Stake per trade", step: "0.01" },
                { key: "durationTicks", label: "Duration (ticks, single market)", step: "1" },
                { key: "maxSlippagePct", label: "Maximum slippage (%)", step: "0.01" },
            ],
        },
        {
            title: "Signal Engine: EMA Crossover + RSI Filter",
            subtitle: "Momentum trigger and overbought/oversold exhaustion guardrails.",
            fields: [
                { key: "fastPeriod", label: "Fast EMA", step: "1" },
                { key: "slowPeriod", label: "Slow EMA", step: "1" },
                { key: "rsiPeriod", label: "RSI period", step: "1" },
                { key: "rsiOverbought", label: "RSI overbought", step: "1" },
                { key: "rsiOversold", label: "RSI oversold", step: "1" },
            ],
        },
        {
            title: "Capital Protection & Circuit Breakers",
            subtitle: "Hard session stops that halt execution automatically when breached.",
            fields: [
                { key: "maxSessionLoss", label: "Max session loss", step: "0.01" },
                { key: "sessionTakeProfit", label: "Session take-profit", step: "0.01" },
                { key: "maxConsecutiveLosses", label: "Max consecutive losses", step: "1" },
                { key: "maxTrades", label: "Max trades", step: "1" },
                { key: "cooldownSeconds", label: "Cooldown (seconds)", step: "1" },
            ],
        },
    ];

const SCAN_FIELDS: Field<ScanNumberKey>[] = [
    { key: "maxSymbols", label: "Markets to watch", step: "1" },
    { key: "duration", label: "Contract duration", step: "1" },
    { key: "maxMarginPct", label: "Max Deriv margin (%)", step: "0.1" },
    { key: "collectSeconds", label: "Comparison window (s)", step: "1" },
    { key: "signalMaxAgeSeconds", label: "Signal max age (s)", step: "1" },
    { key: "targetWinRatePct", label: "Target win rate (%)", step: "1" },
    { key: "minSampleTrades", label: "Check target after (trades)", step: "1" },
];

const ADAPTIVE_FIELDS: Field<ScanNumberKey>[] = [
    { key: "minShadowTrades", label: "Paper trades needed", step: "1" },
    { key: "shadowWindow", label: "Paper-trade window", step: "1" },
    { key: "confidencePct", label: "Confidence (%)", step: "0.1" },
    { key: "breakevenPct", label: "Assumed break-even (%)", step: "0.1" },
];

const PHASE: Record<Phase, { label: string; className: string }> = {
    stopped: { label: "Stopped", className: "bg-slate-200 text-slate-700" },
    warming_up: { label: "Warming up", className: "bg-amber-100 text-amber-800" },
    idle: { label: "Watching for signals", className: "bg-emerald-100 text-emerald-800" },
    collecting: { label: "Comparing markets", className: "bg-blue-100 text-blue-800" },
    quoting: { label: "Getting prices", className: "bg-blue-100 text-blue-800" },
    proposing: { label: "Requesting price", className: "bg-blue-100 text-blue-800" },
    buying: { label: "Placing trade", className: "bg-blue-100 text-blue-800" },
    open: { label: "Trade open", className: "bg-blue-100 text-blue-800" },
    cooldown: { label: "Cooling down", className: "bg-amber-100 text-amber-800" },
    halted: { label: "Halted", className: "bg-red-100 text-red-800" },
};

const inputClass =
    "w-full p-2 rounded-lg border border-slate-300 bg-white text-slate-900 text-sm disabled:bg-slate-100 disabled:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-500";

const toStrings = <T extends object>(o: T) =>
    Object.fromEntries(
        Object.entries(o).map(([k, v]) => [k, String(v)])
    ) as Record<keyof T, string>;

export default function BotPanel({
    ws,
    accountType,
    symbol,
    blocked = false,
    onRunningChange,
    verdict: verdictProp,
    profile: profileProp,
    onProfileChange: onProfileChangeProp,
}: {
    ws: Ws;
    accountType: "demo" | "real";
    symbol: string;
    blocked?: boolean;
    onRunningChange?: (running: boolean) => void;
    verdict?: UnifiedVerdict;
    profile?: Profile;
    onProfileChange?: (p: Profile) => void;
}) {
    const currency = ws.balance?.currency || null;

    const [localProfile, setLocalProfile] = useState<Profile>("strict");
    const profile = profileProp ?? localProfile;
    const onProfileChange = onProfileChangeProp ?? setLocalProfile;
    const ownCandles = useCandles({
        status: ws.status,
        symbol,
        granularity: 60,
        enabled: !verdictProp,
        liveTick: ws.tick,
        send: ws.send,
        addMessageListener: ws.addMessageListener,
    });
    const ownVerdict = useUnifiedAnalysis({
        symbol,
        ticks: ws.priceHistory,
        candles: ownCandles.candles,
        profile,
    });
    const verdict = verdictProp ?? ownVerdict;

    const { snapshot, start, stop } = useTradingBot({
        status: ws.status,
        currency,
        symbol,
        send: ws.send,
        addMessageListener: ws.addMessageListener,
        log: ws.log,
        profile,
    });

    const backtester = useBacktest({
        status: ws.status,
        send: ws.send,
        addMessageListener: ws.addMessageListener,
    });
    const worker = useWorkerBot();

    const markets = useActiveSymbols({
        status: ws.status,
        currentSymbol: symbol,
        send: ws.send,
        addMessageListener: ws.addMessageListener,
    });

    const [values, setValues] = useState(() => toStrings(DEFAULT_SETTINGS));
    const [scanValues, setScanValues] = useState(() => toStrings(DEFAULT_SCAN_SETTINGS));
    const [auto, setAuto] = useState(false);
    const [unit, setUnit] = useState<DurationUnit>(DEFAULT_SCAN_SETTINGS.durationUnit);
    const [adaptiveOn, setAdaptiveOn] = useState(DEFAULT_SCAN_SETTINGS.adaptive);
    const [evidenceRequired, setEvidenceRequired] = useState(DEFAULT_SCAN_SETTINGS.requireEvidence);
    const [showAdvancedRisk, setShowAdvancedRisk] = useState(true);

    const [notice, setNotice] = useState<string | null>(null);
    const [universe, setUniverse] = useState<string | null>(null);
    const [errors, setErrors] = useState<string[]>([]);

    const universeGroups = markets.groups.filter((g) => g.market !== "current");

    const universeKey =
        universe ??
        universeGroups.find((g) => g.market === DEFAULT_SCAN_SETTINGS.universeMarket)?.market ??
        universeGroups[0]?.market ??
        "";

    // The worker snapshot is authoritative whenever a background session is requested.
    const workerOwnsSession = worker.status.mine && worker.status.desiredRunning;
    const workerSnapshot = worker.status.snapshot as BotSnapshot | null;
    const showWorkerSnapshot = workerOwnsSession || workerSnapshot?.phase === "halted";
    const displayedSnapshot: BotSnapshot = showWorkerSnapshot
        ? (workerSnapshot ?? { ...snapshot, phase: "warming_up" })
        : snapshot;

    const {
        phase,
        indicators,
        trades,
        haltReason,
        markets: rows,
        decision,
        strategies,
        evidenceNote,
    } = displayedSnapshot;

    const stats = {
        ...EMPTY_SNAPSHOT.stats,
        ...(displayedSnapshot.stats ?? {}),
    };

    const running = workerOwnsSession || (phase !== "stopped" && phase !== "halted");
    const stopping = running && phase === "open";

    const canStart =
        ws.status === "connected" &&
        !!currency &&
        !running &&
        !worker.active &&
        !blocked;

    useEffect(() => {
        onRunningChange?.(running);
    }, [running, onRunningChange]);

    // Smooth-scroll to #background-worker if user arrives via hash link
    useEffect(() => {
        if (typeof window !== "undefined" && window.location.hash === "#background-worker") {
            document.getElementById("background-worker")?.scrollIntoView({ behavior: "smooth" });
        }
    }, []);

    const background = useBackgroundMode(
        running,
        `${stats.wins}W/${stats.losses}L ${PHASE[phase].label}`,
    );
    const settled = trades.filter((t) => t.result === "won" || t.result === "lost");
    const settledCount = settled.length;
    const lastSettled = useRef(settledCount);
    useEffect(() => {
        if (settledCount > lastSettled.current) {
            const t = settled[settled.length - 1];
            background.notify(
                "Trade settled",
                `${t.side} on ${t.symbol}: ${t.result} ${Math.abs(t.profit ?? 0).toFixed(2)}`,
            );
        }
        lastSettled.current = settledCount;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [settledCount]);
    useEffect(() => {
        if (haltReason) background.notify("Bot halted", haltReason);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [haltReason]);

    const parseSettings = (): BotSettings => ({
        ...Object.fromEntries(
            Object.entries(values).map(([key, value]) => [
                key,
                value.trim() === "" ? Number.NaN : Number(value),
            ])
        ),
        useDynamicStaking: false,
    }) as BotSettings;

    const parseScan = (): ScanSettings => {
        const nums = Object.fromEntries(
            [...SCAN_FIELDS, ...ADAPTIVE_FIELDS].map((field) => [
                field.key,
                scanValues[field.key].trim() === ""
                    ? Number.NaN
                    : Number(scanValues[field.key]),
            ])
        ) as Record<ScanNumberKey, number>;

        return {
            ...nums,
            universeMarket: universeKey,
            durationUnit: unit,
            adaptive: adaptiveOn,
            requireEvidence: accountType === "real" ? true : evidenceRequired,
        };
    };

    function buildAutoMode(): AutoMode {
        const scan = parseScan();
        const group = universeGroups.find((g) => g.market === universeKey);
        const symbols = (group?.items ?? [])
            .slice(0, Number.isFinite(scan.maxSymbols) ? scan.maxSymbols : 0)
            .map((s) => s.symbol);
        return { scan, symbols };
    }

    function handleStart() {
        setNotice(null);
        setErrors([]);

        const parsed = parseSettings();
        const mode = auto ? buildAutoMode() : undefined;

        void Promise.resolve(start(parsed, mode)).then(setErrors);
    }

    async function handleStartWorker() {
        setNotice(null);
        setErrors([]);
        if (!auto) {
            setErrors(["Turn on Multi-Market Auto-Select in Step 2 first. The background worker runs the adaptive scanner."]);
            return;
        }
        const mode = buildAutoMode();
        setErrors(
            await worker.start({
                settings: parseSettings(),
                scan: mode.scan,
                symbols: mode.symbols,
                currency: currency ?? "",
                acknowledgedReal: accountType === "real",
            }),
        );
    }

    async function handleStopWorker() {
        setErrors(await worker.stop());
    }

    function handleResetEvidence() {
        if (!auto) {
            setNotice("Enable Multi-Market Auto-Select before resetting scanning evidence.");
            return;
        }

        const settings = parseSettings();
        const scan = parseScan();

        clearEvidence(evidenceKey(settings, scan));

        setNotice("Saved paper-trading evidence for these settings was cleared.");
    }

    function prepareBackgroundPreset() {
        setAuto(true);
        setAdaptiveOn(true);
        document.getElementById("background-worker")?.scrollIntoView({ behavior: "smooth" });
    }

    const money = (n: number) =>
        `${n >= 0 ? "+" : ""}${n.toFixed(2)}${currency ? ` ${currency}` : ""}`;

    const num = (n: number | null, d = 3) =>
        n === null ? "—" : n.toFixed(d);

    const pct = (n: number | null) =>
        n === null ? "—" : `${n.toFixed(1)}%`;

    const breakeven = breakevenWinRatePct(trades);
    const parsedScan = auto ? parseScan() : null;
    const targetPct = parsedScan && Number.isFinite(parsedScan.targetWinRatePct) ? parsedScan.targetWinRatePct : null;
    const requiredShadowTrades =
        parsedScan && Number.isFinite(parsedScan.minShadowTrades)
            ? parsedScan.minShadowTrades
            : DEFAULT_SCAN_SETTINGS.minShadowTrades;

    const effectiveRequireEvidence = accountType === "real" ? true : evidenceRequired;

    const workerBlockedReason = running
        ? "Stop the browser bot first. Two bots on one account would double-trade."
        : !auto
            ? "Enable Multi-Market Auto-Select in Step 2 to unlock the background worker."
            : !adaptiveOn
                ? "Enable Adaptive Paper-Trading in Step 2: the background worker requires it."
                : !currency
                    ? "Waiting for your account currency from Deriv."
                    : blocked
                        ? "Trading is not authorized yet (connect and acknowledge any real-account warning)."
                        : null;

    return (
        <div className="w-full max-w-4xl space-y-6">
            {/* Header & Journey Progress */}
            <header className="rounded-2xl bg-white p-6 shadow-lg border border-slate-200">
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                        <div className="flex items-center gap-2">
                            <h2 className="text-xl font-bold text-slate-900">
                                Automated Trading Desk
                            </h2>
                            <span
                                className={`rounded-full px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wide ${accountType === "real"
                                        ? "bg-amber-100 text-amber-800"
                                        : "bg-sky-100 text-sky-800"
                                    }`}
                            >
                                {accountType} account
                            </span>
                        </div>
                        <p className="mt-1 text-xs text-slate-500">
                            Validate market conditions, configure risk guardrails, and deploy either in-browser or on the 24/7 background worker.
                        </p>
                    </div>

                    <div className="flex items-center gap-2">
                        {!workerOwnsSession && !running && (
                            <button
                                type="button"
                                onClick={prepareBackgroundPreset}
                                className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 transition-colors"
                            >
                                Setup 24/7 Background Bot ↓
                            </button>
                        )}
                        <span className={`rounded-full px-3 py-1 text-xs font-semibold ${PHASE[phase].className}`}>
                            {PHASE[phase].label}
                        </span>
                    </div>
                </div>

                {/* 4-Step Trader Journey Bar */}
                <ol className="mt-4 grid grid-cols-2 sm:grid-cols-4 gap-2 border-t border-slate-100 pt-4 text-xs">
                    <li className="flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-slate-700">
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-slate-800 text-[11px] font-bold text-white">1</span>
                        <span className="font-medium">Market Intel</span>
                    </li>
                    <li className="flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-slate-700">
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-slate-800 text-[11px] font-bold text-white">2</span>
                        <span className="font-medium">Scope &amp; Evidence</span>
                    </li>
                    <li className="flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-slate-700">
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-slate-800 text-[11px] font-bold text-white">3</span>
                        <span className="font-medium">Risk &amp; Launch</span>
                    </li>
                    <li className="flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-slate-700">
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-slate-800 text-[11px] font-bold text-white">4</span>
                        <span className="font-medium">Live Telemetry</span>
                    </li>
                </ol>
            </header>

            {haltReason && (
                <div role="alert" className="rounded-xl bg-red-50 border border-red-200 p-4 text-sm text-red-800 shadow-sm">
                    <p className="font-semibold">Execution Halted</p>
                    <p className="mt-0.5">{haltReason}</p>
                </div>
            )}

            {/* STEP 1: MARKET INTELLIGENCE & PRE-TRADE VALIDATION */}
            <section className="rounded-2xl bg-white p-6 shadow-lg border border-slate-200">
                <div className="mb-3 flex items-center justify-between">
                    <h3 className="text-sm font-bold uppercase tracking-wider text-slate-500">
                        Step 1 · Market Intelligence &amp; Signal Validation
                    </h3>
                    <span className="text-xs text-slate-400">Active chart: {symbol}</span>
                </div>

                {showWorkerSnapshot ? (
                    <div className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <h4 className="text-sm font-bold text-slate-800">Live Worker Analysis</h4>
                            <span className="rounded-full bg-indigo-100 px-2.5 py-0.5 text-xs font-semibold text-indigo-700">
                                Authoritative · Server-Side
                            </span>
                        </div>
                        <p className="mt-2 text-sm text-slate-700">
                            {decision || "Worker is initializing market subscriptions and strategy evaluation."}
                        </p>
                        {evidenceNote && <p className="mt-2 text-xs text-slate-600">{evidenceNote}</p>}
                        {!worker.status.workerOnline && (
                            <p className="mt-2 rounded-md bg-red-50 border border-red-200 p-2 text-xs text-red-700">
                                Worker heartbeat is stale. Displayed values reflect the last persisted snapshot.
                            </p>
                        )}
                    </div>
                ) : (
                    <>
                        <AnalystCard
                            verdict={verdict}
                            profile={profile}
                            onProfileChange={onProfileChange}
                            backtest={backtester.result}
                            backtestRunning={backtester.running}
                            backtestError={backtester.error}
                            onBacktest={() => backtester.run(symbol, profile, Math.max(1, Number(values.durationTicks) || 5))}
                            background={{
                                wakeLock: background.wakeLock,
                                alerts: background.alerts,
                                enableAlerts: background.enableAlerts,
                                running,
                            }}
                        />
                        {running && verdict.verdict === "WAIT" && (
                            <p className="mt-3 rounded-lg bg-slate-50 border border-slate-200 p-3 text-xs text-slate-700">
                                <strong>Analyst gate active:</strong> {verdict.headline}
                                {verdict.blockers.length > 0 && ` (${verdict.blockers.slice(0, 2).join(" · ")})`}
                            </p>
                        )}
                    </>
                )}
            </section>

            {/* STEP 2: MARKET SCOPE & ADAPTIVE EVIDENCE */}
            <section className="rounded-2xl bg-white p-6 shadow-lg border border-slate-200">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-bold uppercase tracking-wider text-slate-500">
                        Step 2 · Market Scope &amp; Adaptive Evidence
                    </h3>
                    <span className="text-xs text-slate-500">
                        Mode: <strong>{auto ? "Multi-Market Scanner" : `Single Market (${symbol})`}</strong>
                    </span>
                </div>

                <fieldset disabled={running} className="space-y-4">
                    <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                        <label htmlFor="scan-auto" className="flex items-start gap-3 text-sm text-slate-800 cursor-pointer">
                            <input
                                id="scan-auto"
                                name="scan-auto"
                                type="checkbox"
                                checked={auto}
                                onChange={(e) => setAuto(e.target.checked)}
                                className="mt-1 h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                            />
                            <span>
                                <span className="font-semibold text-slate-900">
                                    Enable Multi-Market Auto-Select (Required for Background Worker)
                                </span>
                                <span className="block text-xs text-slate-600 mt-0.5">
                                    Scans multiple markets in a category, filters out high Deriv house margins, and selects the strongest qualified candidate automatically.
                                </span>
                            </span>
                        </label>

                        {auto && (
                            <div className="mt-4 grid grid-cols-2 sm:grid-cols-3 gap-3 border-t border-slate-200 pt-4">
                                <div>
                                    <label htmlFor="scan-universe" className="block text-xs font-medium text-slate-700 mb-1">
                                        Market category
                                    </label>
                                    <select
                                        id="scan-universe"
                                        name="scan-universe"
                                        value={universeKey}
                                        onChange={(e) => setUniverse(e.target.value)}
                                        className={inputClass}
                                    >
                                        {universeGroups.length === 0 && (
                                            <option value="">Connect to load markets</option>
                                        )}
                                        {universeGroups.map((g) => (
                                            <option key={g.market} value={g.market}>
                                                {g.label}
                                            </option>
                                        ))}
                                    </select>
                                </div>

                                <div>
                                    <label htmlFor="scan-unit" className="block text-xs font-medium text-slate-700 mb-1">
                                        Duration unit
                                    </label>
                                    <select
                                        id="scan-unit"
                                        name="scan-unit"
                                        value={unit}
                                        onChange={(e) => setUnit(e.target.value as DurationUnit)}
                                        className={inputClass}
                                    >
                                        <option value="t">ticks</option>
                                        <option value="s">seconds</option>
                                        <option value="m">minutes</option>
                                    </select>
                                </div>

                                {SCAN_FIELDS.map((f) => (
                                    <div key={f.key}>
                                        <label htmlFor={`scan-${f.key}`} className="block text-xs font-medium text-slate-700 mb-1">
                                            {f.label}
                                        </label>
                                        <input
                                            id={`scan-${f.key}`}
                                            name={`scan-${f.key}`}
                                            type="number"
                                            inputMode="decimal"
                                            step={f.step}
                                            value={scanValues[f.key]}
                                            onChange={(e) =>
                                                setScanValues((v) => ({
                                                    ...v,
                                                    [f.key]: e.target.value,
                                                }))
                                            }
                                            className={inputClass}
                                        />
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>

                    {auto && (
                        <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                            <label htmlFor="scan-adaptive" className="flex items-start gap-3 text-sm text-slate-800 cursor-pointer">
                                <input
                                    id="scan-adaptive"
                                    name="scan-adaptive"
                                    type="checkbox"
                                    checked={adaptiveOn}
                                    onChange={(e) => setAdaptiveOn(e.target.checked)}
                                    className="mt-1 h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                                />
                                <span>
                                    <span className="font-semibold text-slate-900">
                                        Adaptive Paper-Trading Ensemble
                                    </span>
                                    <span className="block text-xs text-slate-600 mt-0.5">
                                        Runs EMA crossover, RSI reversion, Bollinger reversion, and range breakout as risk-free paper trades before committing live stake.
                                    </span>
                                </span>
                            </label>

                            {adaptiveOn && (
                                <div className="mt-4 space-y-3 border-t border-slate-200 pt-4">
                                    <label htmlFor="scan-require-evidence" className="flex items-start gap-3 text-sm text-slate-800 cursor-pointer">
                                        <input
                                            id="scan-require-evidence"
                                            name="scan-require-evidence"
                                            type="checkbox"
                                            checked={effectiveRequireEvidence}
                                            disabled={accountType === "real"}
                                            onChange={(e) => setEvidenceRequired(e.target.checked)}
                                            className="mt-1 h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                                        />
                                        <span>
                                            <span className="font-medium text-slate-900">
                                                Require statistical evidence before live execution
                                                {accountType === "real" ? " (locked on for real accounts)" : ""}
                                            </span>
                                            <span className="block text-xs text-slate-500">
                                                Untick on a demo account to trade the highest-ranked strategy once paper trade count is reached, even below the break-even bound.
                                            </span>
                                        </span>
                                    </label>

                                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                        {ADAPTIVE_FIELDS.map((f) => (
                                            <div key={f.key}>
                                                <label htmlFor={`scan-${f.key}`} className="block text-xs font-medium text-slate-700 mb-1">
                                                    {f.label}
                                                </label>
                                                <input
                                                    id={`scan-${f.key}`}
                                                    name={`scan-${f.key}`}
                                                    type="number"
                                                    inputMode="decimal"
                                                    step={f.step}
                                                    value={scanValues[f.key]}
                                                    onChange={(e) =>
                                                        setScanValues((v) => ({
                                                            ...v,
                                                            [f.key]: e.target.value,
                                                        }))
                                                    }
                                                    className={inputClass}
                                                />
                                            </div>
                                        ))}
                                    </div>

                                    <div className="flex items-center justify-between pt-1">
                                        <button
                                            type="button"
                                            onClick={handleResetEvidence}
                                            className="text-xs font-medium text-slate-600 hover:text-slate-900 underline"
                                        >
                                            Reset saved paper-trading evidence
                                        </button>
                                        {notice && (
                                            <span role="status" className="text-xs text-emerald-700 font-medium">
                                                {notice}
                                            </span>
                                        )}
                                    </div>
                                </div>
                            )}
                        </div>
                    )}
                </fieldset>
            </section>

            {/* STEP 3: RISK GUARDRAILS & DEPLOYMENT */}
            <section className="rounded-2xl bg-white p-6 shadow-lg border border-slate-200 space-y-5">
                <div className="flex items-center justify-between">
                    <h3 className="text-sm font-bold uppercase tracking-wider text-slate-500">
                        Step 3 · Risk Parameters &amp; Execution Launch
                    </h3>
                    <button
                        type="button"
                        onClick={() => setShowAdvancedRisk((v) => !v)}
                        className="text-xs font-medium text-slate-600 hover:text-slate-900 underline"
                    >
                        {showAdvancedRisk ? "Collapse parameters" : "Expand parameters"}
                    </button>
                </div>

                {showAdvancedRisk && (
                    <div className="space-y-4">
                        {GROUPS.map((g) => (
                            <fieldset
                                key={g.title}
                                disabled={running}
                                className="rounded-xl border border-slate-200 p-4"
                            >
                                <legend className="px-1.5 text-xs font-semibold text-slate-700">
                                    {g.title}
                                </legend>
                                <p className="mb-3 text-xs text-slate-500">{g.subtitle}</p>

                                {g.title === "Trade & Execution" && (
                                    <p className="mb-3 rounded-lg bg-amber-50 border border-amber-200/70 p-2.5 text-xs text-amber-800">
                                        Fixed stake sizing is active. Dynamic Kelly sizing remains disabled until a payout-adjusted model is independently validated.
                                    </p>
                                )}

                                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                                    {g.fields.map((f) => (
                                        <div key={f.key}>
                                            <label
                                                htmlFor={`bot-${f.key}`}
                                                className="block text-xs font-medium text-slate-700 mb-1"
                                            >
                                                {f.label}
                                            </label>
                                            <input
                                                id={`bot-${f.key}`}
                                                name={`bot-${f.key}`}
                                                type="number"
                                                inputMode="decimal"
                                                step={f.step}
                                                value={values[f.key]}
                                                onChange={(e) =>
                                                    setValues((v) => ({
                                                        ...v,
                                                        [f.key]: e.target.value,
                                                    }))
                                                }
                                                className={inputClass}
                                            />
                                        </div>
                                    ))}
                                </div>
                            </fieldset>
                        ))}
                    </div>
                )}

                {errors.length > 0 && (
                    <ul role="alert" className="list-disc pl-5 rounded-xl bg-red-50 border border-red-200 p-3.5 text-sm text-red-700">
                        {errors.map((e) => (
                            <li key={e}>{e}</li>
                        ))}
                    </ul>
                )}

                {/* Browser Tab Execution Box */}
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                        <div>
                            <h4 className="text-sm font-bold text-slate-800">
                                Option A · Browser Tab Session
                            </h4>
                            <p className="text-xs text-slate-500">
                                Runs directly in this browser tab. Keep the tab open; already-placed contracts always settle on Deriv.
                            </p>
                        </div>
                    </div>

                    <div className="flex gap-3">
                        <button
                            type="button"
                            onClick={handleStart}
                            disabled={!canStart || workerOwnsSession}
                            className="flex-1 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 disabled:cursor-not-allowed text-white font-semibold p-3 rounded-lg transition-colors"
                        >
                            {ws.status !== "connected"
                                ? "Connect to Deriv first"
                                : blocked
                                    ? "Trading not authorized"
                                    : workerOwnsSession
                                        ? "Background worker active"
                                        : "Start Browser Bot"}
                        </button>

                        <button
                            type="button"
                            onClick={stop}
                            disabled={!running || workerOwnsSession}
                            className="bg-red-600 hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed text-white font-semibold px-6 py-3 rounded-lg transition-colors"
                        >
                            {workerOwnsSession ? "Managed below" : stopping ? "Stop after trade" : "Stop"}
                        </button>
                    </div>
                </div>

                {/* Server Background Worker Execution Box */}
                <div id="background-worker" className="scroll-mt-6">
                    <div className="mb-2 flex items-center justify-between">
                        <span className="text-xs font-bold uppercase tracking-wider text-indigo-700">
                            Option B · 24/7 Server Background Worker
                        </span>
                        {!auto && !workerOwnsSession && (
                            <button
                                type="button"
                                onClick={prepareBackgroundPreset}
                                className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 underline"
                            >
                                Enable required scanner settings
                            </button>
                        )}
                    </div>

                    <WorkerCard
                        status={worker.status}
                        loaded={worker.loaded}
                        busy={worker.busy}
                        error={worker.error}
                        active={worker.active}
                        startBlockedReason={workerBlockedReason}
                        onStart={handleStartWorker}
                        onStop={handleStopWorker}
                    />
                </div>
            </section>

            {/* STEP 4: LIVE TELEMETRY, EVIDENCE & TRADE LEDGER */}
            <section className="rounded-2xl bg-white p-6 shadow-lg border border-slate-200">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-bold uppercase tracking-wider text-slate-500">
                        Step 4 · Live Session Telemetry &amp; Trade Ledger
                    </h3>
                    <span className="text-xs text-slate-500">
                        Source: <strong>{showWorkerSnapshot ? "Server Worker Snapshot" : "Browser Engine"}</strong>
                    </span>
                </div>

                <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
                    <div className="rounded-xl bg-slate-50 border border-slate-100 p-3.5">
                        <dt className="text-xs text-slate-500">Session P&amp;L</dt>
                        <dd className={`mt-0.5 text-base font-bold tabular-nums ${stats.pnl < 0 ? "text-red-600" : "text-slate-900"}`}>
                            {money(stats.pnl)}
                        </dd>
                    </div>

                    <div className="rounded-xl bg-slate-50 border border-slate-100 p-3.5">
                        <dt className="text-xs text-slate-500">Trades (W / L)</dt>
                        <dd className="mt-0.5 text-base font-bold tabular-nums text-slate-900">
                            {stats.trades} ({stats.wins} / {stats.losses})
                        </dd>
                    </div>

                    <div className="rounded-xl bg-slate-50 border border-slate-100 p-3.5">
                        <dt className="text-xs text-slate-500">Win rate</dt>
                        <dd className="mt-0.5 text-base font-bold tabular-nums text-slate-900">
                            {stats.winRate === null
                                ? "—"
                                : `${(stats.winRate * 100).toFixed(0)}%`}
                        </dd>
                    </div>

                    <div className="rounded-xl bg-slate-50 border border-slate-100 p-3.5">
                        <dt className="text-xs text-slate-500">Loss streak</dt>
                        <dd className="mt-0.5 text-base font-bold tabular-nums text-slate-900">
                            {stats.consecutiveLosses}
                        </dd>
                    </div>
                </dl>

                {stats.trades > 0 && (
                    <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50/50 p-3.5 text-sm text-slate-700">
                        <p>
                            Break-even win rate: <strong>{pct(breakeven)}</strong>
                            {targetPct !== null && Number.isFinite(targetPct) && (
                                <>
                                    {" · "}Your target: <strong>{targetPct}%</strong>
                                </>
                            )}
                            {" · "}Cautious estimate of true win rate:{" "}
                            <strong>{pct(wilsonLowerPct(stats.wins, stats.trades))}</strong>
                        </p>
                        <p className="mt-1 text-xs text-slate-500">
                            A win rate only makes money when it stays above break-even. Small samples are unreliable: the cautious estimate is a 95% lower bound.
                        </p>
                    </div>
                )}

                {rows && rows.length > 0 && (
                    <div className="mt-6">
                        <h4 className="text-sm font-semibold text-slate-800 mb-2">
                            Markets Being Watched
                        </h4>

                        {decision && (
                            <p className="mb-2 text-xs text-slate-600">
                                Last decision: {decision}
                            </p>
                        )}

                        <div className="overflow-x-auto rounded-lg border border-slate-200">
                            <table className="w-full text-sm text-left">
                                <thead className="bg-slate-50 text-xs text-slate-500">
                                    <tr>
                                        <th className="py-2 px-3">Market</th>
                                        <th className="py-2 px-3">Price</th>
                                        <th className="py-2 px-3">Signal</th>
                                        <th className="py-2 px-3">Trades (W)</th>
                                        <th className="py-2 px-3">Status</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {rows.map((r) => (
                                        <tr key={r.symbol} className="border-t border-slate-100 text-slate-800">
                                            <td className="py-2 px-3 font-medium">
                                                {markets.nameOf(r.symbol)}
                                            </td>
                                            <td className="py-2 px-3 tabular-nums">
                                                {r.lastPrice ?? "—"}
                                            </td>
                                            <td className="py-2 px-3">
                                                {r.signal === "CALL"
                                                    ? "Higher"
                                                    : r.signal === "PUT"
                                                        ? "Lower"
                                                        : "—"}
                                            </td>
                                            <td className="py-2 px-3 tabular-nums">
                                                {r.trades} ({r.wins})
                                            </td>
                                            <td className="py-2 px-3 text-xs text-slate-500">
                                                {r.excluded
                                                    ? `Dropped: ${r.excluded}`
                                                    : "Watching"}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </div>
                )}

                {strategies && strategies.length > 0 && (
                    <div className="mt-6">
                        <h4 className="text-sm font-semibold text-slate-800 mb-1">
                            Strategy Paper-Trading Results
                        </h4>

                        {evidenceNote && (
                            <p className="mb-2 text-xs text-slate-600">
                                {evidenceNote}
                            </p>
                        )}

                        <div className="overflow-x-auto rounded-lg border border-slate-200">
                            <table className="w-full text-sm text-left">
                                <thead className="bg-slate-50 text-xs text-slate-500">
                                    <tr>
                                        <th className="py-2 px-3">Market</th>
                                        <th className="py-2 px-3">Strategy</th>
                                        <th className="py-2 px-3">Paper trades</th>
                                        <th className="py-2 px-3">Win rate</th>
                                        <th className="py-2 px-3">Cautious</th>
                                        <th className="py-2 px-3">Status</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {strategies.map((r) => (
                                        <tr
                                            key={`${r.symbol}|${r.strategyId}`}
                                            className="border-t border-slate-100 text-slate-800"
                                        >
                                            <td className="py-2 px-3 font-medium">
                                                {markets.nameOf(r.symbol)}
                                            </td>
                                            <td className="py-2 px-3">
                                                {r.label}
                                            </td>
                                            <td className="py-2 px-3 tabular-nums">
                                                {r.n}
                                            </td>
                                            <td className="py-2 px-3 tabular-nums">
                                                {pct(r.winRatePct)}
                                            </td>
                                            <td className="py-2 px-3 tabular-nums">
                                                {pct(r.lowerPct)}
                                            </td>
                                            <td
                                                className={`py-2 px-3 text-xs ${r.status === "qualified"
                                                        ? "text-emerald-700 font-semibold"
                                                        : "text-slate-500"
                                                    }`}
                                            >
                                                {r.status === "qualified"
                                                    ? "Qualified"
                                                    : r.status === "collecting"
                                                        ? `Collecting evidence (${r.n}/${requiredShadowTrades})`
                                                        : "Below break-even"}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>

                        <p className="mt-1.5 text-xs text-slate-500">
                            Paper trades enter on the signal tick; real contracts start on the next tick, so live results will differ slightly.
                        </p>
                    </div>
                )}

                {!rows && (
                    <dl className="mt-4 grid grid-cols-3 gap-3 text-sm">
                        <div className="rounded-xl bg-slate-50 border border-slate-100 p-3">
                            <dt className="text-xs text-slate-500">Fast EMA</dt>
                            <dd className="font-semibold tabular-nums text-slate-900">
                                {num(indicators.fast)}
                            </dd>
                        </div>

                        <div className="rounded-xl bg-slate-50 border border-slate-100 p-3">
                            <dt className="text-xs text-slate-500">Slow EMA</dt>
                            <dd className="font-semibold tabular-nums text-slate-900">
                                {num(indicators.slow)}
                            </dd>
                        </div>

                        <div className="rounded-xl bg-slate-50 border border-slate-100 p-3">
                            <dt className="text-xs text-slate-500">RSI</dt>
                            <dd className="font-semibold tabular-nums text-slate-900">
                                {num(indicators.rsi, 1)}
                            </dd>
                        </div>
                    </dl>
                )}

                <div className="mt-6">
                    <h4 className="text-sm font-semibold text-slate-800 mb-2">
                        Trades This Session
                    </h4>

                    {trades.length === 0 ? (
                        <p className="rounded-xl border border-dashed border-slate-200 p-4 text-center text-sm text-slate-500">
                            No trades executed yet. Start the browser bot or background worker once your parameters are ready.
                        </p>
                    ) : (
                        <div className="overflow-x-auto rounded-lg border border-slate-200">
                            <table className="w-full text-sm text-left">
                                <thead className="bg-slate-50 text-xs text-slate-500">
                                    <tr>
                                        <th className="py-2 px-3">Time</th>
                                        <th className="py-2 px-3">Market</th>
                                        <th className="py-2 px-3">Side</th>
                                        <th className="py-2 px-3">Stake</th>
                                        <th className="py-2 px-3">Result</th>
                                        <th className="py-2 px-3">Profit</th>
                                        <th className="py-2 px-3">Why</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {[...trades].reverse().map((t) => (
                                        <tr key={t.id} className="border-t border-slate-100 text-slate-800">
                                            <td className="py-2 px-3 tabular-nums">
                                                {new Date(t.openedAt).toLocaleTimeString()}
                                            </td>
                                            <td className="py-2 px-3 font-medium">
                                                {markets.nameOf(t.symbol)}
                                            </td>
                                            <td className="py-2 px-3">
                                                {t.side === "CALL" ? "Higher" : "Lower"}
                                            </td>
                                            <td className="py-2 px-3 tabular-nums">
                                                {t.stake.toFixed(2)}
                                            </td>
                                            <td className="py-2 px-3">
                                                {t.result}
                                            </td>
                                            <td
                                                className={`py-2 px-3 tabular-nums ${t.profit !== null && t.profit < 0
                                                        ? "text-red-600"
                                                        : ""
                                                    }`}
                                            >
                                                {t.profit === null ? "—" : money(t.profit)}
                                            </td>
                                            <td className="py-2 px-3 text-xs text-slate-500">
                                                {t.reason}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </div>
            </section>
        </div>
    );
}