import WebSocket from 'ws';
import { readFile } from 'node:fs/promises';
import { Pool, type PoolClient } from 'pg';
import { decryptWorkerValue } from '../src/lib/workerCrypto';
import { ScanEngine } from '../src/strategy/scanEngine';
import { TradingEngine, type BotEngine, type BotSnapshot } from '../src/strategy/engine';
import type { BotSettings, ScanSettings } from '../src/strategy/settings';
import type { ShadowState } from '../src/strategy/shadow';

interface Account { appId: string; pat: string; accountId: string; symbol: string; accountType: 'demo' | 'real'; }
interface RuntimeConfig { settings: BotSettings; scan?: ScanSettings | null; symbols?: string[]; currency: string; }
// The persistent worker needs a direct Neon connection for its session-level
// advisory lock. Keep DATABASE_URL pooled for the web app; set WORKER_DATABASE_URL
// to Neon’s direct (non-pooler) connection string for this process.
const workerDatabaseUrl = process.env.WORKER_DATABASE_URL || process.env.DATABASE_URL;
const pool = new Pool({
  connectionString: workerDatabaseUrl,
  ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
  max: 2,
  idleTimeoutMillis: 20_000,
  connectionTimeoutMillis: 15_000,
  keepAlive: true,
});
const apiBase = (process.env.DERIV_API_BASE || 'https://api.derivws.com').replace(/\/+$/, '');
let engine: BotEngine | null = null;
let socket: WebSocket | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let stopping = false;
let snapshot: BotSnapshot | Record<string, unknown> = { phase: 'stopped', trades: [] };
let logs: string[] = [];
let runtimeConfig: RuntimeConfig | null = null;
let account: Account | null = null;
let reconnectAttempt = 0;
let lastShadow: ShadowState | null = null;
let lastCommand = '';
let workerLock: PoolClient | null = null;
const WORKER_LOCK_ID = 726381042;

async function initDb() {
  if (!workerDatabaseUrl) throw new Error('WORKER_DATABASE_URL (or DATABASE_URL fallback) is required. Add the Neon direct connection string to .env.local.');
  if (!process.env.WORKER_ENCRYPTION_KEY) throw new Error('WORKER_ENCRYPTION_KEY is required.');
  await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
  await pool.query('INSERT INTO bot_runtime(id) VALUES(1) ON CONFLICT(id) DO NOTHING');
}

async function acquireWorkerLock() {
  const client = await pool.connect();
  try {
    const result = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [WORKER_LOCK_ID]);
    if (!result.rows[0]?.locked) {
      throw new Error('Another Deriv Bot worker is already connected to this Neon database. Stop the other worker first.');
    }
    workerLock = client;
  } catch (error) {
    client.release();
    throw error;
  }
}

