# Connect Vercel to the Render background worker

This project uses PostgreSQL as the control plane. Vercel does not proxy trading API requests to the Render URL. The browser calls the Next.js `/api/worker` route; that route and the Render worker communicate through the same `bot_runtime` row in the same Neon database.

## Render environment

Set these on the Render Background Worker:

- `WORKER_DATABASE_URL`: the Neon **pooled** connection string.
- `WORKER_LOCK_DATABASE_URL`: the Neon **direct** connection string for the session advisory lock.
- `WORKER_ENCRYPTION_KEY`: exactly the same key used by Vercel.
- `DERIV_ALLOW_REAL=false`.

Do not use a separate Render PostgreSQL database for this worker. Both Vercel and Render must point to the same Neon database.

## Vercel environment

Set `DATABASE_URL` to that same Neon pooled connection string, `WORKER_ENCRYPTION_KEY` to the same encryption key, and `NEXT_PUBLIC_REMOTE_TRADING=true`. Redeploy Vercel after changing environment variables.

## Render service type

Deploy this process as a **Background Worker** with start command `npm run worker:start`. A Background Worker does not need a public URL; the `/api/worker` route checks the database heartbeat. The Render service URL, if you have a separate web service exposing a health endpoint, is not the control channel.

After deploying, check Render logs for `database advisory lock acquired` and `background trading worker online`. In the app, the worker should become online when `worker_heartbeat_at` is refreshed. Keep real trading disabled and validate on demo.
