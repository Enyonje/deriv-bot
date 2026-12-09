# Background worker

`worker/server.ts` runs the adaptive multi-market bot on a server so it keeps trading when the browser is closed.

```
Browser  ->  /api/worker/start|stop|status  ->  Postgres (bot_runtime)  <-  worker polls every ~2s  ->  Deriv
```

The web app never talks to the worker directly. It writes a command and an **encrypted** copy of your Deriv credentials to the database; the worker picks it up, trades, and writes snapshots, logs and trades back. The dashboard reads those.

## Setup

1. `npm install` (adds `pg`, `ws`, `tsx`).
2. Create a Postgres database (Neon works). Put the **same** values in the web app's environment and the worker's:
   - `DATABASE_URL` (optionally `WORKER_DATABASE_URL` pooled + `WORKER_LOCK_DATABASE_URL` direct)
   - `WORKER_ENCRYPTION_KEY`, a random string of 32+ characters, identical in both
   - `DERIV_API_BASE`
3. Start the worker: `npm run worker`. On first boot it creates the tables from `worker/schema.sql`.
4. In the terminal page, turn on auto-select + adaptive mode and press **Start in background**.

Deploy the worker as a long-running process (for example a Render background worker or any VPS) with start command `npm run worker`. It serves a health check on `$PORT` (default 10000).

## Behaviour to know

- One worker, one bot. A database advisory lock stops two workers running; the single `bot_runtime` row means one background bot at a time.
- The browser bot and the background bot cannot run together on the same account; the UI blocks the second one.
- Fail closed: if the worker restarts while a bot was running, it does **not** resume. It marks the run interrupted so you can check open contracts in Deriv first.
- Stop settles any open contract (up to 3 minutes), then disconnects, and the stored token is deleted.
- Real-money accounts need `DERIV_ALLOW_REAL=true` on both the web app and the worker, plus the risk acknowledgement in the UI.
- The worker builds its own paper-trading evidence in the database; it does not use the evidence saved in your browser.
- Only the multi-market adaptive scanner is supported by the worker. The analyst acts as a second opinion on its signals, same as in the browser.
- `npm run worker:check` type-checks the worker.
