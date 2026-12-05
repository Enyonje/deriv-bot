import { Pool } from 'pg';

declare global { var __derivWorkerPool: Pool | undefined; }
export function workerDb(): Pool {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not configured.');
  if (!global.__derivWorkerPool) global.__derivWorkerPool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
    max: 3,
  });
  return global.__derivWorkerPool;
}
