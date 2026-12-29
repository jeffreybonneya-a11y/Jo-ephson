import pg from 'pg';
import type { Pool as PgPool, PoolConfig } from 'pg';

const { Pool } = pg;

export type PostgresConnectionStatus = 'connected' | 'not_configured' | 'failed';

export interface PostgresConnectionCheckResult {
  configured: boolean;
  connected: boolean;
  status: PostgresConnectionStatus;
  latencyMs?: number;
  error?: string;
}

let cachedPool: PgPool | null = null;
let cachedPoolKey: string | null = null;

const LOCAL_DB_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_QUERY_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_POOL_SIZE = 5;

function readDatabaseUrl(): string | null {
  const raw = process.env.DATABASE_URL;
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Strips database URLs, passwords, and userinfo from error messages
 * so credentials can never leak into server logs or diagnostic output.
 */
export function sanitizeDatabaseError(error: unknown): string {
  const rawUrl = readDatabaseUrl();
  const errObj = error && typeof error === 'object' ? (error as Record<string, unknown>) : null;
  const code = typeof errObj?.code === 'string' ? errObj.code.trim() : '';
  let message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Unknown PostgreSQL error';

  if (rawUrl) {
    message = message.split(rawUrl).join('[REDACTED_DATABASE_URL]');
  }

  // Redact any PostgreSQL connection URI and embedded user:password@ segments.
  message = message
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[REDACTED_DATABASE_URL]')
    .replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, '//[REDACTED]@')
    .replace(/(password\s*[:=]\s*)([^\s,;]+)/gi, '$1[REDACTED]')
    .replace(/[\r\n]+/g, ' ')
    .trim();

  if (message.length > 240) {
    message = `${message.slice(0, 237)}...`;
  }

  if (code && !message.includes(code)) {
    return `[${code}] ${message}`;
  }
  return message || (code ? `[${code}] PostgreSQL error` : 'Unknown PostgreSQL error');
}

function buildPoolConfig(connectionString: string): PoolConfig {
  let hostname = '';
  let sslMode = '';

  try {
    const parsed = new URL(connectionString);
    hostname = parsed.hostname.toLowerCase();
    sslMode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
  } catch {
    // Do not log or rethrow the raw connection string on URL parse failure.
    throw new Error('DATABASE_URL is not a valid PostgreSQL connection URI.');
  }

  const isLocalHost = LOCAL_DB_HOSTS.has(hostname);
  const disableSsl = sslMode === 'disable' && isLocalHost;

  const config: PoolConfig = {
    connectionString,
    max: DEFAULT_MAX_POOL_SIZE,
    idleTimeoutMillis: DEFAULT_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: DEFAULT_CONNECTION_TIMEOUT_MS,
    query_timeout: DEFAULT_QUERY_TIMEOUT_MS,
    statement_timeout: DEFAULT_QUERY_TIMEOUT_MS,
    application_name: 'dataghananow-server',
  };

  if (!disableSsl) {
    config.ssl = {
      rejectUnauthorized: true,
    };
  }

  return config;
}

export function isPostgresConfigured(): boolean {
  return readDatabaseUrl() !== null;
}

/**
 * Returns the shared server-side PostgreSQL connection pool.
 * Returns null if DATABASE_URL is not configured in this environment.
 */
export function getPostgresPool(): PgPool | null {
  const connectionString = readDatabaseUrl();
  if (!connectionString) {
    return null;
  }

  if (cachedPool && cachedPoolKey === connectionString) {
    return cachedPool;
  }

  if (cachedPool) {
    const previousPool = cachedPool;
    cachedPool = null;
    cachedPoolKey = null;
    void previousPool.end().catch((err) => {
      console.error('[PostgreSQL] Error closing replaced pool:', sanitizeDatabaseError(err));
    });
  }

  const pool = new Pool(buildPoolConfig(connectionString));
  pool.on('error', (err) => {
    console.error('[PostgreSQL] Unexpected idle client error:', sanitizeDatabaseError(err));
  });

  cachedPool = pool;
  cachedPoolKey = connectionString;
  return pool;
}

/**
 * Executes a strictly read-only `SELECT 1` connectivity check without
 * mutating any data or exposing connection credentials.
 */
export async function testPostgresConnection(): Promise<PostgresConnectionCheckResult> {
  if (!isPostgresConfigured()) {
    return {
      configured: false,
      connected: false,
      status: 'not_configured',
    };
  }

  const startedAt = Date.now();
  let client: pg.PoolClient | null = null;

  try {
    const pool = getPostgresPool();
    if (!pool) {
      return {
        configured: false,
        connected: false,
        status: 'not_configured',
      };
    }

    client = await pool.connect();
    const result = await client.query<{ ok: number }>('SELECT 1 AS ok');
    const latencyMs = Date.now() - startedAt;
    const isOk = result.rows?.[0]?.ok === 1;

    if (!isOk) {
      return {
        configured: true,
        connected: false,
        status: 'failed',
        latencyMs,
        error: 'Read-only health query did not return expected result.',
      };
    }

    return {
      configured: true,
      connected: true,
      status: 'connected',
      latencyMs,
    };
  } catch (err) {
    return {
      configured: true,
      connected: false,
      status: 'failed',
      latencyMs: Date.now() - startedAt,
      error: sanitizeDatabaseError(err),
    };
  } finally {
    if (client) {
      client.release();
    }
  }
}

export async function closePostgresPool(): Promise<void> {
  if (!cachedPool) {
    return;
  }
  const poolToClose = cachedPool;
  cachedPool = null;
  cachedPoolKey = null;
  await poolToClose.end();
}
