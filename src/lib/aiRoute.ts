import { AI_SYSTEM_PROMPT, buildUserMessage, parseAiAdvice, validateAiContext } from "../core";
import { isSameOrigin } from "./http";

/**
 * Server-side handler for the AI trader's advice. The Anthropic key never reaches the browser.
 * Logic lives here (not in route.ts) so it can be tested with an injected fetch and clock.
 */

export interface AiRouteDeps {
    fetch: typeof fetch;
    env: Record<string, string | undefined>;
    now: () => number;
}

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_BODY_BYTES = 20_000;
const RATE_LIMIT = 30; // requests per minute per client
const UPSTREAM_TIMEOUT_MS = 20_000;
const DEFAULT_MODEL = "claude-sonnet-5-5";

const hits = new Map<string, number[]>();
export const resetAiRateLimit = (): void => hits.clear();

function limited(key: string, now: number): boolean {
    const recent = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= RATE_LIMIT) { hits.set(key, recent); return true; }
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 5_000) for (const [k, v] of hits) if (!v.some((t) => now - t < 60_000)) hits.delete(k);
    return false;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...NO_STORE } });

export function handleStatus(deps: AiRouteDeps): Response {
    return json({ configured: Boolean(deps.env.ANTHROPIC_API_KEY), model: deps.env.AI_TRADER_MODEL || DEFAULT_MODEL });
}

export async function handleAdvise(req: Request, deps: AiRouteDeps): Promise<Response> {
    if (!isSameOrigin(req)) return json({ error: "Cross-origin request blocked." }, 403);

    const key = deps.env.ANTHROPIC_API_KEY;
    if (!key) return json({ error: "The AI trader is not configured on this server (missing ANTHROPIC_API_KEY).", configured: false }, 503);

    const client = (req.headers.get("x-forwarded-for") ?? "local").split(",")[0].trim() || "local";
    if (limited(client, deps.now())) return json({ error: "Too many AI requests. Slow down." }, 429);

    const text = await req.text().catch(() => null);
    if (text === null) return json({ error: "Could not read the request." }, 400);
    if (text.length > MAX_BODY_BYTES) return json({ error: "Request too large." }, 413);
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return json({ error: "Invalid JSON." }, 400); }
    const ctx = validateAiContext(raw);
    if (!ctx) return json({ error: "Invalid market context." }, 400);

    const model = deps.env.AI_TRADER_MODEL || DEFAULT_MODEL;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), UPSTREAM_TIMEOUT_MS);
    try {
        const res = await deps.fetch("https://api.anthropic.com/v1/messages", {
            method: "POST",
            headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
            body: JSON.stringify({ model, max_tokens: 500, system: AI_SYSTEM_PROMPT, messages: [{ role: "user", content: buildUserMessage(ctx) }] }),
            signal: ac.signal,
        });
        if (!res.ok) {
            console.error(`[ai] upstream status ${res.status}`);
            return json({ error: `The AI service returned an error (${res.status}).` }, 502);
        }
        const data = (await res.json()) as { content?: { type?: string; text?: string }[] };
        const out = (data.content ?? []).filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
        const advice = parseAiAdvice(out);
        if (!advice) return json({ error: "The AI returned an unusable answer." }, 502);
        return json({ advice, model });
    } catch (e) {
        const aborted = e instanceof Error && e.name === "AbortError";
        console.error(`[ai] request failed: ${aborted ? "timeout" : e instanceof Error ? e.message : "unknown"}`);
        return json({ error: aborted ? "The AI took too long to answer." : "Could not reach the AI service." }, aborted ? 504 : 502);
    } finally {
        clearTimeout(timer);
    }
}
