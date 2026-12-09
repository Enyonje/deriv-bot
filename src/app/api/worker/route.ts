import { readAccount } from '@/lib/credentials';
import { encryptWorkerValue } from '@/lib/workerCrypto';
import {
  queueStart,
  queueStop,
  readWorkerStatus,
  workerConfigured,
} from '@/lib/workerDb';
import { isSameOrigin, jsonError, jsonOk } from '@/lib/http';

export async function GET() {
  try {
    const account = await readAccount();
    if (!account) return jsonError(401, 'Connect your Deriv account first.');
    if (!workerConfigured()) {
      return jsonError(503, 'Worker database is not configured.', true);
    }

    const status = await readWorkerStatus(account.accountId);
    return jsonOk(status);
  } catch (error) {
    console.error('[worker] status lookup failed:', error instanceof Error ? error.message : 'unknown');
    return jsonError(
      503,
      error instanceof Error ? error.message : 'Neon worker storage is unavailable.',
      true
    );
  }
}

export async function POST(req: Request) {
  if (!isSameOrigin(req)) return jsonError(403, 'Cross-origin request blocked.');
  try {
    const account = await readAccount();
    if (!account) return jsonError(401, 'Connect your Deriv account first.');
    if (account.accountType === 'real' && process.env.DERIV_ALLOW_REAL !== 'true') {
      return jsonError(403, 'Real-money trading is disabled on this deployment.');
    }
    if (!workerConfigured()) {
      return jsonError(503, 'Worker database is not configured.', true);
    }

    const body = await req.json().catch(() => null);
    if (
      !body ||
      typeof body !== 'object' ||
      typeof body.currency !== 'string' ||
      !body.settings
    ) {
      return jsonError(400, 'Trading settings and account currency are required.');
    }

    const config = {
      settings: body.settings,
      scan: body.scan || null,
      symbols: Array.isArray(body.symbols) ? body.symbols : [],
      currency: body.currency,
    };

    const result = await queueStart(
      {
        ...account,
        accountCiphertext: encryptWorkerValue(account),
      } as Parameters<typeof queueStart>[0],
      config as Parameters<typeof queueStart>[1]
    );

    if (!result.ok) {
      return jsonError(result.code, result.error, result.code >= 500);
    }

    return jsonOk({
      ok: true,
      status: 'queued',
      message: 'The Render background worker is receiving the trading session request.',
    });
  } catch (error) {
    console.error('[worker] start request failed:', error instanceof Error ? error.message : 'unknown');
    return jsonError(
      503,
      error instanceof Error ? error.message : 'Could not queue the worker.',
      true
    );
  }
}

export async function DELETE(req: Request) {
  if (!isSameOrigin(req)) return jsonError(403, 'Cross-origin request blocked.');
  try {
    const account = await readAccount();
    if (!account) return jsonError(401, 'Connect your Deriv account first.');
    if (!workerConfigured()) {
      return jsonError(503, 'Worker database is not configured.', true);
    }

    const result = await queueStop(account.accountId);
    if (!result.ok) {
      return jsonError(result.code, result.error, result.code >= 500);
    }

    return jsonOk({
      ok: true,
      status: 'stopping',
      message: 'Stop request sent to the background worker.',
    });
  } catch (error) {
    console.error('[worker] stop request failed:', error instanceof Error ? error.message : 'unknown');
    return jsonError(503, 'Could not reach persistent worker storage.', true);
  }
}