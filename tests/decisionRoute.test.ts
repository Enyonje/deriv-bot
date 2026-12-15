import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { POST } from "../src/app/api/agents/decision/route";

const call = (body: unknown) => POST(new Request("http://localhost/api/agents/decision", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost" }, body: JSON.stringify(body) }));
const walk = (n: number) => { let s = 7; const r = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); let p = 1000; return Array.from({ length: n }, () => (p *= 1 + 0.0004 * (r() - 0.5))); };

describe("/api/agents/decision (preview)", () => {
    it("returns an explainable decision and never requests execution", async () => {
        const res = await call({ symbol: "R_100", prices: walk(300) });
        assert.equal(res.status, 200);
        const j = await res.json();
        assert.equal(j.execution, "not_requested");
        assert.ok(Array.isArray(j.checks) && j.checks.length > 0);
        assert.ok(["TRADE", "WAIT"].includes(j.action));
    });
    it("rejects bad input", async () => {
        assert.equal((await call({ symbol: "bad symbol!", prices: walk(100) })).status, 400);
        assert.equal((await call({ symbol: "R_100", prices: [] })).status, 400);
        assert.equal((await call({ symbol: "R_100", prices: walk(100), stake: 1, payout: 1 })).status, 400);
    });
});
