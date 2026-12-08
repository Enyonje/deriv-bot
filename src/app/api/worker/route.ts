import { readAccount } from '@/lib/credentials';
import { encryptWorkerValue } from '@/lib/workerCrypto';
import { ensureWorkerSchema, workerDb } from '@/lib/workerDb';
import { isSameOrigin, jsonError, jsonOk } from '@/lib/http';


export async function GET() {
  try {
    if (!(await readAccount())) return jsonError(401, 'Connect your Deriv account first.');
    const db = workerDb();
    await ensureWorkerSchema(db);
    const result = await db.query('SELECT status,snapshot,logs,updated_at,worker_heartbeat_at FROM bot_runtime WHERE id=1');
    const row = result.rows[0];
    const heartbeat = row?.worker_heartbeat_at ? new Date(row.worker_heartbeat_at).getTime() : 0;
    const workerOnline = heartbeat > 0 && Date.now() - heartbeat < 15000;
    return jsonOk({ ...(row || { status: 'stopped', snapshot: { phase: 'stopped' }, logs: [] }), workerOnline });
  } catch (error) {
    console.error('[worker] status lookup failed:', error instanceof Error ? error.message : 'unknown');
    return jsonError(503, error instanceof Error ? error.message : 'Neon worker storage is unavailable.', true);
  }
}

export async function POST(req: Request) {
  if (!isSameOrigin(req)) return jsonError(403, 'Cross-origin request blocked.');
  try {
    const account = await readAccount();
    if (!account) return jsonError(401, 'Connect your Deriv account first.');
    if (account.accountType === 'real' && process.env.DERIV_ALLOW_REAL !== 'true') return jsonError(403, 'Real-money trading is disabled on this deployment.');
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object' || typeof body.currency !== 'string' || !body.settings) return jsonError(400, 'Trading settings and account currency are required.');
    const db = workerDb();
    await ensureWorkerSchema(db);
    const worker = await db.query('SELECT worker_heartbeat_at FROM bot_runtime WHERE id=1');
    const heartbeat = worker.rows[0]?.worker_heartbeat_at ? new Date(worker.rows[0].worker_heartbeat_at).getTime() : 0;
    if (!heartbeat || Date.now() - heartbeat >= 15000) {
      return jsonError(503, 'The Render background worker is not reporting a heartbeat. Check that the Render worker is running and connected to the same Neon database as Vercel.', true);
    }
    const existing = await db.query('SELECT desired_running,status FROM bot_runtime WHERE id=1');
    if (existing.rows[0]?.desired_running || existing.rows[0]?.status === 'running') return jsonError(409, 'A background worker trading session is already active. Stop it before starting another.');
    const config = { settings: body.settings, scan: body.scan || null, symbols: Array.isArray(body.symbols) ? body.symbols : [], currency: body.currency };
    await db.query(`INSERT INTO bot_runtime(id,desired_running,status,account_ciphertext,config,updated_at)
      VALUES(1,true,'queued',$1,$2::jsonb,NOW())
      ON CONFLICT(id) DO UPDATE SET desired_running=true,status='queued',account_ciphertext=EXCLUDED.account_ciphertext,config=EXCLUDED.config,updated_at=NOW()`,
      [encryptWorkerValue(account), JSON.stringify(config)]);
    return jsonOk({ ok: true, status: 'queued', message: 'The Render background worker is receiving the trading session request.' });
  } catch (error) {
    console.error('[worker] start request failed:', error instanceof Error ? error.message : 'unknown');
    return jsonError(503, error instanceof Error ? error.message : 'Could not queue the worker.', true);
  }
}

export async function DELETE(req: Request) {
  if (!isSameOrigin(req)) return jsonError(403, 'Cross-origin request blocked.');
  try {
    if (!(await readAccount())) return jsonError(401, 'Connect your Deriv account first.');
    const db = workerDb();
    await ensureWorkerSchema(db);
    await db.query("UPDATE bot_runtime SET desired_running=false,status='stopping',updated_at=NOW() WHERE id=1");
    return jsonOk({ ok: true, status: 'stopping', message: 'Stop request sent to the background worker.' });
  } catch (error) {
    console.error('[worker] stop request failed:', error instanceof Error ? error.message : 'unknown');
    return jsonError(503, 'Could not reach persistent worker storage.', true);
  }
}
