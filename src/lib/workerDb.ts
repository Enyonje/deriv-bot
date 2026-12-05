import { Pool } from 'pg';

declare global {
  // Reuse the pool across Next.js development reloads / serverless module reuse.
  var __derivWorkerPool: Pool | undefined;
  var __derivWorkerSchemaReady: Promise<void> | undefined;
}

export function workerDb(): Pool {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not configured. Add your Neon connection string to the Vercel environment.');
  if (!global.__derivWorkerPool) {
    global.__derivWorkerPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
      max: 3,
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 30000,
    });
  }
  return global.__derivWorkerPool;
}

/** Ensure the Neon schema exists even when the local worker has not started yet. */
export async function ensureWorkerSchema(db = workerDb()): Promise<void> {
  if (!global.__derivWorkerSchemaReady) {
    global.__derivWorkerSchemaReady = db.query(`
      CREATE TABLE IF NOT EXISTS bot_runtime (
        id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        desired_running BOOLEAN NOT NULL DEFAULT FALSE,
        status TEXT NOT NULL DEFAULT 'stopped',
        account_ciphertext TEXT,
        config JSONB,
        snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
        shadow_state JSONB NOT NULL DEFAULT '{}'::jsonb,
        logs JSONB NOT NULL DEFAULT '[]'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        worker_heartbeat_at TIMESTAMPTZ
      );
      ALTER TABLE bot_runtime ADD COLUMN IF NOT EXISTS worker_heartbeat_at TIMESTAMPTZ;
      CREATE TABLE IF NOT EXISTS bot_trades (
        id BIGSERIAL PRIMARY KEY,
        trade_key TEXT NOT NULL UNIQUE,
        contract_id TEXT,
        symbol TEXT NOT NULL,
        strategy_id TEXT,
        side TEXT NOT NULL,
        stake NUMERIC(18,8) NOT NULL,
        profit NUMERIC(18,8),
        result TEXT NOT NULL,
        opened_at TIMESTAMPTZ,
        settled_at TIMESTAMPTZ,
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS bot_trades_settled_at_idx ON bot_trades(settled_at DESC);
      INSERT INTO bot_runtime(id) VALUES(1) ON CONFLICT(id) DO NOTHING;
    `).then(() => undefined).catch((error) => {
      global.__derivWorkerSchemaReady = undefined;
      throw error;
    });
  }
  await global.__derivWorkerSchemaReady;
}
