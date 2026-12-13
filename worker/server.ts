import WebSocket from 'ws';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { Client, Pool, type PoolClient } from 'pg';
import { decryptWorkerValue } from '../src/lib/workerCrypto';
import { ScanEngine } from '../src/strategy/scanEngine';
import type { BotEngine, BotSnapshot } from '../src/strategy/engine';
import type { BotSettings, ScanSettings } from '../src/strategy/settings';
import type { ShadowState } from '../src/strategy/shadow';

interface Account {
  appId: string;
  pat: string;
  accountId: string;
  symbol: string;
  accountType: 'demo' | 'real';
}

interface RuntimeConfig {
  settings: BotSettings;
  scan?: ScanSettings | null;
  symbols?: string[];
  currency: string;
}

const workerDatabaseUrl = process.env.WORKER_DATABASE_URL || process.env.DATABASE_URL;
const workerLockDatabaseUrl = process.env.WORKER_LOCK_DATABASE_URL;
const sslConfig = process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false };

const configuredHealthPort = Number.parseInt(process.env.PORT || '', 10);
const healthPort =
  Number.isInteger(configuredHealthPort) && configuredHealthPort > 0 ? configuredHealthPort : 10000;

const parsedLockId = Number.parseInt(process.env.WORKER_LOCK_ID || '', 10);
const WORKER_LOCK_ID =
  Number.isSafeInteger(parsedLockId) && parsedLockId > 0 ? parsedLockId : 726381042;

const pool = new Pool({
  connectionString: workerDatabaseUrl,
  ssl: sslConfig,
  max: 3,
  idleTimeoutMillis: 20_000,
  connectionTimeoutMillis: 15_000,
  keepAlive: true,
});

pool.on('error', (err) => {
  console.error('[worker] pg pool error:', err instanceof Error ? err.message : err);
});

const apiBase = (process.env.DERIV_API_BASE || 'https://api.derivws.com').replace(/\/+$/, '');
let engine: BotEngine | null = null;
let socket: WebSocket | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let lockRetryTimer: ReturnType<typeof setTimeout> | null = null;
let stopping = false;
let shuttingDown = false;
let polling = false;
let persistScheduled = false;
let persistInFlight = false;
let persistBackoffMs = 0;
let pollBackoffMs = 2000;
let snapshot: BotSnapshot | Record<string, unknown> = { phase: 'stopped', trades: [] };
let logs: string[] = [];
let runtimeConfig: RuntimeConfig | null = null;
let account: Account | null = null;
let reconnectAttempt = 0;
let lastShadow: ShadowState | null = null;
let lastCommand = '';
let lockClient: Client | null = null;
let hasWorkerLock = false;
let workerReady = false;

