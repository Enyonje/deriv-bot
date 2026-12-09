"use client";

import { useState } from "react";
import type { Profile } from "../agents/unified-analyst";
import { useCandles } from "../hooks/useCandles";
import type { useDerivWebSocket } from "../hooks/useDerivWebSocket";
import { useUnifiedAnalysis } from "../hooks/useUnifiedAnalysis";
import BotPanel from "./BotPanel";
import LiveMarketPanel from "./LiveMarketPanel";

type Ws = ReturnType<typeof useDerivWebSocket>;

/**
 * Drop-in replacement for the old trade panel + analysis panel + strategy panel.
 * Owns the single shared analysis so the chart, the decision card and the bot always agree.
 */
export default function TradingWorkspace({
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
    const [profile, setProfile] = useState<Profile>("strict");
    const minute = useCandles({
        status: ws.status,
        symbol,
        granularity: 60,
        liveTick: ws.tick,
        send: ws.send,
        addMessageListener: ws.addMessageListener,
    });
    const verdict = useUnifiedAnalysis({ symbol, ticks: ws.priceHistory, candles: minute.candles, profile });

    return (
        <div className="w-full max-w-4xl space-y-6">
            <LiveMarketPanel ws={ws} symbol={symbol} verdict={verdict} baseCandles={minute.candles} profile={profile} />
            <BotPanel
                ws={ws}
                accountType={accountType}
                symbol={symbol}
                blocked={blocked}
                onRunningChange={onRunningChange}
                verdict={verdict}
                profile={profile}
                onProfileChange={setProfile}
            />
        </div>
    );
}
