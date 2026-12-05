"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import BotPanel from "../components/BotPanel";
import QuoteBoard from "../components/QuoteBoard";
import AgentInsightPanel from "../components/AgentInsightPanel";
import LiveMarketChart from "../components/LiveMarketChart";
import { useDerivAccount } from "../hooks/useDerivAccount";
import {
  useDerivWebSocket,
  type ConnectionStatus,
} from "../hooks/useDerivWebSocket";

type WorkspaceTab = "terminal" | "account";

type StatusMeta = {
  label: string;
  className: string;
  dotClass: string;
};

const FALLBACK_STATUS: StatusMeta = {
  label: "Disconnected",
  className: "text-slate-400",
  dotClass: "bg-slate-500",
};

const STATUS: Record<ConnectionStatus, StatusMeta> = {
  disconnected: {
    label: "Disconnected",
    className: "text-slate-400",
    dotClass: "bg-slate-500",
  },
  connecting: {
    label: "Connecting...",
    className: "text-amber-400",
    dotClass: "bg-amber-400 animate-pulse",
  },
  connected: {
    label: "Connected",
    className: "text-emerald-400",
    dotClass: "bg-emerald-400",
  },
  reconnecting: {
    label: "Reconnecting...",
    className: "text-amber-400",
    dotClass: "bg-amber-400 animate-pulse",
  },
  error: {
    label: "Connection failed",
    className: "text-red-400",
    dotClass: "bg-red-400",
  },
};

function getStatusDisplay(status: unknown): StatusMeta {
  if (typeof status === "string" && Object.hasOwn(STATUS, status)) {
    return STATUS[status as ConnectionStatus];
  }
  return FALLBACK_STATUS;
}

const inputClass =
  "w-full p-3 rounded-lg border border-slate-700 bg-slate-950 text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-500";

function OnboardingForm({
  saving,
  error,
  onSubmit,
}: {
  saving: boolean;
  error: string | null;
  onSubmit: (v: {
    appId: string;
    pat: string;
    accountId: string;
    symbol: string;
  }) => Promise<boolean>;
}) {
  const [appId, setAppId] = useState("");
  const [pat, setPat] = useState("");
  const [accountId, setAccountId] = useState("");
  const [symbol, setSymbol] = useState("R_100");

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();

    const ok = await onSubmit({
      appId: appId.trim(),
      pat,
      accountId: accountId.trim(),
      symbol: symbol.trim().toUpperCase(),
    });

    if (ok) {
      setPat("");
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4" autoComplete="off">
      <div className="rounded-xl border border-blue-500/30 bg-blue-500/10 p-4 text-xs text-blue-200 space-y-2">
        <p className="font-semibold text-sm">Connect your Deriv account</p>
        <p>Enter your Deriv API credentials to initialize the trading terminal.</p>
        <p>
          Generate your credentials through{" "}
          <a
            className="underline font-semibold"
            href="https://developers.deriv.com"
            target="_blank"
            rel="noopener noreferrer"
          >
            Deriv API
          </a>
          .
        </p>
        <p className="text-amber-300">
          Never share your Personal Access Token with another person.
        </p>
      </div>

      <div>
        <label htmlFor="appId" className="block text-sm font-medium text-slate-300 mb-1">
          App ID
        </label>
        <input
          id="appId"
          required
          inputMode="numeric"
          placeholder="e.g. 1089"
          value={appId}
          onChange={(e) => setAppId(e.target.value)}
          className={inputClass}
        />
      </div>

      <div>
        <label htmlFor="pat" className="block text-sm font-medium text-slate-300 mb-1">
          Personal Access Token
        </label>
        <input
          id="pat"
          type="password"
          required
          autoComplete="new-password"
          placeholder="Deriv API Token"
          value={pat}
          onChange={(e) => setPat(e.target.value)}
          className={inputClass}
        />
      </div>

      <div>
        <label htmlFor="accountId" className="block text-sm font-medium text-slate-300 mb-1">
          Account ID
        </label>
        <input
          id="accountId"
          required
          placeholder="e.g. CR1234567"
          value={accountId}
          onChange={(e) => setAccountId(e.target.value)}
          className={inputClass}
        />
      </div>

      <div>
        <label htmlFor="symbol" className="block text-sm font-medium text-slate-300 mb-1">
          Primary Market Symbol
        </label>
        <input
          id="symbol"
          required
          placeholder="e.g. R_100"
          value={symbol}
          onChange={(e) => setSymbol(e.target.value)}
          className={inputClass}
        />
      </div>

      {error && (
        <p
          role="alert"
          className="rounded-lg bg-red-500/10 border border-red-500/30 p-3 text-sm text-red-300"
        >
          {error}
        </p>
      )}

      <button
        type="submit"
        disabled={saving}
        className="w-full bg-blue-600 hover:bg-blue-700 disabled:bg-slate-700 disabled:text-slate-400 disabled:cursor-not-allowed text-white font-semibold p-3 rounded-lg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900"
      >
        {saving ? "Verifying credentials..." : "Connect Deriv Account"}
      </button>
    </form>
  );
}

