import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env.SQL_HOST,
      user: process.env.SQL_USER,
      password: process.env.SQL_PASSWORD,
      database: process.env.SQL_DB_NAME,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 30_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
    });

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

const pool = createPool();

export const db = drizzle(pool, { schema });

function isTransientDbConnectionError(err: unknown): boolean {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let i = 0; i < 4 && cur; i++) {
    if (cur instanceof Error) {
      parts.push(cur.message);
      const anyErr = cur as { code?: string; cause?: unknown };
      if (anyErr.code) parts.push(String(anyErr.code));
      cur = anyErr.cause;
    } else {
      parts.push(String(cur));
      break;
    }
  }
  const text = parts.join(' ').toLowerCase();
  return (
    text.includes('connection terminated') ||
    text.includes('econnreset') ||
    text.includes('econnrefused') ||
    text.includes('etimedout') ||
    text.includes('epipe') ||
    text.includes('connection timeout') ||
    text.includes('timeout expired') ||
    text.includes('starting up') ||
    text.includes('shutting down') ||
    text.includes('57p01') ||
    text.includes('57p02') ||
    text.includes('57p03') ||
    text.includes('08000') ||
    text.includes('08003') ||
    text.includes('08006')
  );
}

export async function withDbRetry<T>(fn: () => Promise<T>, label: string): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < 3 && isTransientDbConnectionError(err)) {
        const waitMs = attempt === 1 ? 1500 : 3500;
        console.warn(`[DB] Transient error during ${label} (attempt ${attempt}/3), retrying in ${waitMs}ms…`);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}
