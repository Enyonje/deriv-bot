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
    fields: Field<Exclude<keyof BotSettings, "useDynamicStaking">>[];
}[] = [
        {
            title: "Trade & Execution",
            fields: [
                { key: "stake", label: "Stake per trade", step: "0.01" },
                { key: "durationTicks", label: "Duration (ticks, single market)", step: "1" },
                { key: "maxSlippagePct", label: "Maximum slippage (%)", step: "0.01" },
            ],
        },
        {
            title: "Strategy: EMA crossover + RSI filter",
            fields: [
                { key: "fastPeriod", label: "Fast EMA", step: "1" },
                { key: "slowPeriod", label: "Slow EMA", step: "1" },
                { key: "rsiPeriod", label: "RSI period", step: "1" },
                { key: "rsiOverbought", label: "RSI overbought", step: "1" },
                { key: "rsiOversold", label: "RSI oversold", step: "1" },
            ],
        },
        {
            title: "Risk Limits",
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
    "w-full p-2 rounded-lg border border-slate-300 text-slate-900 text-sm disabled:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500";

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
    /** Optional: when a parent page already runs the analysis it can pass it in; otherwise this panel runs its own. */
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

    const [notice, setNotice] = useState<string | null>(null);
    const [universe, setUniverse] = useState<string | null>(null);
    const [errors, setErrors] = useState<string[]>([]);

    const universeGroups = markets.groups.filter((g) => g.market !== "current");

    const universeKey =
        universe ??
        universeGroups.find((g) => g.market === DEFAULT_SCAN_SETTINGS.universeMarket)?.market ??
        universeGroups[0]?.market ??
        "";

    // The worker snapshot is authoritative whenever a background session is
    // requested. Do not show browser-local analyst/strategy state as if it were
    // the process actually making trades.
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
    // A newly queued worker session intentionally starts with a minimal
    // { phase, trades } snapshot. Older database snapshots can also lack
    // fields added by newer dashboard versions. Normalize before rendering.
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
            setErrors(["Turn on auto-select (multi-market) first. The background bot runs the adaptive scanner."]);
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
            setNotice("Enable auto-select before resetting scanning evidence.");
            return;
        }

        const settings = parseSettings();
        const scan = parseScan();

        clearEvidence(evidenceKey(settings, scan));

        setNotice("Saved paper-trading evidence for these settings was cleared.");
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

    return (
        <div className="w-full max-w-4xl bg-white p-6 rounded-2xl shadow-lg border border-slate-200">

            <div className="flex items-center justify-between mb-2">
                <h2 className="text-xl font-bold text-slate-800">
                    Analyst &amp; Strategy
                </h2>

                <span className={`rounded-full px-3 py-1 text-xs font-semibold ${PHASE[phase].className}`}>
                    {PHASE[phase].label}
                </span>
            </div>

            <p className="text-xs text-slate-500 mb-4">
                Demonstrates automated execution and risk controls.
                Markets are random or highly efficient, so no setting can
                promise a win rate. Results here say nothing about future profitability.
            </p>

            {showWorkerSnapshot ? (
                <section className="mb-4 rounded-xl border border-indigo-200 bg-indigo-50/60 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-800">Live worker analysis</h3>
                        <span className="text-xs font-semibold text-indigo-700">Authoritative · server-side</span>
                    </div>
                    <p className="mt-2 text-sm text-slate-700">{decision || "Worker is initializing market subscriptions and strategy evaluation."}</p>
                    {evidenceNote && <p className="mt-2 text-xs text-slate-600">{evidenceNote}</p>}
                    {strategies && strategies.length > 0 && (
                        <div className="mt-3 overflow-x-auto">
                            <table className="w-full text-xs text-left">
                                <thead className="text-slate-500"><tr><th className="py-1 pr-3">Strategy</th><th className="py-1 pr-3">Samples</th><th className="py-1 pr-3">Win rate</th><th className="py-1">Evidence</th></tr></thead>
                                <tbody>{strategies.slice(0, 8).map((item) => <tr key={`${item.symbol}:${item.strategyId}`} className="border-t border-indigo-100"><td className="py-1 pr-3">{item.symbol} · {item.label}</td><td className="py-1 pr-3">{item.n}</td><td className="py-1 pr-3">{item.winRatePct == null ? "—" : `${item.winRatePct.toFixed(1)}%`}</td><td className="py-1">{item.status.replaceAll("_", " ")}</td></tr>)}</tbody>
                            </table>
                        </div>
                    )}
                    {rows && rows.length > 0 && <div className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-3">{rows.slice(0, 12).map((item) => <div key={item.symbol} className="rounded-md border border-indigo-100 bg-white p-2"><strong>{item.symbol}</strong><div>Price: {item.lastPrice ?? "waiting"}</div><div>Signal: {item.signal ?? "none"}</div><div>{item.trades} trades · {item.wins} wins</div>{item.excluded && <div className="text-red-600">{item.excluded}</div>}</div>)}</div>}
                    {!worker.status.workerOnline && <p className="mt-2 text-xs text-red-700">Worker heartbeat is stale. Displayed values are the last persisted snapshot, not live activity.</p>}
                </section>
            ) : (
                <AnalystCard
                    verdict={verdict}
                    profile={profile}
                    onProfileChange={onProfileChange}
                    backtest={backtester.result}
                    backtestRunning={backtester.running}
                    backtestError={backtester.error}
                    onBacktest={() => backtester.run(symbol, profile, Math.max(1, Number(values.durationTicks) || 5))}
                    background={{ wakeLock: background.wakeLock, alerts: background.alerts, enableAlerts: background.enableAlerts, running }}
                />
            )}

            {!showWorkerSnapshot && running && verdict.verdict === "WAIT" && (
                <p className="mb-4 rounded-lg bg-slate-50 border border-slate-200 p-3 text-xs text-slate-700">
                    <strong>Analyst gate:</strong> {verdict.headline}
                    {verdict.blockers.length > 0 && ` (${verdict.blockers.slice(0, 2).join(" · ")})`}
                </p>
            )}

            {haltReason && (
                <p role="alert" className="mb-4 rounded-lg bg-red-50 border border-red-200 p-3 text-sm text-red-700">
                    Bot halted: {haltReason}
                </p>
            )}

            <div className="space-y-4">

                <fieldset disabled={running} className="rounded-lg border border-slate-200 p-3">

                    <legend className="px-1 text-xs font-semibold text-slate-600">
                        Market selection
                    </legend>

                    <label htmlFor="scan-auto" className="flex items-start gap-2 text-sm text-slate-800">

                        <input
                            id="scan-auto"
                            name="scan-auto"
                            type="checkbox"
                            checked={auto}
                            onChange={(e) => setAuto(e.target.checked)}
                            className="mt-1"
                        />

                        <span>
                            Multi-market auto-select: scan several markets and choose a candidate automatically. The bot itself places trades automatically after you press Start bot.

                            <span className="block text-xs text-slate-500">
                                It compares Deriv&apos;s price on each market. It cannot predict which way a market will move.
                            </span>
                        </span>

                    </label>

                    {auto && (
                        <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 gap-3">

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

                    {auto && (
                        <div className="mt-4 border-t border-slate-200 pt-3">

                            <label htmlFor="scan-adaptive" className="flex items-start gap-2 text-sm text-slate-800">

                                <input
                                    id="scan-adaptive"
                                    name="scan-adaptive"
                                    type="checkbox"
                                    checked={adaptiveOn}
                                    onChange={(e) => setAdaptiveOn(e.target.checked)}
                                    className="mt-1"
                                />

                                <span>
                                    Adaptive: run several strategies on every market as paper trades, and only trade one that has proven itself.

                                    <span className="block text-xs text-slate-500">
                                        EMA crossover, RSI reversion, Bollinger reversion and range breakout are all tested at once.
                                        Paper trades cost nothing and are saved in this browser.
                                    </span>
                                </span>

                            </label>

                            {adaptiveOn && (
                                <>

                                    <label htmlFor="scan-require-evidence" className="mt-3 flex items-start gap-2 text-sm text-slate-800">

                                        <input
                                            id="scan-require-evidence"
                                            name="scan-require-evidence"
                                            type="checkbox"
                                            checked={effectiveRequireEvidence}
                                            disabled={accountType === "real"}
                                            onChange={(e) => setEvidenceRequired(e.target.checked)}
                                            className="mt-1"
                                        />

                                        <span>
                                            Require statistical evidence before trading
                                            {accountType === "real" ? " (always on for real accounts)" : ""}.

                                            <span className="block text-xs text-slate-500">
                                                Untick on a demo account to let the bot trade the best-ranked strategy once it has enough paper trades, even without proof.
                                            </span>
                                        </span>

                                    </label>

                                    <div className="mt-3 grid grid-cols-2 sm:grid-cols-4 gap-3">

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

                                    <button
                                        type="button"
                                        onClick={handleResetEvidence}
                                        className="mt-3 text-xs text-slate-600 underline"
                                    >
                                        Reset saved evidence for these settings
                                    </button>

                                </>
                            )}

                        </div>
                    )}

                </fieldset>

                {GROUPS.map((g) => (

                    <fieldset
                        key={g.title}
                        disabled={running}
                        className="rounded-lg border border-slate-200 p-3"
                    >

                        <legend className="px-1 text-xs font-semibold text-slate-600">
                            {g.title}
                        </legend>

                        {g.title === "Trade & Execution" && (
                            <p className="mb-3 rounded-lg bg-amber-50 p-3 text-xs text-amber-800">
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


            {notice && (
                <p role="status" className="mt-4 text-xs text-slate-600">
                    {notice}
                </p>
            )}

            {errors.length > 0 && (

                <ul role="alert" className="mt-4 list-disc pl-5 rounded-lg bg-red-50 border border-red-200 p-3 text-sm text-red-700">

                    {errors.map((e) => (
                        <li key={e}>{e}</li>
                    ))}

                </ul>

            )}

            <div className="mt-4 flex gap-3">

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
                            : "Start bot"}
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

            <p className="mt-2 text-xs text-slate-500">
                {workerOwnsSession ? "The background worker is the active trading engine. Analysis, strategy evidence and execution metrics below are sourced from its persisted snapshot." : "The browser bot runs in this tab; use the background bot below for server-side execution."}
                A trade already placed always settles on Deriv.
                Single-market mode uses tick contracts, which some markets don&apos;t offer;
                it halts after repeated rejections.
            </p>

            <WorkerCard
                status={worker.status}
                loaded={worker.loaded}
                busy={worker.busy}
                error={worker.error}
                active={worker.active}
                startBlockedReason={
                    running
                        ? "Stop the browser bot first. Two bots on one account would double-trade."
                        : !auto
                            ? "Turn on auto-select (multi-market) above to use the background bot."
                            : !adaptiveOn
                                ? "Switch on adaptive mode: the background bot needs it."
                                : !currency
                                    ? "Waiting for your account currency from Deriv."
                                    : blocked
                                        ? "Trading is not authorized yet (connect and acknowledge any real-account warning)."
                                        : null
                }
                onStart={handleStartWorker}
                onStop={handleStopWorker}
            />

            <dl className="mt-6 grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">

                <div className="rounded-lg bg-slate-50 p-3">
                    <dt className="text-xs text-slate-500">Session P&amp;L</dt>
                    <dd className={`font-semibold tabular-nums ${stats.pnl < 0 ? "text-red-600" : "text-slate-900"}`}>
                        {money(stats.pnl)}
                    </dd>
                </div>

                <div className="rounded-lg bg-slate-50 p-3">
                    <dt className="text-xs text-slate-500">Trades (W / L)</dt>
                    <dd className="font-semibold tabular-nums text-slate-900">
                        {stats.trades} ({stats.wins} / {stats.losses})
                    </dd>
                </div>

                <div className="rounded-lg bg-slate-50 p-3">
                    <dt className="text-xs text-slate-500">Win rate</dt>
                    <dd className="font-semibold tabular-nums text-slate-900">
                        {stats.winRate === null
                            ? "—"
                            : `${(stats.winRate * 100).toFixed(0)}%`}
                    </dd>
                </div>

                <div className="rounded-lg bg-slate-50 p-3">
                    <dt className="text-xs text-slate-500">Loss streak</dt>
                    <dd className="font-semibold tabular-nums text-slate-900">
                        {stats.consecutiveLosses}
                    </dd>
                </div>

            </dl>

            {stats.trades > 0 && (

                <div className="mt-3 rounded-lg border border-slate-200 p-3 text-sm text-slate-700">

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
                        A win rate only makes money when it stays above break-even.
                        Small samples are unreliable: the cautious estimate is a 95% lower bound.
                    </p>

                </div>

            )}

            {rows && rows.length > 0 && (

                <section className="mt-6">

                    <h3 className="text-sm font-semibold text-slate-700 mb-2">
                        Markets being watched
                    </h3>

                    {decision && (
                        <p className="mb-2 text-xs text-slate-600">
                            Last decision: {decision}
                        </p>
                    )}

                    <div className="overflow-x-auto">

                        <table className="w-full text-sm text-left">

                            <thead className="text-xs text-slate-500">
                                <tr>
                                    <th className="py-1 pr-3">Market</th>
                                    <th className="py-1 pr-3">Price</th>
                                    <th className="py-1 pr-3">Signal</th>
                                    <th className="py-1 pr-3">Trades (W)</th>
                                    <th className="py-1">Status</th>
                                </tr>
                            </thead>

                            <tbody>

                                {rows.map((r) => (

                                    <tr key={r.symbol} className="border-t border-slate-100 text-slate-800">

                                        <td className="py-1 pr-3">
                                            {markets.nameOf(r.symbol)}
                                        </td>

                                        <td className="py-1 pr-3 tabular-nums">
                                            {r.lastPrice ?? "—"}
                                        </td>

                                        <td className="py-1 pr-3">
                                            {r.signal === "CALL"
                                                ? "Higher"
                                                : r.signal === "PUT"
                                                    ? "Lower"
                                                    : "—"}
                                        </td>

                                        <td className="py-1 pr-3 tabular-nums">
                                            {r.trades} ({r.wins})
                                        </td>

                                        <td className="py-1 text-xs text-slate-500">
                                            {r.excluded
                                                ? `Dropped: ${r.excluded}`
                                                : "Watching"}
                                        </td>

                                    </tr>

                                ))}

                            </tbody>

                        </table>

                    </div>

                </section>

            )}

            {strategies && strategies.length > 0 && (

                <section className="mt-6">

                    <h3 className="text-sm font-semibold text-slate-700 mb-1">
                        Strategy paper results
                    </h3>

                    {evidenceNote && (
                        <p className="mb-2 text-xs text-slate-600">
                            {evidenceNote}
                        </p>
                    )}

                    <div className="overflow-x-auto">

                        <table className="w-full text-sm text-left">

                            <thead className="text-xs text-slate-500">
                                <tr>
                                    <th className="py-1 pr-3">Market</th>
                                    <th className="py-1 pr-3">Strategy</th>
                                    <th className="py-1 pr-3">Paper trades</th>
                                    <th className="py-1 pr-3">Win rate</th>
                                    <th className="py-1 pr-3">Cautious</th>
                                    <th className="py-1">Status</th>
                                </tr>
                            </thead>

                            <tbody>

                                {strategies.map((r) => (

                                    <tr
                                        key={`${r.symbol}|${r.strategyId}`}
                                        className="border-t border-slate-100 text-slate-800"
                                    >

                                        <td className="py-1 pr-3">
                                            {markets.nameOf(r.symbol)}
                                        </td>

                                        <td className="py-1 pr-3">
                                            {r.label}
                                        </td>

                                        <td className="py-1 pr-3 tabular-nums">
                                            {r.n}
                                        </td>

                                        <td className="py-1 pr-3 tabular-nums">
                                            {pct(r.winRatePct)}
                                        </td>

                                        <td className="py-1 pr-3 tabular-nums">
                                            {pct(r.lowerPct)}
                                        </td>

                                        <td className={`py-1 text-xs ${r.status === "qualified"
                                            ? "text-emerald-700 font-semibold"
                                            : "text-slate-500"}`}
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

                    <p className="mt-1 text-xs text-slate-500">
                        Paper trades enter on the signal tick; real contracts start on the next tick,
                        so live results will differ a little.
                    </p>

                </section>

            )}

            {!rows && (

                <dl className="mt-3 grid grid-cols-3 gap-3 text-sm">

                    <div className="rounded-lg bg-slate-50 p-3">
                        <dt className="text-xs text-slate-500">Fast EMA</dt>
                        <dd className="font-semibold tabular-nums text-slate-900">
                            {num(indicators.fast)}
                        </dd>
                    </div>

                    <div className="rounded-lg bg-slate-50 p-3">
                        <dt className="text-xs text-slate-500">Slow EMA</dt>
                        <dd className="font-semibold tabular-nums text-slate-900">
                            {num(indicators.slow)}
                        </dd>
                    </div>

                    <div className="rounded-lg bg-slate-50 p-3">
                        <dt className="text-xs text-slate-500">RSI</dt>
                        <dd className="font-semibold tabular-nums text-slate-900">
                            {num(indicators.rsi, 1)}
                        </dd>
                    </div>

                </dl>

            )}

            <section className="mt-6">

                <h3 className="text-sm font-semibold text-slate-700 mb-2">
                    Trades this session
                </h3>

                {trades.length === 0 ? (

                    <p className="text-sm text-slate-500">
                        No trades yet.
                    </p>

                ) : (

                    <div className="overflow-x-auto">

                        <table className="w-full text-sm text-left">

                            <thead className="text-xs text-slate-500">
                                <tr>
                                    <th className="py-1 pr-3">Time</th>
                                    <th className="py-1 pr-3">Market</th>
                                    <th className="py-1 pr-3">Side</th>
                                    <th className="py-1 pr-3">Stake</th>
                                    <th className="py-1 pr-3">Result</th>
                                    <th className="py-1 pr-3">Profit</th>
                                    <th className="py-1">Why</th>
                                </tr>
                            </thead>

                            <tbody>

                                {[...trades].reverse().map((t) => (

                                    <tr key={t.id} className="border-t border-slate-100 text-slate-800">

                                        <td className="py-1 pr-3 tabular-nums">
                                            {new Date(t.openedAt).toLocaleTimeString()}
                                        </td>

                                        <td className="py-1 pr-3">
                                            {markets.nameOf(t.symbol)}
                                        </td>

                                        <td className="py-1 pr-3">
                                            {t.side === "CALL" ? "Higher" : "Lower"}
                                        </td>

                                        <td className="py-1 pr-3 tabular-nums">
                                            {t.stake.toFixed(2)}
                                        </td>

                                        <td className="py-1 pr-3">
                                            {t.result}
                                        </td>

                                        <td className={`py-1 pr-3 tabular-nums ${t.profit !== null && t.profit < 0
                                            ? "text-red-600"
                                            : ""}`}
                                        >
                                            {t.profit === null ? "—" : money(t.profit)}
                                        </td>

                                        <td className="py-1 text-xs text-slate-500">
                                            {t.reason}
                                        </td>

                                    </tr>

                                ))}

                            </tbody>

                        </table>

                    </div>

                )}

            </section>

        </div>
    );
}