async function persist() {
  await pool.query('UPDATE bot_runtime SET status=$1,snapshot=$2::jsonb,shadow_state=$3::jsonb,logs=$4::jsonb,updated_at=NOW() WHERE id=1', [
    String((snapshot as any).phase || 'stopped'), JSON.stringify(snapshot), JSON.stringify(lastShadow || {}), JSON.stringify(logs.slice(-200)),
  ]);
}
function log(message: string) {
  logs = [...logs.slice(-199), `[${new Date().toISOString()}] ${message}`];
  void persist().catch((e) => console.error('[worker] persistence failed:', e instanceof Error ? e.message : 'unknown'));
}
function send(payload: Record<string, unknown>): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(payload)); return true;
}
async function connectDeriv(creds: Account): Promise<void> {
  const response = await fetch(`${apiBase}/trading/v1/options/accounts/${encodeURIComponent(creds.accountId)}/otp`, {
    method: 'POST', headers: { Authorization: `Bearer ${creds.pat}`, 'Deriv-App-ID': creds.appId }, signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error(`Deriv session request failed (${response.status}).`);
  const body = await response.json() as { data?: { url?: string } };
  if (!body.data?.url) throw new Error('Deriv did not return a WebSocket session URL.');
  const url = new URL(body.data.url);
  if (url.protocol !== 'wss:' || url.host !== new URL(apiBase).host || url.pathname.split('/').filter(Boolean).pop() !== creds.accountType) {
    throw new Error('Deriv returned an unexpected session URL or account type.');
  }
  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(url.toString()); socket = ws;
    const timeout = setTimeout(() => { ws.close(); reject(new Error('Deriv WebSocket connection timed out.')); }, 15000);
    ws.onopen = () => {
      clearTimeout(timeout); reconnectAttempt = 0;
      send({ balance: 1, subscribe: 1, req_id: 1 });
      if (!runtimeConfig?.scan) send({ ticks: creds.symbol, subscribe: 1, req_id: 2 });
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = setInterval(() => { if (socket === ws && ws.readyState === WebSocket.OPEN) send({ ping: 1 }); }, 25000);
      log(`Connected to Deriv ${creds.accountType} account in the background worker.`);
      resolve();
    };
    ws.onmessage = (event) => {
      let msg: Record<string, any>; try { msg = JSON.parse(String(event.data)); } catch { return; }
      engine?.handleMessage(msg);
      if (msg.msg_type === 'proposal_open_contract' && msg.proposal_open_contract?.is_sold) {
        const c = msg.proposal_open_contract;
        const trade = (snapshot as any)?.trades?.find((t: any) => String(t.contractId) === String(c.contract_id));
        if (trade) void pool.query(`INSERT INTO bot_trades(trade_key,contract_id,symbol,strategy_id,side,stake,profit,result,opened_at,settled_at,payload)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9/1000.0),NOW(),$10::jsonb)
          ON CONFLICT(trade_key) DO UPDATE SET profit=EXCLUDED.profit,result=EXCLUDED.result,settled_at=NOW(),payload=EXCLUDED.payload`,
          [`${creds.accountId}:${c.contract_id}`, String(c.contract_id), trade.symbol, trade.strategyId || null, trade.side, trade.stake, Number(c.profit || 0), trade.result, trade.openedAt, JSON.stringify(trade)])
          .catch((e) => log(`Trade persistence failed: ${e instanceof Error ? e.message : 'unknown'}`));
      }
    };
    ws.onerror = () => { clearTimeout(timeout); reject(new Error('Deriv WebSocket connection error.')); };
    ws.onclose = () => { if (socket === ws) socket = null; if (pingTimer) clearInterval(pingTimer); pingTimer = null; if (!stopping && engine?.isActive) scheduleReconnect(); };
  });
}
function scheduleReconnect() {
  if (reconnectTimer || stopping || !account) return;
  const delay = Math.min(30000, 1000 * 2 ** Math.min(reconnectAttempt++, 5));
  log(`Deriv connection dropped; reconnecting in ${Math.round(delay / 1000)} seconds.`);
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    try { await connectDeriv(account!); engine?.onConnectionRestored(); }
    catch (error) { log(`Reconnect failed: ${error instanceof Error ? error.message : 'unknown'}`); scheduleReconnect(); }
  }, delay);
}
async function stopRuntime() {
  stopping = true;
  if (reconnectTimer) clearTimeout(reconnectTimer); reconnectTimer = null;
  engine?.stop();
  // Keep the Deriv socket alive while an already-purchased contract settles.
  const deadline = Date.now() + 180_000;
  while (engine?.isActive && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 500));
  const unsettled = !!engine?.isActive;
  if (pingTimer) clearInterval(pingTimer); pingTimer = null;
  socket?.close(1000); socket = null; engine = null; runtimeConfig = null; account = null;
  snapshot = { ...(snapshot as object), phase: 'stopped' };
  await pool.query("UPDATE bot_runtime SET desired_running=false,status=$2,snapshot=$1::jsonb,updated_at=NOW() WHERE id=1", [JSON.stringify(snapshot), unsettled ? 'interrupted' : 'stopped']);
  stopping = false; log(unsettled ? 'Worker disconnected after the settlement timeout; inspect the open contract in Deriv.' : 'Remote bot stopped after settling open positions.');
}
async function startRuntime(creds: Account, config: RuntimeConfig, shadow: ShadowState | null) {
  if (engine?.isActive) return;
  if (creds.accountType === 'real') throw new Error('Real-money trading is locked. Complete extended demo validation and explicitly review the risk controls before enabling real execution.');
  if (!config.scan || !config.symbols?.length) {
    throw new Error('Background auto-trading requires the adaptive multi-market evidence-gated scanner. Legacy EMA/RSI auto mode is disabled.');
  }
  if (!config.scan.adaptive || !config.scan.requireEvidence) {
    throw new Error('Automatic scanner requires adaptive evidence-gated mode. Explore mode is disabled; use a demo account.');
  }
  account = creds; runtimeConfig = config; lastShadow = shadow;
  await connectDeriv(creds);
  const base = { settings: config.settings, currency: config.currency, send, log, onChange: (next: BotSnapshot) => { snapshot = next; void persist().catch((e) => console.error('[worker] snapshot persistence failed:', e instanceof Error ? e.message : 'unknown')); } };
  engine = new ScanEngine({ ...base, scan: config.scan, symbols: config.symbols!, shadowState: shadow, onShadowSave: (next) => { lastShadow = next; void persist().catch((e) => console.error('[worker] evidence persistence failed:', e instanceof Error ? e.message : 'unknown')); } });
  engine.start(); log('Background trading session started. It is independent of the browser connection.');
  await pool.query("UPDATE bot_runtime SET status='running',updated_at=NOW() WHERE id=1");
}

