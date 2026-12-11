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
  worker_heartbeat_at TIMESTAMPTZ,
  account_id TEXT,
  account_type TEXT
);
ALTER TABLE bot_runtime ADD COLUMN IF NOT EXISTS worker_heartbeat_at TIMESTAMPTZ;
ALTER TABLE bot_runtime ADD COLUMN IF NOT EXISTS account_id TEXT;
ALTER TABLE bot_runtime ADD COLUMN IF NOT EXISTS account_type TEXT;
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
