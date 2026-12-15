import { NextResponse } from "next/server";
import { decide, EdgeBook, payoutRatioFromQuote, PRESETS, RiskGuard, type PresetId } from "@/core";
import { isSameOrigin } from "@/lib/http";

const NO_STORE = { "Cache-Control": "no-store" };
const num = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;

/**
 * Preview of the evidence-first decision for a price window. It is stateless: it has no EdgeBook history,
 * so it can only ever answer in practice mode and never authorises or places a trade.
 * Body: { symbol, prices[80..1000], horizonTicks?, stake?, payout?, preset? }  (payout = total return on `stake`)
 */
export async function POST(req: Request) {
    if (!isSameOrigin(req)) return NextResponse.json({ error: "Cross-origin request blocked." }, { status: 403, headers: NO_STORE });
    const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!b || typeof b !== "object") return NextResponse.json({ error: "Invalid request body." }, { status: 400, headers: NO_STORE });

    if (typeof b.symbol !== "string" || !/^[A-Za-z0-9_]{1,32}$/.test(b.symbol)) return NextResponse.json({ error: "Invalid market symbol." }, { status: 400, headers: NO_STORE });
    if (!Array.isArray(b.prices) || b.prices.length < 1 || b.prices.length > 1000 || !b.prices.every((x) => num(x, Number.MIN_VALUE, Number.MAX_VALUE))) {
        return NextResponse.json({ error: "Prices must contain 1–1000 positive numbers." }, { status: 400, headers: NO_STORE });
    }
    const horizonTicks = b.horizonTicks ?? 5;
    const stake = b.stake ?? 1;
    const payout = b.payout ?? 1.95;
    if (!num(horizonTicks, 1, 10) || !Number.isInteger(horizonTicks)) return NextResponse.json({ error: "horizonTicks must be an integer from 1 to 10." }, { status: 400, headers: NO_STORE });
    if (!num(stake, 0.01, 100000) || !num(payout, 0.01, 1_000_000)) return NextResponse.json({ error: "Invalid stake or payout." }, { status: 400, headers: NO_STORE });
    const presetId = (typeof b.preset === "string" && b.preset in PRESETS ? b.preset : "balanced") as PresetId;

    let payoutRatio: number;
    try { payoutRatio = payoutRatioFromQuote(stake, payout); } catch { return NextResponse.json({ error: "Payout must exceed stake." }, { status: 400, headers: NO_STORE }); }

    const now = Date.now();
    const decision = decide({
        symbol: b.symbol, prices: b.prices as number[], horizonTicks, payoutRatio, now, mode: "paper", balance: 1000,
        edgeBook: new EdgeBook(), risk: new RiskGuard(PRESETS[presetId].limits, 1000, now),
    });
    return NextResponse.json({ ...decision, execution: "not_requested", note: "Preview only: stateless, practice mode, no orders are placed." }, { headers: NO_STORE });
}