async function pollCommand() {
  await pool.query('UPDATE bot_runtime SET worker_heartbeat_at=NOW() WHERE id=1');
  const result = await pool.query('SELECT desired_running,account_ciphertext,config,shadow_state,updated_at FROM bot_runtime WHERE id=1');
  const row = result.rows[0]; if (!row) return;
  const commandKey = `${row.desired_running}:${row.updated_at?.toISOString?.() || row.updated_at}`;
  if (commandKey === lastCommand) return;
  lastCommand = commandKey;
  if (!row.desired_running) { if (engine) await stopRuntime(); return; }
  if (engine?.isActive) return;
  try {
    if (!row.account_ciphertext || !row.config) throw new Error('Worker start request is missing encrypted account configuration.');
    const creds = decryptWorkerValue<Account>(row.account_ciphertext);
    const config = row.config as RuntimeConfig;
    const shadow = row.shadow_state && Object.keys(row.shadow_state).length ? row.shadow_state as ShadowState : null;
    await startRuntime(creds, config, shadow);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown worker startup error.';
    logs = [...logs.slice(-199), `[${new Date().toISOString()}] Startup failed: ${message}`];
    await pool.query("UPDATE bot_runtime SET desired_running=false,status='error',logs=$1::jsonb,updated_at=NOW() WHERE id=1", [JSON.stringify(logs)]);
    console.error('[worker] startup failed:', message);
  }
}

await initDb();
await acquireWorkerLock();
await pool.query('UPDATE bot_runtime SET worker_heartbeat_at=NOW() WHERE id=1');
// Fail closed after a worker restart. Evidence and trade history persist, but in-memory risk counters do not.
await pool.query(`UPDATE bot_runtime SET desired_running=false,status='interrupted',snapshot=jsonb_set(jsonb_set(COALESCE(snapshot,'{}'::jsonb),'{phase}','"halted"'::jsonb,true),'{haltReason}','"Worker restarted; review Deriv open contracts before manually restarting."'::jsonb,true),updated_at=NOW() WHERE id=1 AND desired_running=true`);
console.log('[worker] background trading worker online; polling durable commands.');
setInterval(() => { void pollCommand().catch((e) => console.error('[worker] command poll failed:', e instanceof Error ? e.message : 'unknown')); }, 2000);
await pollCommand();
async function shutdown() {
  try {
    await stopRuntime();
  } finally {
    if (workerLock) {
      try { await workerLock.query('SELECT pg_advisory_unlock($1)', [WORKER_LOCK_ID]); } catch { /* connection is closing */ }
      workerLock.release();
      workerLock = null;
    }
    await pool.end();
    process.exit(0);
  }
}
process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