const healthServer = createServer((req, res) => {
  const ready = workerReady && hasWorkerLock;
  const path = new URL(req.url || '/', 'http://localhost').pathname;
  const isReadinessProbe = path === '/readyz';
  const ok = isReadinessProbe ? ready : true;
  res.writeHead(isReadinessProbe && !ready ? 503 : 200, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(
    JSON.stringify({
      ok,
      ready,
      status: String((snapshot as { phase?: unknown }).phase || 'stopped'),
      locked: hasWorkerLock,
    })
  );
});

healthServer.on('error', (error) => {
  console.error('[worker] health server failed to bind:', formatErrorDetail(error));
  process.exitCode = 1;
});

healthServer.listen(healthPort, '0.0.0.0', () => {
  console.log(`[worker] health server listening on port ${healthPort}`);
});

async function closeHealthServer(): Promise<void> {
  await new Promise<void>((resolve) => {
    try {
      healthServer.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

const TRANSIENT_DB_CODES = new Set([
  '57P01',
  '57P02',
  '57P03',
  '08000',
  '08003',
  '08006',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

function formatErrorDetail(error: unknown): string {
  if (error instanceof Error) {
    const agg = (error as AggregateError).errors;
    if (Array.isArray(agg) && agg.length > 0) {
      const inner = agg.map((e) => formatErrorDetail(e)).join(' | ');
      return `${error.message || error.name}: [${inner}]`;
    }
    return error.message || error.stack || error.name;
  }
  if (typeof error === 'object' && error !== null) {
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error ?? 'Unknown error');
}

function isTransientDbError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: string; message?: string; errors?: unknown[] };
  if (err.code && TRANSIENT_DB_CODES.has(err.code)) return true;
  if (Array.isArray(err.errors) && err.errors.some((e) => isTransientDbError(e))) return true;
  const msg = (err.message || '').toLowerCase();
  return (
    msg.includes('timeout exceeded when trying to connect') ||
    msg.includes('connection terminated unexpectedly') ||
    msg.includes('connection reset') ||
    msg.includes('terminating connection due to administrator command') ||
    msg.includes('client has encountered a connection error') ||
    msg.includes('connection timeout') ||
    msg.includes('etimedout') ||
    msg.includes('enetunreach')
  );
}

async function queryWithRetry<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= retries || !isTransientDbError(error)) {
        throw error;
      }
      attempt += 1;
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
}

async function withClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  const onClientError = (err: Error) => {
    console.error('[worker] pg client error:', formatErrorDetail(err));
  };
  client.on('error', onClientError);
  let shouldDestroy = false;
  try {
    return await fn(client);
  } catch (error) {
    if (isTransientDbError(error)) {
      shouldDestroy = true;
    }
    throw error;
  } finally {
    client.removeListener('error', onClientError);
    try {
      client.release(shouldDestroy);
    } catch {
      /* already released */
    }
  }
}

async function initDb() {
  if (!workerDatabaseUrl) {
    throw new Error(
      'WORKER_DATABASE_URL (or DATABASE_URL fallback) is required. Configure a reachable Neon connection string in the worker environment.'
    );
  }
  if (!process.env.WORKER_ENCRYPTION_KEY || process.env.WORKER_ENCRYPTION_KEY.length < 32) {
    throw new Error('WORKER_ENCRYPTION_KEY is required and must contain at least 32 characters.');
  }
  if (!workerLockDatabaseUrl) {
    throw new Error(
      'WORKER_LOCK_DATABASE_URL is required and must use the Neon direct/session connection endpoint (not a transaction-pooled URL).'
    );
  }
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  await queryWithRetry(() => withClient((c) => c.query(sql)));
  await queryWithRetry(() =>
    withClient((c) => c.query('INSERT INTO bot_runtime(id) VALUES(1) ON CONFLICT(id) DO NOTHING'))
  );
  console.log('[worker] database initialized');
}

function clearLockRetryTimer() {
  if (lockRetryTimer) {
    clearTimeout(lockRetryTimer);
    lockRetryTimer = null;
  }
}

async function closeLockClient(): Promise<void> {
  clearLockRetryTimer();
  hasWorkerLock = false;
  const current = lockClient;
  lockClient = null;
  if (!current) return;
  try {
    await current.query('SELECT pg_advisory_unlock($1)', [WORKER_LOCK_ID]);
  } catch {
    // Closing the PostgreSQL session also releases its advisory lock.
  }
  try {
    await current.end();
  } catch {
    // Ignore shutdown/network errors while closing the lock connection.
  }
}

function scheduleLockRetry() {
  if (shuttingDown || lockRetryTimer || hasWorkerLock) return;
  lockRetryTimer = setTimeout(async () => {
    lockRetryTimer = null;
    if (shuttingDown || hasWorkerLock) return;
    try {
      await acquireWorkerLock();
    } catch (err) {
      console.error('[worker] lock re-acquire failed:', formatErrorDetail(err));
      scheduleLockRetry();
    }
  }, 5000);
}

async function acquireWorkerLock(): Promise<void> {
  if (shuttingDown) return;
  clearLockRetryTimer();
  hasWorkerLock = false;

  const previous = lockClient;
  lockClient = null;
  if (previous) {
    try {
      await previous.end();
    } catch {
      /* ignore */
    }
  }

  if (!workerLockDatabaseUrl) {
    throw new Error(
      'WORKER_LOCK_DATABASE_URL is required and must use the Neon direct/session connection endpoint.'
    );
  }

  const client = new Client({
    connectionString: workerLockDatabaseUrl,
    ssl: sslConfig,
    connectionTimeoutMillis: 15_000,
    keepAlive: true,
  });

  client.on('error', (err) => {
    console.error('[worker] advisory lock client error:', formatErrorDetail(err));
    if (lockClient === client) {
      lockClient = null;
      hasWorkerLock = false;
      void client.end().catch(() => undefined);
      scheduleLockRetry();
    }
  });

  await client.connect();
  try {
    const result = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [WORKER_LOCK_ID]
    );
    if (!result.rows[0]?.locked) {
      throw new Error(
        'Another Deriv Bot worker already holds the database advisory lock. Stop the other worker first.'
      );
    }
    lockClient = client;
    hasWorkerLock = true;
    console.log('[worker] database advisory lock acquired');
  } catch (error) {
    await client.end().catch(() => undefined);
    scheduleLockRetry();
    throw error;
  }
}

async function flushPersist() {
  if (persistInFlight || shuttingDown) return;
  persistInFlight = true;
  persistScheduled = false;
  try {
    if (persistBackoffMs > 0) {
      await new Promise((r) => setTimeout(r, persistBackoffMs));
    }
    const phase = String((snapshot as { phase?: unknown }).phase || 'stopped');
    const clearDesired = phase === 'halted' || phase === 'stopped';
    await queryWithRetry(
      () =>
        withClient((c) =>
          c.query(
            clearDesired
              ? 'UPDATE bot_runtime SET status=$1,desired_running=false,snapshot=$2::jsonb,shadow_state=$3::jsonb,logs=$4::jsonb,updated_at=NOW() WHERE id=1'
              : 'UPDATE bot_runtime SET status=$1,snapshot=$2::jsonb,shadow_state=$3::jsonb,logs=$4::jsonb,updated_at=NOW() WHERE id=1',
            [
              phase,
              JSON.stringify(snapshot),
              JSON.stringify(lastShadow || {}),
              JSON.stringify(logs.slice(-200)),
            ]
          )
        ),
      2
    );
    persistBackoffMs = 0;
  } catch (e) {
    persistBackoffMs = Math.min(15_000, persistBackoffMs ? persistBackoffMs * 2 : 2000);
    console.error('[worker] persistence failed:', formatErrorDetail(e));
  } finally {
    persistInFlight = false;
    if (persistScheduled && !shuttingDown) {
      void flushPersist();
    }
  }
}

function schedulePersist() {
  if (shuttingDown) return;
  persistScheduled = true;
  if (!persistInFlight) {
    void flushPersist();
  }
}

function log(message: string) {
  logs = [...logs.slice(-199), `[${new Date().toISOString()}] ${message}`];
  schedulePersist();
}

function send(payload: Record<string, unknown>): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function clearTimers() {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

async function fetchOtpSession(creds: Account): Promise<string> {
  const endpoint = `${apiBase}/trading/v1/options/accounts/${encodeURIComponent(creds.accountId)}/otp`;
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${creds.pat}`, 'Deriv-App-ID': creds.appId },
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) {
        throw new Error(`Deriv session request failed (${response.status}).`);
      }
      const body = (await response.json()) as { data?: { url?: string } };
      if (!body.data?.url) {
        throw new Error('Deriv did not return a WebSocket session URL.');
      }
      return body.data.url;
    } catch (err) {
      lastError = err;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(formatErrorDetail(lastError));
}

async function connectDeriv(creds: Account): Promise<void> {
  const sessionUrl = await fetchOtpSession(creds);
  const url = new URL(sessionUrl);
  if (
    url.protocol !== 'wss:' ||
    url.host !== new URL(apiBase).host ||
    url.pathname.split('/').filter(Boolean).pop() !== creds.accountType
  ) {
    throw new Error('Deriv returned an unexpected session URL or account type.');
  }

  await new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    const ws = new WebSocket(url.toString());
    socket = ws;

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        rejectPromise(new Error('Deriv WebSocket connection timed out.'));
      }
    }, 15000);

    ws.onopen = () => {
      clearTimeout(timeout);
      if (settled) return;
      settled = true;
      reconnectAttempt = 0;
      send({ balance: 1, subscribe: 1, req_id: 1 });
      if (!runtimeConfig?.scan) send({ ticks: creds.symbol, subscribe: 1, req_id: 2 });
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (socket === ws && ws.readyState === WebSocket.OPEN) send({ ping: 1 });
      }, 25000);
      log(`Connected to Deriv ${creds.accountType} account in the background worker.`);
      resolvePromise();
    };

    ws.onmessage = (event) => {
      let msg: Record<string, any>;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      try {
        engine?.handleMessage(msg);
      } catch (err) {
        console.error('[worker] engine handleMessage error:', formatErrorDetail(err));
      }
      if (msg.msg_type === 'proposal_open_contract' && msg.proposal_open_contract?.is_sold) {
        const c = msg.proposal_open_contract;
        const trade = (snapshot as { trades?: Array<Record<string, any>> })?.trades?.find(
          (t) => String(t.contractId) === String(c.contract_id)
        );
        if (trade) {
          void queryWithRetry(() =>
            withClient((client) =>
              client.query(
                `INSERT INTO bot_trades(trade_key,contract_id,symbol,strategy_id,side,stake,profit,result,opened_at,settled_at,payload)
                 VALUES($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9/1000.0),NOW(),$10::jsonb)
                 ON CONFLICT(trade_key) DO UPDATE SET profit=EXCLUDED.profit,result=EXCLUDED.result,settled_at=NOW(),payload=EXCLUDED.payload`,
                [
                  `${creds.accountId}:${c.contract_id}`,
                  String(c.contract_id),
                  trade.symbol,
                  trade.strategyId || null,
                  trade.side,
                  trade.stake,
                  Number(c.profit || 0),
                  trade.result || 'settled',
                  trade.openedAt,
                  JSON.stringify(trade),
                ]
              )
            )
          ).catch((e) => log(`Trade persistence failed: ${formatErrorDetail(e)}`));
        }
      }
    };

    ws.onerror = () => {
      clearTimeout(timeout);
      if (!settled) {
        settled = true;
        rejectPromise(new Error('Deriv WebSocket connection error.'));
      }
    };

    ws.onclose = () => {
      clearTimeout(timeout);
      if (socket === ws) socket = null;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (!settled) {
        settled = true;
        rejectPromise(new Error('Deriv WebSocket closed before connection was established.'));
      }
      if (!stopping && !shuttingDown && engine?.isActive && account) {
        scheduleReconnect();
      }
    };
  });
}

function scheduleReconnect() {
  if (reconnectTimer || stopping || shuttingDown || !account) return;
  const delay = Math.min(30000, 1000 * 2 ** Math.min(reconnectAttempt++, 5));
  log(`Deriv connection dropped; reconnecting in ${Math.round(delay / 1000)} seconds.`);
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (stopping || shuttingDown || !account) return;
    try {
      await connectDeriv(account);
      engine?.onConnectionRestored();
    } catch (error) {
      log(`Reconnect failed: ${formatErrorDetail(error)}`);
      scheduleReconnect();
    }
  }, delay);
}

async function stopRuntime() {
  stopping = true;
  clearTimers();
  engine?.stop();
  const deadline = Date.now() + 180_000;
  while (engine?.isActive && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const unsettled = !!engine?.isActive;
  clearTimers();
  try {
    socket?.close(1000);
  } catch {
    /* ignore */
  }
  socket = null;
  engine = null;
  runtimeConfig = null;
  account = null;
  snapshot = { ...(snapshot as object), phase: 'stopped' };
  await queryWithRetry(() =>
    withClient((c) =>
      c.query(
        "UPDATE bot_runtime SET desired_running=false,status=$2,snapshot=$1::jsonb,updated_at=NOW() WHERE id=1",
        [JSON.stringify(snapshot), unsettled ? 'interrupted' : 'stopped']
      )
    )
  );
  stopping = false;
  log(
    unsettled
      ? 'Worker disconnected after the settlement timeout; inspect the open contract in Deriv.'
      : 'Remote bot stopped after settling open positions.'
  );
}

async function startRuntime(creds: Account, config: RuntimeConfig, shadow: ShadowState | null) {
  if (engine?.isActive) return;
  if (creds.accountType === 'real' && process.env.DERIV_ALLOW_REAL !== 'true') {
    throw new Error(
      'Real-money trading on the worker is disabled. Set DERIV_ALLOW_REAL=true in the worker environment after validating on demo.'
    );
  }
  if (!config.scan || !config.symbols?.length) {
    throw new Error(
      'Background auto-trading requires the adaptive multi-market scanner. Enable multi-market auto-select with markets to run.'
    );
  }
  if (!config.scan.adaptive) {
    throw new Error('Background auto-trading requires adaptive mode to be enabled.');
  }
  const effectiveScan: ScanSettings = {
    ...config.scan,
    requireEvidence: Boolean(config.scan.requireEvidence),
  };

  account = creds;
  runtimeConfig = { ...config, scan: effectiveScan };
  lastShadow = shadow;
  await connectDeriv(creds);
  const base = {
    settings: config.settings,
    currency: config.currency,
    send,
    log,
    onChange: (next: BotSnapshot) => {
      try {
        snapshot = next;
        schedulePersist();
      } catch (err) {
        console.error('[worker] snapshot update error:', formatErrorDetail(err));
      }
    },
  };
  engine = new ScanEngine({
    ...base,
    scan: effectiveScan,
    symbols: config.symbols!,
    shadowState: shadow,
    onShadowSave: (next) => {
      lastShadow = next;
      schedulePersist();
    },
  });
  engine.start();
  log('Background trading session started. It is independent of the browser connection.');
  await queryWithRetry(() =>
    withClient((c) => c.query("UPDATE bot_runtime SET status='running',updated_at=NOW() WHERE id=1"))
  );
}

async function pollCommand() {
  if (polling || shuttingDown) return;
  polling = true;
  try {
    await queryWithRetry(
      () =>
        withClient(async (c) => {
          await c.query('UPDATE bot_runtime SET worker_heartbeat_at=NOW() WHERE id=1');
          const result = await c.query(
            'SELECT desired_running,account_ciphertext,config,shadow_state,updated_at FROM bot_runtime WHERE id=1'
          );
          const row = result.rows[0];
          if (!row) return;
          const commandKey = `${row.desired_running}:${row.updated_at?.toISOString?.() || row.updated_at}`;

          if (commandKey === lastCommand && engine && !engine.isActive && row.desired_running) {
            await c.query("UPDATE bot_runtime SET desired_running=false,updated_at=NOW() WHERE id=1");
            return;
          }
          if (commandKey === lastCommand) return;

          if (!row.desired_running) {
            lastCommand = commandKey;
            if (engine) await stopRuntime();
            return;
          }
          if (engine?.isActive) {
            lastCommand = commandKey;
            return;
          }

          try {
            if (!row.account_ciphertext || !row.config) {
              throw new Error('Worker start request is missing encrypted account configuration.');
            }
            const creds = decryptWorkerValue<Account>(row.account_ciphertext);
            const config = row.config as RuntimeConfig;
            const shadow =
              row.shadow_state && Object.keys(row.shadow_state).length
                ? (row.shadow_state as ShadowState)
                : null;
            await startRuntime(creds, config, shadow);
            lastCommand = commandKey;
          } catch (error) {
            const message = formatErrorDetail(error);
            logs = [...logs.slice(-199), `[${new Date().toISOString()}] Startup failed: ${message}`];
            console.error('[worker] startup failed:', message);
            if (!isTransientDbError(error)) {
              lastCommand = commandKey;
              await c.query(
                "UPDATE bot_runtime SET desired_running=false,status='error',logs=$1::jsonb,updated_at=NOW() WHERE id=1",
                [JSON.stringify(logs)]
              );
            }
          }
        }),
      2
    );
    pollBackoffMs = 2000;
  } catch (e) {
    pollBackoffMs = Math.min(15_000, pollBackoffMs < 4000 ? 4000 : pollBackoffMs * 2);
    console.error('[worker] command poll failed:', formatErrorDetail(e));
  } finally {
    polling = false;
  }
}

function scheduleNextPoll() {
  if (shuttingDown) return;
  pollTimer = setTimeout(async () => {
    try {
      await pollCommand();
    } finally {
      scheduleNextPoll();
    }
  }, pollBackoffMs);
}

process.on('unhandledRejection', (reason) => {
  console.error('[worker] unhandled rejection:', formatErrorDetail(reason));
});

process.on('uncaughtException', (err) => {
  console.error('[worker] uncaught exception:', formatErrorDetail(err));
});

async function main() {
  await initDb();
  await acquireWorkerLock();
  await queryWithRetry(() =>
    withClient((c) => c.query('UPDATE bot_runtime SET worker_heartbeat_at=NOW() WHERE id=1'))
  );
  await queryWithRetry(() =>
    withClient((c) =>
      c.query(
        `UPDATE bot_runtime
         SET desired_running=false,
             status='interrupted',
             snapshot=jsonb_set(jsonb_set(COALESCE(snapshot,'{}'::jsonb),'{phase}','"halted"'::jsonb,true),'{haltReason}','"Worker restarted; review Deriv open contracts before manually restarting."'::jsonb,true),
             updated_at=NOW()
         WHERE id=1 AND desired_running=true`
      )
    )
  );
  workerReady = true;
  console.log('[worker] background trading worker online; polling durable commands.');
  await pollCommand();
  scheduleNextPoll();

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    workerReady = false;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    clearLockRetryTimer();
    try {
      await stopRuntime();
    } catch {
      /* ignore during shutdown */
    } finally {
      await closeLockClient();
      await pool.end().catch(() => undefined);
      await closeHealthServer();
      process.exit(0);
    }
  }

  process.on('SIGTERM', () => {
    void shutdown();
  });
  process.on('SIGINT', () => {
    void shutdown();
  });
}

void main().catch(async (error) => {
  console.error('[worker] fatal startup error:', formatErrorDetail(error));
  if (pollTimer) clearTimeout(pollTimer);
  clearLockRetryTimer();
  await closeLockClient();
  await pool.end().catch(() => undefined);
  await closeHealthServer();
  process.exitCode = 1;
});