# Persistent Deriv worker deployment

This adds a Render Background Worker and Render PostgreSQL. The Next.js app remains on its current host. The worker owns the Deriv WebSocket and trading engine, so the browser is only a control/monitoring client.

## 1. Create Render resources

1. Push these changes to the Git repository connected to Render.
2. In Render, create a Blueprint from the repository and apply `render.yaml`.
3. The Blueprint creates `deriv-bot-db` and `deriv-bot-worker`. Wait until both are available.
4. In the worker environment, set `WORKER_ENCRYPTION_KEY` to a 64-character hexadecimal key. Generate one with `openssl rand -hex 32`. Do not rotate it while encrypted account credentials remain in the database.
5. Keep `DERIV_ALLOW_REAL=false`. The worker intentionally defaults to demo-only trading.

## 2. Configure the Next.js deployment

Set these environment variables on the existing Vercel project:

- `DATABASE_URL`: the Render PostgreSQL **External Database URL** (not the Render internal URL).
- `WORKER_ENCRYPTION_KEY`: exactly the same 64-character hexadecimal value configured on the Render worker.
- `NEXT_PUBLIC_REMOTE_TRADING=true`
- `DERIV_ALLOW_REAL=false`
- Keep the existing `SESSION_SECRET` and Deriv onboarding variables unchanged.

Redeploy the Next.js app after setting the variables. The web app and worker must connect to the same Render database. The worker uses Render's internal database URL from the Blueprint; Vercel uses the external URL.

## 3. Runtime behavior

- Starting the bot queues a durable command in PostgreSQL. The worker polls the command and opens its own Deriv session.
- The Deriv PAT is encrypted with AES-256-GCM before it is stored. The browser never receives the PAT after onboarding.
- Bot snapshots, logs, strategy evidence, and settled trade records are persisted to PostgreSQL.
- The browser polls the worker state; closing the browser does not stop an active worker session.
- Stop requests are handled by the worker. It stops new entries and keeps the Deriv connection open while an existing contract settles (up to three minutes).
- On worker process restart, the bot fails closed rather than resuming with reset in-memory risk counters. Check Deriv's open-contract ledger before manually restarting.

## 4. Install and run locally

Run `npm install` (not `npm ci` until npm has regenerated `package-lock.json` for the added `pg` and `tsx` dependencies), then set `DATABASE_URL`, `WORKER_ENCRYPTION_KEY`, and `DERIV_ALLOW_REAL=false`.

Run the web app with `npm run dev` and the worker separately with `npm run worker:dev`.

## Safety limits

This is persistent execution infrastructure, not evidence of profitability. The strategy confidence score is not a win probability and no 70% win rate is guaranteed. Keep real-account execution disabled until demo results, settlement reconciliation, restart behavior, and risk limits have been independently validated. The current worker keeps risk counters in process memory; it deliberately does not auto-resume after a crash.