export default function DerivBotPage() {
  const acct = useDerivAccount();
  const ws = useDerivWebSocket();

  const [activeTab, setActiveTab] = useState<WorkspaceTab>("terminal");
  const [botRunning, setBotRunning] = useState(false);
  const [manualBusy, setManualBusy] = useState(false);
  const [liveAcknowledged, setLiveAcknowledged] = useState(false);
  const [followLogs, setFollowLogs] = useState(false);

  const logContainerRef = useRef<HTMLDivElement>(null);
  const logs = Array.isArray(ws.logs) ? ws.logs : [];
  const priceHistory = Array.isArray(ws.priceHistory) ? ws.priceHistory : [];

  // Only scroll inside the log box when the user explicitly opts into followLogs.
  useEffect(() => {
    if (!followLogs) return;
    const el = logContainerRef.current;
    if (!el) return;

    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom <= 80) {
      el.scrollTop = el.scrollHeight;
    }
  }, [logs, followLogs]);

  const statusMeta = getStatusDisplay(ws.status);
  const busy = ws.status === "connecting" || ws.status === "reconnecting";
  const connected = ws.status === "connected";

  const account = acct.account;
  const accountType = account?.accountType ?? ws.accountType;
  const isRealAccount = accountType === "real";
  const activeSymbol = ws.symbol ?? account?.symbol ?? "R_100";

  const tradingBlocked =
    !connected || manualBusy || (isRealAccount && !liveAcknowledged);

  const balanceText = ws.balance
    ? `${ws.balance.amount.toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} ${ws.balance.currency}`
    : "—";

  const tickText = ws.tick
    ? ws.tick.pipSize !== null && Number.isFinite(ws.tick.pipSize)
      ? ws.tick.quote.toFixed(ws.tick.pipSize)
      : String(ws.tick.quote)
    : "—";

  async function handleRemove() {
    ws.disconnect();
    setBotRunning(false);
    setLiveAcknowledged(false);
    await acct.remove();
  }

  function handleDisconnect() {
    ws.disconnect();
    setBotRunning(false);
    setLiveAcknowledged(false);
  }

  return (
    <main className="min-h-screen bg-slate-950 text-slate-100 p-4 py-6">
      <div className="mx-auto max-w-6xl space-y-5">
        {/* Top Command & Telemetry Header */}
        <header className="rounded-2xl bg-slate-900 border border-slate-800 p-4 sm:p-5 shadow-xl">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-xl sm:text-2xl font-black tracking-tight text-white">
                  Deriv Bot Terminal
                </h1>
                <span className="text-xs bg-blue-500/10 text-blue-300 px-2.5 py-0.5 rounded-full border border-blue-500/30 font-mono">
                  v3.6
                </span>
                {account && (
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-xs font-semibold uppercase ${isRealAccount
                      ? "bg-red-500/10 text-red-400 border border-red-500/30"
                      : "bg-emerald-500/10 text-emerald-400 border border-emerald-500/30"
                      }`}
                  >
                    {isRealAccount ? "Real" : "Demo"}
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400 mt-1">
                Multi-market scanning, quote validation and risk-controlled execution
              </p>
            </div>

            {account && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={ws.connect}
                  disabled={busy || connected}
                  className="bg-blue-600 hover:bg-blue-700 disabled:bg-slate-800 disabled:text-slate-500 disabled:cursor-not-allowed text-white text-sm font-semibold px-4 py-2 rounded-lg transition-colors"
                >
                  {busy
                    ? "Connecting..."
                    : connected
                      ? "Connected"
                      : "Connect Gateway"}
                </button>
                <button
                  type="button"
                  onClick={handleDisconnect}
                  disabled={!connected && !busy}
                  className="bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed text-slate-200 text-sm font-semibold px-3.5 py-2 rounded-lg transition-colors"
                >
                  Disconnect
                </button>
              </div>
            )}
          </div>

          {account && (
            <>
              {/* Compact Live Telemetry Strip */}
              <dl
                className="mt-4 pt-4 border-t border-slate-800 grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm"
                aria-live="polite"
              >
                <div className="rounded-xl bg-slate-950/70 border border-slate-800/80 px-3.5 py-2.5">
                  <dt className="text-[11px] uppercase tracking-wider text-slate-500">
                    Gateway
                  </dt>
                  <dd
                    className={`mt-1 font-mono font-semibold flex items-center gap-2 ${statusMeta.className}`}
                  >
                    <span
                      className={`h-2 w-2 rounded-full ${statusMeta.dotClass}`}
                    />
                    {statusMeta.label}
                  </dd>
                </div>

                <div className="rounded-xl bg-slate-950/70 border border-slate-800/80 px-3.5 py-2.5">
                  <dt className="text-[11px] uppercase tracking-wider text-slate-500">
                    Balance
                  </dt>
                  <dd className="mt-1 font-mono font-bold text-white tabular-nums">
                    {balanceText}
                  </dd>
                </div>

                <div className="rounded-xl bg-slate-950/70 border border-slate-800/80 px-3.5 py-2.5">
                  <dt className="text-[11px] uppercase tracking-wider text-slate-500">
                    Feed ({activeSymbol})
                  </dt>
                  <dd className="mt-1 font-mono font-semibold text-emerald-400 tabular-nums">
                    {tickText}
                  </dd>
                </div>

                <div className="rounded-xl bg-slate-950/70 border border-slate-800/80 px-3.5 py-2.5">
                  <dt className="text-[11px] uppercase tracking-wider text-slate-500">
                    Auto Bot Gate
                  </dt>
                  <dd
                    className={`mt-1 font-semibold ${tradingBlocked ? "text-amber-400" : "text-emerald-400"
                      }`}
                  >
                    {botRunning
                      ? "Running"
                      : tradingBlocked
                        ? "Blocked"
                        : "Ready"}
                  </dd>
                </div>
              </dl>

              {/* Workspace Tabs */}
              <nav
                aria-label="Workspace views"
                className="mt-4 flex items-center gap-2 border-t border-slate-800 pt-3"
              >
                <button
                  type="button"
                  onClick={() => setActiveTab("terminal")}
                  className={`px-3.5 py-1.5 rounded-lg text-sm font-medium transition-colors ${activeTab === "terminal"
                    ? "bg-blue-600 text-white"
                    : "bg-slate-950 text-slate-400 hover:text-slate-200 border border-slate-800"
                    }`}
                >
                  Trading Terminal
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("account")}
                  className={`px-3.5 py-1.5 rounded-lg text-sm font-medium transition-colors ${activeTab === "account"
                    ? "bg-blue-600 text-white"
                    : "bg-slate-950 text-slate-400 hover:text-slate-200 border border-slate-800"
                    }`}
                >
                  Account &amp; Risk Gate
                </button>
              </nav>
            </>
          )}
        </header>

        {acct.loading ? (
          <div
            className="rounded-2xl bg-slate-900 border border-slate-800 p-8 text-center text-slate-400"
            role="status"
          >
            Loading account configuration...
          </div>
        ) : !account ? (
          <div className="mx-auto max-w-xl rounded-2xl bg-slate-900 border border-slate-800 p-6 shadow-xl">
            <OnboardingForm
              saving={acct.saving}
              error={acct.error}
              onSubmit={acct.save}
            />
          </div>
        ) : activeTab === "account" ? (
          <section className="rounded-2xl bg-slate-900 border border-slate-800 p-6 space-y-5 shadow-xl">
            <div className="grid sm:grid-cols-3 gap-4 bg-slate-950/70 p-4 rounded-xl border border-slate-800 text-sm">
              <div>
                <p className="text-xs text-slate-500">Account ID</p>
                <p className="text-white font-mono mt-1">{account.accountId}</p>
              </div>
              <div>
                <p className="text-xs text-slate-500">Application ID</p>
                <p className="text-white font-mono mt-1">{account.appId}</p>
              </div>
              <div>
                <p className="text-xs text-slate-500">Account Type</p>
                <p className="text-white font-semibold mt-1 uppercase">
                  {isRealAccount ? "Real Account" : "Demo Account"}
                </p>
              </div>
            </div>

            {isRealAccount && (
              <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-4">
                <p className="font-semibold text-red-300 text-sm">
                  Real-money trading enabled
                </p>
                <p className="mt-2 text-xs leading-relaxed text-red-200/80">
                  Automated trades will use real funds. Verify your risk settings
                  and test on a demo account before enabling live execution.
                </p>
                <label className="mt-4 flex items-start gap-3 cursor-pointer text-sm text-slate-200">
                  <input
                    type="checkbox"
                    checked={liveAcknowledged}
                    onChange={(e) => setLiveAcknowledged(e.target.checked)}
                    className="mt-1 h-4 w-4 accent-red-500"
                  />
                  <span>
                    I understand that automated trading can lose real money and I
                    authorize the bot to operate on this account.
                  </span>
                </label>
              </div>
            )}

            <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 text-xs text-slate-400">
              {!connected
                ? "Connect the Deriv gateway before starting automated trading."
                : manualBusy
                  ? "A manual trading operation is in progress."
                  : isRealAccount && !liveAcknowledged
                    ? "Acknowledge the real-account risk warning above to unlock automated trading."
                    : "Gateway connected and risk gate checks are active."}
            </div>

            <div className="border-t border-slate-800 pt-4 flex flex-wrap justify-between items-center gap-3">
              <button
                type="button"
                onClick={handleRemove}
                className="text-xs text-red-400 hover:text-red-300 underline rounded"
              >
                Revoke Account Authorization
              </button>
              <span className="text-[11px] text-slate-500">
                Account credentials managed by account hook
              </span>
            </div>

            {acct.error && (
              <p role="alert" className="text-sm text-red-400">
                {acct.error}
              </p>
            )}
          </section>
        ) : (
          /* Active Trading Terminal View */
          <div className="grid lg:grid-cols-12 gap-5 items-start">
            {/* Left Column: Price Action, Agent Telemetry & Logs */}
            <div className="lg:col-span-7 space-y-5">
              <LiveMarketChart symbol={activeSymbol} prices={priceHistory} />
              <AgentInsightPanel symbol={activeSymbol} prices={priceHistory} />

              <section
                className="rounded-2xl bg-slate-900 border border-slate-800 p-4 shadow-xl"
                aria-labelledby="activity-heading"
              >
                <div className="flex items-center justify-between gap-2 mb-2.5">
                  <h2
                    id="activity-heading"
                    className="text-xs font-semibold text-slate-400 uppercase tracking-wider"
                  >
                    Activity Log
                  </h2>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setFollowLogs((prev) => !prev)}
                      className={`text-[11px] px-2.5 py-1 rounded border transition-colors ${followLogs
                        ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/40"
                        : "bg-slate-800 text-slate-400 border-slate-700 hover:text-slate-200"
                        }`}
                    >
                      {followLogs ? "Auto-scroll: ON" : "Auto-scroll: OFF"}
                    </button>
                    <span className="text-[10px] text-slate-400 font-mono bg-slate-800 px-2 py-1 rounded border border-slate-700">
                      WebSocket
                    </span>
                  </div>
                </div>

                <div
                  ref={logContainerRef}
                  role="log"
                  aria-live="polite"
                  aria-relevant="additions"
                  tabIndex={0}
                  className="bg-black text-emerald-400 p-3.5 h-52 overflow-y-auto rounded-xl font-mono text-xs whitespace-pre-wrap shadow-inner border border-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                >
                  {logs.length === 0
                    ? "System initialized. Connect the Deriv gateway to begin receiving market data."
                    : logs.join("\n")}
                </div>
              </section>
            </div>

            {/* Right Column: Execution & Bot Controls */}
            <div className="lg:col-span-5 space-y-5 lg:sticky lg:top-5">
              {isRealAccount && !liveAcknowledged && (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs text-amber-200 flex items-center justify-between gap-3">
                  <span>
                    Real-account risk acknowledgement is required before bot execution.
                  </span>
                  <button
                    type="button"
                    onClick={() => setActiveTab("account")}
                    className="shrink-0 underline font-semibold text-amber-300 hover:text-amber-200"
                  >
                    Review Gate
                  </button>
                </div>
              )}

              <QuoteBoard
                ws={ws}
                accountType={account.accountType}
                symbol={account.symbol}
                botRunning={botRunning}
                onManualBusyChange={setManualBusy}
              />

              <BotPanel
                ws={ws}
                accountType={account.accountType}
                symbol={account.symbol}
                blocked={tradingBlocked}
                onRunningChange={setBotRunning}
              />
            </div>
          </div>
        )}
      </div>
    </main>
  );
}