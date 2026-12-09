import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { decryptWorkerValue, encryptWorkerValue } from "../src/lib/workerCrypto";

describe("workerCrypto", () => {
  const original = process.env.WORKER_ENCRYPTION_KEY;
  beforeEach(() => { process.env.WORKER_ENCRYPTION_KEY = "k".repeat(40); });
  afterEach(() => { if (original === undefined) delete process.env.WORKER_ENCRYPTION_KEY; else process.env.WORKER_ENCRYPTION_KEY = original; });

  it("round-trips credentials", () => {
    const value = { appId: "1", pat: "secret-token", accountId: "DOT1", symbol: "R_100", accountType: "demo" };
    const token = encryptWorkerValue(value);
    assert.ok(!token.includes("secret-token"));
    assert.deepEqual(decryptWorkerValue(token), value);
  });
  it("rejects tampering and the wrong key", () => {
    const token = encryptWorkerValue({ a: 1 });
    assert.throws(() => decryptWorkerValue(token.slice(0, -2) + "AA"));
    process.env.WORKER_ENCRYPTION_KEY = "z".repeat(40);
    assert.throws(() => decryptWorkerValue(token), /WORKER_ENCRYPTION_KEY/);
  });
  it("refuses a short key", () => {
    process.env.WORKER_ENCRYPTION_KEY = "short";
    assert.throws(() => encryptWorkerValue({}), /32 characters/);
  });
});
