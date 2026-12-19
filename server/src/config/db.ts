import { Pool, types, type QueryResult, type QueryResultRow } from 'pg';
import { env } from './env';

// Keep Postgres DATE (OID 1082) as 'YYYY-MM-DD' string to match PostgREST JSON format exactly
types.setTypeParser(1082, (val: string) => val);

let pool: Pool | null = null;
let disabledUntil = 0;
const POOL_BACKOFF_MS = 30_000;

const hasUsableDatabaseUrl = (): boolean => {
  if (process.env.NODE_ENV === 'test' || process.env.DISABLE_PG_POOL === 'true') {
    return false;
  }
  const url = (env?.DATABASE_URL || process.env.DATABASE_URL || '').trim();
  if (!url) return false;
  if (!/^postgres(?:ql)?:\/\//i.test(url)) return false;
  if (url.includes('[YOUR-DATABASE-PASSWORD]') || url.includes('your-password')) {
    return false;
  }
  return true;
};

const isLocalhostUrl = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  } catch {
    return false;
  }
};

export const isPgEnabled = (): boolean => {
  if (!hasUsableDatabaseUrl()) return false;
  if (Date.now() < disabledUntil) return false;
  return true;
};

export const getPgPool = (): Pool | null => {
  if (!isPgEnabled()) return null;
  if (pool) return pool;

  const connectionString = (env?.DATABASE_URL || process.env.DATABASE_URL || '').trim();
  pool = new Pool({
    connectionString,
    // Render Free (512 MB RAM) + Supabase Supavisor Transaction Pooler (port 6543)
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: false,
    ssl: isLocalhostUrl(connectionString) ? false : { rejectUnauthorized: false },
  });

  pool.on('error', (err) => {
    console.warn('[pg.Pool] Idle client error (will reconnect automatically):', err.message);
  });

  return pool;
};

  const isPoolOrConnectionError = (err: any): boolean => {
    const code = String(err?.code || '');
    const msg = String(err?.message || '').toLowerCase();
    return (
      code === 'ENETUNREACH' ||
      code === 'ECONNREFUSED' ||
      code === 'ECONNRESET' ||
      code === 'ETIMEDOUT' ||
      code === 'EHOSTUNREACH' ||
      code === 'ENOTFOUND' ||
      code === 'EPIPE' ||
      code.startsWith('08') || // Postgres connection exception class
      code.startsWith('28') || // Invalid authorization / password
      code.startsWith('53') || // Too many connections / insufficient resources
      code.startsWith('57') || // Operator intervention / crash shutdown
      code === 'XX000' || // Supavisor tenant / circuit breaker / pooler errors
      msg.includes('timeout') ||
      msg.includes('connection terminated') ||
      msg.includes('connect') ||
    msg.includes('password authentication failed') ||
      msg.includes('tenant or user not found') ||
      msg.includes('circuit breaker') ||
      msg.includes('maxclients') ||
      msg.includes('certificate')
  );
};

const isIntegrityConstraintError = (err: any): boolean => {
  const code = String(err?.code || '');
  // Class 23 = integrity constraint violation (unique, FK, check, not_null) — must propagate, never swallow
  return code.startsWith('23');
};

export async function pgQuery<R extends QueryResultRow = any>(
  text: string,
  values?: any[]
): Promise<QueryResult<R>> {
  const activePool = getPgPool();
  if (!activePool) {
    throw new Error('PG_POOL_UNAVAILABLE');
  }
  // Never pass a statement `name` so queries stay 100% compatible with Supavisor Transaction Pooler (6543).
  return activePool.query<R>(text, values);
}

/**
 * Runs a direct Postgres query via pg.Pool (bypassing Supabase Edge + PostgREST logs)
 * and transparently falls back to the Supabase HTTP client if DATABASE_URL is absent,
 * unreachable, or hits an unexpected SQL/pooler error (except class-23 integrity errors).
 */
export async function withPgFallback<T>(
  pgFn: () => Promise<T>,
  fallbackFn: () => Promise<T>,
  label = 'query'
): Promise<T> {
  if (!isPgEnabled()) {
    return fallbackFn();
  }
  try {
    return await pgFn();
  } catch (err: any) {
      if (isIntegrityConstraintError(err)) {
        throw err;
      }

      if (err?.message === 'PG_POOL_UNAVAILABLE' || isPoolOrConnectionError(err)) {
        if (Date.now() >= disabledUntil) {
          console.warn(`[pg.Pool] ${label} connection/pooler error (${err?.code || err?.message}); backing off ${POOL_BACKOFF_MS / 1000}s and falling back to Supabase REST`);
        }
        disabledUntil = Date.now() + POOL_BACKOFF_MS;
        return fallbackFn();
      }

      // Query-level SQL error (e.g. schema/column mismatch): fall back gracefully without disabling the whole pool
      console.error(`[pg.Pool] ${label} SQL error (${err?.code || 'UNKNOWN'}: ${err?.message}); falling back to Supabase REST`);
      return fallbackFn();
    }
  }

  export async function closePgPool(): Promise<void> {
    if (pool) {
      const current = pool;
      pool = null;
      await current.end().catch(() => { });
    }
  }
