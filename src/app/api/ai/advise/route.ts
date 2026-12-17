import { handleAdvise, handleStatus } from "@/lib/aiRoute";

const deps = () => ({ fetch, env: process.env as Record<string, string | undefined>, now: () => Date.now() });

/** Whether the AI trader is configured (never returns the key). */
export function GET() {
    return handleStatus(deps());
}

/** Body: a market context (see core/ai-advisor). Returns { advice }. */
export function POST(req: Request) {
    return handleAdvise(req, deps());
}
