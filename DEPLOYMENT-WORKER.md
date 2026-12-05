# Local Deriv worker + Neon PostgreSQL

The Next.js dashboard stays deployed on Vercel. The persistent trading process runs on your own computer (WSL), and both Vercel and the worker connect to the same Neon PostgreSQL database. Use the Neon pooled URL for Vercel and the direct URL for the local worker. No Render service or Render database is required.

## 1. Configure Neon

1. Open the Neon project and choose **Connect**. Use the **pooled** connection string for Vercel.
2. For the local WSL worker, use the **direct** connection string (the hostname does not contain `-pooler`). The worker holds a PostgreSQL session advisory lock to prevent duplicate workers; this requires a direct/session connection rather than transaction pooling.
3. Both connection strings must point to the same Neon database. Keep them private. Do not commit them or paste them into chat.
4. The application creates `bot_runtime`, `bot_trades`, and the worker heartbeat column automatically when the worker API or worker starts.

## 2. Configure Vercel

In Vercel → Project → Settings → Environment Variables, set these for Production (and Preview if you use it):

- `DATABASE_URL` = your Neon **pooled** connection string.
- `WORKER_ENCRYPTION_KEY` = a 64-character hexadecimal key.
- `NEXT_PUBLIC_REMOTE_TRADING` = `true`.
- `DERIV_ALLOW_REAL` = `false`.

Generate the key locally with `openssl rand -hex 32`. Use the same key in Vercel and your local `.env.local`. Do not rotate it while encrypted account credentials remain in Neon. Redeploy Vercel after changing environment variables.

## 3. Configure your local WSL worker

In the project root, create or edit `.env.local` (this file is gitignored):

```env
DATABASE_URL=YOUR_NEON_DIRECT_CONNECTION_STRING
WORKER_ENCRYPTION_KEY=YOUR_SAME_64_CHARACTER_HEX_KEY
DERIV_API_BASE=https://api.derivws.com
DERIV_ALLOW_REAL=false
NEXT_PUBLIC_REMOTE_TRADING=true
```

Do not add quotes unless your value requires them. Never commit `.env.local`.

Install dependencies if needed:

```bash
npm install
```

Start the persistent worker in its own WSL terminal:

```bash
npm run worker:start
```

Keep that terminal open. It creates/updates the Neon schema, claims a database advisory lock to prevent a second worker, and sends a heartbeat every two seconds. Leave this process running while you use the deployed Vercel dashboard.

For local development with automatic restart after source edits, use `npm run worker:dev` instead. Do not run both commands simultaneously.

## 4. How it works

- Vercel writes encrypted Deriv account credentials and trading settings to Neon.
- The WSL worker polls Neon, decrypts the credentials locally, and connects directly to Deriv.
- The worker saves runtime state, logs, and settled trades to Neon.
- The Vercel dashboard reads the state from Neon and can send stop commands.
- The dashboard checks the worker heartbeat. If your computer or worker is offline, starting a session is rejected instead of leaving a command queued indefinitely.

## 5. Operating limits

- Your computer must remain powered on, connected to the internet, and running WSL with the worker terminal open. Sleep, shutdown, network loss, or closing the WSL process stops the worker. Vercel does not keep it alive.
- Closing the browser does not stop an active worker session.
- If the worker process restarts, it fails closed. Review open Deriv contracts before manually starting again.
- Keep `DERIV_ALLOW_REAL=false` during testing. This setup is infrastructure, not evidence of profitability or a guaranteed win rate.
