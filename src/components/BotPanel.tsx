"use client";

import { useEffect, useState } from "react";
import { useActiveSymbols } from "../hooks/useActiveSymbols";
import type { useDerivWebSocket } from "../hooks/useDerivWebSocket";
import { useTradingBot, type AutoMode } from "../hooks/useTradingBot";
import type { Phase } from "../strategy/engine";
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

type PhaseDisplay = {
    label: string;
    className: string;
};

const FALLBACK_PHASE: PhaseDisplay = {
    label: "Stopped",
    className: "bg-slate-200 text-slate-700",
};

const PHASE: Record<Phase, PhaseDisplay> = {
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

function getPhaseDisplay(phase: unknown): PhaseDisplay {
    if (typeof phase === "string" && Object.hasOwn(PHASE, phase)) {
        return PHASE[phase as Phase];
    }
    return FALLBACK_PHASE;
}

const inputClass =
    "w-full p-2 rounded-lg border border-slate-300 text-slate-900 text-sm disabled:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500";

const toStrings = <T extends object>(o: T): Record<keyof T, string> =>
    Object.fromEntries(
        Object.entries(o).map(([k, v]) => [k, String(v)])
    ) as Record<keyof T, string>;

const parseNum = (raw: string | undefined): number => {
    if (raw === undefined || raw.trim() === "") return Number.NaN;
    return Number(raw);
};

export default function BotPanel({
    ws,
    accountType,
    symbol,
    blocked = false,
    onRunningChange,
}: {
    ws: Ws;
    accountType: "demo" | "real";
    symbol: string;
    blocked?: boolean;
    onRunningChange?: (running: boolean) => void;
}) {
    const currency = ws.balance?.currency || null;

    const { snapshot, start, stop, remoteError } = useTradingBot({
        status: ws.status,
        currency,
        symbol,
        send: ws.send,
        addMessageListener: ws.addMessageListener,
        log: ws.log,
    });

    const markets = useActiveSymbols({
        status: ws.status,
        currentSymbol: symbol,
        send: ws.send,
        addMessageListener: ws.addMessageListener,
    });

    const [values, setValues] = useState<Record<keyof BotSettings, string>>(() =>
        toStrings(DEFAULT_SETTINGS)
    );
    const [scanValues, setScanValues] = useState<Record<keyof ScanSettings, string>>(() =>
        toStrings(DEFAULT_SCAN_SETTINGS)
    );
    const [auto, setAuto] = useState<boolean>(false);
    const [unit, setUnit] = useState<DurationUnit>(DEFAULT_SCAN_SETTINGS.durationUnit);
    const [adaptiveOn, setAdaptiveOn] = useState<boolean>(DEFAULT_SCAN_SETTINGS.adaptive);
    const [requireEvidence, setRequireEvidence] = useState<boolean>(
        DEFAULT_SCAN_SETTINGS.requireEvidence
    );
    const [dynamicStaking, setDynamicStaking] = useState<boolean>(
        DEFAULT_SETTINGS.useDynamicStaking
    );
    const [realConfirmed, setRealConfirmed] = useState<boolean>(false);
    const [notice, setNotice] = useState<string | null>(null);
    const [universe, setUniverse] = useState<string | null>(null);
    const [errors, setErrors] = useState<string[]>([]);

    const universeGroups = (Array.isArray(markets.groups) ? markets.groups : []).filter(
        (g) => g.market !== "current"
    );

    const universeKey =
        universe ??
        universeGroups.find((g) => g.market === DEFAULT_SCAN_SETTINGS.universeMarket)?.market ??
        universeGroups[0]?.market ??
        "";

    const phase = snapshot?.phase ?? "stopped";
    const phaseMeta = getPhaseDisplay(phase);
    const stats = snapshot?.stats ?? {
        pnl: 0,
        trades: 0,
        wins: 0,
        losses: 0,
        winRate: null,
        consecutiveLosses: 0,
    };
    const indicators = snapshot?.indicators ?? {
        fast: null,
        slow: null,
        rsi: null,
    };
    const trades = snapshot?.trades;
    const haltReason = snapshot?.haltReason ?? null;
    const rows = snapshot?.markets;
    const decision = snapshot?.decision ?? null;
    const strategies = snapshot?.strategies;
    const evidenceNote = snapshot?.evidenceNote ?? null;

    const running = phase !== "stopped" && phase !== "halted";
    const stopping = running && phase === "open";
    const realAllowed = accountType !== "real" || realConfirmed;
    const canStart = ws.status === "connected" && !!currency && !running && !blocked && realAllowed;

    useEffect(() => {
        onRunningChange?.(running);
    }, [running, onRunningChange]);

    const parseSettings = (): BotSettings => ({
        stake: parseNum(values.stake),
        minStake:
            typeof values.minStake === "string"
                ? parseNum(values.minStake)
                : DEFAULT_SETTINGS.minStake,
        maxStake:
            typeof values.maxStake === "string"
                ? parseNum(values.maxStake)
                : DEFAULT_SETTINGS.maxStake,
        durationTicks: parseNum(values.durationTicks),
        maxSlippagePct: parseNum(values.maxSlippagePct),
        fastPeriod: parseNum(values.fastPeriod),
        slowPeriod: parseNum(values.slowPeriod),
        rsiPeriod: parseNum(values.rsiPeriod),
        rsiOverbought: parseNum(values.rsiOverbought),
        rsiOversold: parseNum(values.rsiOversold),
        maxSessionLoss: parseNum(values.maxSessionLoss),
        sessionTakeProfit: parseNum(values.sessionTakeProfit),
        maxConsecutiveLosses: parseNum(values.maxConsecutiveLosses),
        maxTrades: parseNum(values.maxTrades),
        cooldownSeconds: parseNum(values.cooldownSeconds),
        useDynamicStaking: dynamicStaking,
    });

    const parseScan = (): ScanSettings => {
        const nums = Object.fromEntries(
            [...SCAN_FIELDS, ...ADAPTIVE_FIELDS].map((field) => [
                field.key,
                parseNum(scanValues[field.key]),
            ])
        ) as Record<ScanNumberKey, number>;

        return {
            ...nums,
            universeMarket: universeKey,
            durationUnit: unit,
            adaptive: adaptiveOn,
            requireEvidence: adaptiveOn ? requireEvidence : false,
        };
    };

    async function handleStart() {
        setNotice(null);
        setErrors([]);

        if (accountType === "real" && !realConfirmed) {
            setErrors([
                "Confirm real-account risk acknowledgment before starting trades on a real account.",
            ]);
            return;
        }

        const parsed = parseSettings();
        let mode: AutoMode | undefined;

        if (auto) {
            const scan = parseScan();
            const group = universeGroups.find((g) => g.market === universeKey);
            const maxSymbols = Number.isFinite(scan.maxSymbols) ? Math.max(0, scan.maxSymbols) : 0;
            const symbols = (group?.items ?? []).slice(0, maxSymbols).map((s) => s.symbol);

            if (symbols.length === 0) {
                setErrors([
                    "No markets available for multi-market selection. Wait for active symbols to load or uncheck multi-market auto-select.",
                ]);
                return;
            }

            mode = { scan, symbols };
        } else if (!symbol) {
            setErrors(["Select a single market symbol or enable multi-market auto-select."]);
            return;
        }

        const nextErrors = await start(parsed, mode);
        setErrors(Array.isArray(nextErrors) ? nextErrors : []);
    }

    function handleResetEvidence() {
        if (!auto) {
            setNotice("Enable multi-market auto-select before resetting scanning evidence.");
            return;
        }

        const settings = parseSettings();
        const scan = parseScan();
        clearEvidence(evidenceKey(settings, scan));
        setNotice("Saved paper-trading evidence for these settings was cleared.");
    }

    const money = (n: number) =>
        `${n >= 0 ? "+" : ""}${n.toFixed(2)}${currency ? ` ${currency}` : ""}`;

    const num = (n: number | null | undefined, d = 3) =>
        n === null || n === undefined || !Number.isFinite(n) ? "—" : n.toFixed(d);

    const pct = (n: number | null | undefined) =>
        n === null || n === undefined || !Number.isFinite(n) ? "—" : `${n.toFixed(1)}%`;

    const safeTrades = Array.isArray(trades) ? trades : [];
    const breakeven = breakevenWinRatePct(safeTrades);
    const targetPct = auto ? Number(scanValues.targetWinRatePct) : null;
    const safeRows = Array.isArray(rows) ? rows : null;
    const safeStrategies = Array.isArray(strategies) ? strategies : [];
    const neededTrades = Number(scanValues.minShadowTrades) || DEFAULT_SCAN_SETTINGS.minShadowTrades;

    return (
        <div className="w-full max-w-3xl bg-white p-6 rounded-2xl shadow-lg border border-slate-200 text-slate-900">
            <div className="flex items-center justify-between mb-2">
                <h2 className="text-xl font-bold text-slate-800">Strategy</h2>
                <span className={`rounded-full px-3 py-1 text-xs font-semibold ${phaseMeta.className}`}>
                    {phaseMeta.label}
                </span>
            </div>

            <p className="text-xs text-slate-500 mb-4">
                Automated execution and risk controls. Validate every strategy with out-of-sample testing;
                target win rates are benchmarks, not guarantees.
            </p>

            {haltReason && (
                <p
                    role="alert"
                    className="mb-4 rounded-lg bg-red-50 border border-red-200 p-3 text-sm text-red-700"
                >
                    Bot halted: {haltReason}
                </p>
            )}

            {accountType === "real" && (
                <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                    <label className="flex items-start gap-2">
                        <input
                            type="checkbox"
                            checked={realConfirmed}
                            disabled={running}
                            onChange={(e) => setRealConfirmed(e.target.checked)}
                            className="mt-1"
                        />
                        <span>
                            <strong>Real account active:</strong> I understand real funds will be staked and have
                            tested my settings and risk limits on demo first.
                        </span>
                    </label>
                </div>
            )}

            <div className="space-y-4">
                <fieldset disabled={running} className="rounded-lg border border-slate-200 p-3">
                    <legend className="px-1 text-xs font-semibold text-slate-600">Market selection</legend>

                    <label className="flex items-start gap-2 text-sm text-slate-800">
                        <input
                            type="checkbox"
                            checked={auto}
                            onChange={(e) => setAuto(e.target.checked)}
                            className="mt-1"
                        />
                        <span>
                            Multi-market auto-select
                            <span className="block text-xs text-slate-500">
                                When unchecked, the bot trades only the selected market ({symbol || "none"}) using
                                tick contracts. When checked, it scans and compares markets in the chosen group.
                            </span>
                        </span>
                    </label>

                    {auto && (
                        <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 gap-3">
                            <div>
                                <label
                                    htmlFor="scan-universe"
                                    className="block text-xs font-medium text-slate-700 mb-1"
                                >
                                    Market category
                                </label>
                                <select
                                    id="scan-universe"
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
                                <label
                                    htmlFor="scan-unit"
                                    className="block text-xs font-medium text-slate-700 mb-1"
                                >
                                    Duration unit
                                </label>
                                <select
                                    id="scan-unit"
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
                                    <label
                                        htmlFor={`scan-${f.key}`}
                                        className="block text-xs font-medium text-slate-700 mb-1"
                                    >
                                        {f.label}
                                    </label>
                                    <input
                                        id={`scan-${f.key}`}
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
                            <label className="flex items-start gap-2 text-sm text-slate-800">
                                <input
                                    type="checkbox"
                                    checked={adaptiveOn}
                                    onChange={(e) => setAdaptiveOn(e.target.checked)}
                                    className="mt-1"
                                />
                                <span>
                                    Adaptive strategy selection
                                    <span className="block text-xs text-slate-500">
                                        Evaluates candidate strategies in paper mode across watched markets before
                                        routing live orders.
                                    </span>
                                </span>
                            </label>

                            {adaptiveOn && (
                                <>
                                    <label className="mt-3 flex items-start gap-2 text-sm text-slate-800">
                                        <input
                                            type="checkbox"
                                            checked={requireEvidence}
                                            onChange={(e) => setRequireEvidence(e.target.checked)}
                                            className="mt-1"
                                        />
                                        <span>
                                            Require statistical evidence before live trading
                                            <span className="block text-xs text-slate-500">
                                                Waits for at least {neededTrades} paper outcomes per candidate and
                                                checks target and break-even thresholds before trading. Uncheck to
                                                allow earlier live execution during testing.
                                            </span>
                                        </span>
                                    </label>

                                    <div className="mt-3 grid grid-cols-2 sm:grid-cols-4 gap-3">
                                        {ADAPTIVE_FIELDS.map((f) => (
                                            <div key={f.key}>
                                                <label
                                                    htmlFor={`adaptive-${f.key}`}
                                                    className="block text-xs font-medium text-slate-700 mb-1"
                                                >
                                                    {f.label}
                                                </label>
                                                <input
                                                    id={`adaptive-${f.key}`}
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
                        <legend className="px-1 text-xs font-semibold text-slate-600">{g.title}</legend>

                        {g.title === "Trade & Execution" && (
                            <label className="mb-3 flex items-center gap-2 rounded-lg bg-slate-50 p-2.5 text-xs text-slate-700">
                                <input
                                    type="checkbox"
                                    checked={dynamicStaking}
                                    onChange={(e) => setDynamicStaking(e.target.checked)}
                                />
                                <span>Use dynamic stake sizing (bounded by min/max stake and risk limits)</span>
                            </label>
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

            {remoteError && (
                <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
                    Remote worker: {remoteError}
                </div>
            )}

            {notice && (
                <p role="status" className="mt-4 text-xs text-slate-600">
                    {notice}
                </p>
            )}

            {errors.length > 0 && (
                <ul
                    role="alert"
                    className="mt-4 list-disc pl-5 rounded-lg bg-red-50 border border-red-200 p-3 text-sm text-red-700"
                >
                    {errors.map((e) => (
                        <li key={e}>{e}</li>
                    ))}
                </ul>
            )}

            <div className="mt-4 flex gap-3">
                <button
                    type="button"
                    onClick={handleStart}
                    disabled={!canStart}
                    className="flex-1 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 disabled:cursor-not-allowed text-white font-semibold p-3 rounded-lg transition-colors"
                >
                    {ws.status !== "connected"
                        ? "Connect to Deriv first"
                        : blocked
                            ? "Trading not authorized"
                            : !realAllowed
                                ? "Confirm real account risk"
                                : "Start bot"}
                </button>

                <button
                    type="button"
                    onClick={stop}
                    disabled={!running}
                    className="bg-red-600 hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed text-white font-semibold px-6 py-3 rounded-lg transition-colors"
                >
                    {stopping ? "Stop after trade" : "Stop"}
                </button>
            </div>

            <p className="mt-2 text-xs text-slate-500">
                {process.env.NEXT_PUBLIC_REMOTE_TRADING === "true"
                    ? "Remote mode: the worker manages the Deriv session, so this browser may close after the worker reports Running. A process restart fails closed and requires a manual restart."
                    : "Local mode: the bot runs in this browser tab. Keep it open while trading."}{" "}
                An already-placed contract settles on Deriv.
            </p>

            <dl className="mt-6 grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
                <div className="rounded-lg bg-slate-50 p-3">
                    <dt className="text-xs text-slate-500">Session P&amp;L</dt>
                    <dd
                        className={`font-semibold tabular-nums ${stats.pnl < 0 ? "text-red-600" : "text-slate-900"
                            }`}
                    >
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
                        {stats.winRate === null ? "—" : `${(stats.winRate * 100).toFixed(0)}%`}
                    </dd>
                </div>

                <div className="rounded-lg bg-slate-50 p-3">
                    <dt className="text-xs text-slate-500">Loss streak</dt>
                    <dd className="font-semibold tabular-nums text-slate-900">{stats.consecutiveLosses}</dd>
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
                        A win rate only makes money when it stays above break-even. Small samples are unreliable:
                        the cautious estimate is a 95% lower bound.
                    </p>
                </div>
            )}

            {safeRows && safeRows.length > 0 && (
                <section className="mt-6">
                    <h3 className="text-sm font-semibold text-slate-700 mb-2">Markets being watched</h3>

                    {decision && <p className="mb-2 text-xs text-slate-600">Last decision: {decision}</p>}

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
                                {safeRows.map((r) => (
                                    <tr key={r.symbol} className="border-t border-slate-100 text-slate-800">
                                        <td className="py-1 pr-3">{markets.nameOf(r.symbol)}</td>
                                        <td className="py-1 pr-3 tabular-nums">{r.lastPrice ?? "—"}</td>
                                        <td className="py-1 pr-3">
                                            {r.signal === "CALL" ? "Higher" : r.signal === "PUT" ? "Lower" : "—"}
                                        </td>
                                        <td className="py-1 pr-3 tabular-nums">
                                            {r.trades} ({r.wins})
                                        </td>
                                        <td className="py-1 text-xs text-slate-500">
                                            {r.excluded ? `Dropped: ${r.excluded}` : "Watching"}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </section>
            )}

            {safeStrategies.length > 0 && (
                <section className="mt-6">
                    <h3 className="text-sm font-semibold text-slate-700 mb-1">
                        Adaptive learning &amp; strategy performance
                    </h3>

                    {evidenceNote && (
                        <p className="mb-2 text-xs text-slate-600">
                            {evidenceNote} Verified live settlements are tracked separately and included in the
                            strategy evidence; each completed trade is saved immediately.
                        </p>
                    )}

                    <div className="overflow-x-auto">
                        <table className="w-full text-sm text-left">
                            <thead className="text-xs text-slate-500">
                                <tr>
                                    <th className="py-1 pr-3">Market</th>
                                    <th className="py-1 pr-3">Strategy</th>
                                    <th className="py-1 pr-3">Evidence</th>
                                    <th className="py-1 pr-3">Settled trades</th>
                                    <th className="py-1 pr-3">Settled wins</th>
                                    <th className="py-1 pr-3">Win rate</th>
                                    <th className="py-1 pr-3">Cautious</th>
                                    <th className="py-1">Status</th>
                                </tr>
                            </thead>
                            <tbody>
                                {safeStrategies.map((r) => (
                                    <tr
                                        key={`${r.symbol}|${r.strategyId}|${r.side ?? "both"}`}
                                        className="border-t border-slate-100 text-slate-800"
                                    >
                                        <td className="py-1 pr-3">{markets.nameOf(r.symbol)}</td>
                                        <td className="py-1 pr-3">
                                            {r.label} ·{" "}
                                            {r.side === "CALL"
                                                ? "Higher"
                                                : r.side === "PUT"
                                                    ? "Lower"
                                                    : "Both"}
                                        </td>
                                        <td className="py-1 pr-3 tabular-nums">{r.n}</td>
                                        <td className="py-1 pr-3 tabular-nums">{r.liveTrades ?? 0}</td>
                                        <td className="py-1 pr-3 tabular-nums">{r.liveWins ?? 0}</td>
                                        <td className="py-1 pr-3 tabular-nums">{pct(r.winRatePct)}</td>
                                        <td className="py-1 pr-3 tabular-nums">{pct(r.lowerPct)}</td>
                                        <td
                                            className={`py-1 text-xs ${r.status === "qualified"
                                                ? "text-emerald-700 font-semibold"
                                                : "text-slate-500"
                                                }`}
                                        >
                                            {r.status === "qualified"
                                                ? "Qualified"
                                                : r.status === "collecting"
                                                    ? `Collecting evidence (${r.n}/${neededTrades})`
                                                    : "Below break-even"}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>

                    <p className="mt-1 text-xs text-slate-500">
                        Paper outcomes are simulated from the signal tick and are not broker results. Live settlements
                        are evaluated separately; past performance does not guarantee future outcomes.
                    </p>
                </section>
            )}

            {!safeRows && (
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
                <h3 className="text-sm font-semibold text-slate-700 mb-2">Trades this session</h3>

                {safeTrades.length === 0 ? (
                    <p className="text-sm text-slate-500">No trades yet.</p>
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
                                {[...safeTrades].reverse().map((t) => (
                                    <tr key={t.id} className="border-t border-slate-100 text-slate-800">
                                        <td className="py-1 pr-3 tabular-nums">
                                            {new Date(t.openedAt).toLocaleTimeString()}
                                        </td>
                                        <td className="py-1 pr-3">{markets.nameOf(t.symbol)}</td>
                                        <td className="py-1 pr-3">{t.side === "CALL" ? "Higher" : "Lower"}</td>
                                        <td className="py-1 pr-3 tabular-nums">{t.stake.toFixed(2)}</td>
                                        <td className="py-1 pr-3">{t.result}</td>
                                        <td
                                            className={`py-1 pr-3 tabular-nums ${t.profit !== null && t.profit < 0 ? "text-red-600" : ""
                                                }`}
                                        >
                                            {t.profit === null ? "—" : money(t.profit)}
                                        </td>
                                        <td className="py-1 text-xs text-slate-500">{t.reason}</td>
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