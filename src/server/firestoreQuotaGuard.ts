export const PAYSTACK_RECONCILE_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes (down from 60s)
export const TOMBSTONE_POSITIVE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours (deletions are immutable)
export const TOMBSTONE_NEGATIVE_TTL_MS = 15 * 60 * 1000; // 15 minutes (3x reconciler interval; avoids 0% hit rate)
export const TOMBSTONE_CACHE_MAX_ENTRIES = 2000;
export const PUBLIC_SETTINGS_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes (invalidated on admin save)
export const PUBLIC_BUNDLES_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes (invalidated on admin save)
export const PUBLIC_BOOTSTRAP_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes (invalidated on admin save)
export const SERVICE_STATUS_CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes (invalidated on admin PATCH)
export const AGENT_STORE_SLUG_CACHE_TTL_MS = 3 * 60 * 1000; // 3 minutes
export const ORDER_STATUS_POLL_CACHE_TTL_MS = 3 * 1000; // 3s micro-cache for checkout polling (invalidated on verify/status change)
export type TombstoneLookupState = 'DELETED' | 'NOT_DELETED' | 'UNKNOWN';

export function normalizeTombstoneState(value: boolean | TombstoneLookupState | null | undefined): TombstoneLookupState {
  if (value === true || value === 'DELETED') return 'DELETED';
  if (value === false || value === 'NOT_DELETED') return 'NOT_DELETED';
  return 'UNKNOWN';
}

export const QUOTA_BACKOFF_SCHEDULE_MS = [
  2 * 60 * 1000, // 2m
  5 * 60 * 1000, // 5m
  15 * 60 * 1000, // 15m
  30 * 60 * 1000, // 30m cap
] as const;

const TERMINAL_PAID_OR_SKIP_PAYMENT_STATUSES = new Set([
  'success',
  'successful',
  'paid',
  'completed',
  'delivered',
  'failed',
  'cancelled',
  'refunded',
]);

/**
 * Pure pre-filter run BEFORE querying Firestore `deleted_orders` tombstones.
 * Returns true for records that cannot or must not be reconciled by the Paystack reconciler
 * (archived/deleted, older than cutoffMs, Moolre/manual-MoMo, or already paid/terminal).
 * Does NOT skip eligible pending Paystack orders.
 */
export function shouldSkipReconcilerTombstoneCheck(
  data: Record<string, any> | null | undefined,
  cutoffMs: number,
  createdMs = 0
): boolean {
  if (!data || typeof data !== 'object') return true;
  if (
    data.archived === true ||
    data.isArchived === true ||
    data.deleted === true ||
    data.isDeleted === true
  ) {
    return true;
  }
  if (createdMs > 0 && createdMs < cutoffMs) {
    return true;
  }
  const methodLower = String(data.paymentMethod || '').toLowerCase().trim();
  const providerLower = String(data.payment_provider || '').toLowerCase().trim();
  if (
    methodLower === 'moolre' ||
    providerLower === 'moolre' ||
    methodLower === 'momo_direct' ||
    methodLower === 'momo' ||
    methodLower === 'manual_momo'
  ) {
    return true;
  }
  const payStatus = String(data.paymentStatus || '').toLowerCase().trim();
  if (TERMINAL_PAID_OR_SKIP_PAYMENT_STATUSES.has(payStatus)) {
    return true;
  }
  return false;
}

export function isServerFirestoreQuotaError(err: unknown): boolean {
  if (!err) return false;
  const code = String((err as any)?.code ?? '').trim().toUpperCase();
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    code === '8' ||
    code === 'RESOURCE_EXHAUSTED' ||
    code === 'RESOURCE-EXHAUSTED' ||
    code === '429' ||
    msg.includes('resource_exhausted') ||
    msg.includes('resource-exhausted') ||
    msg.includes('quota exceeded') ||
    msg.includes('quota limit') ||
    msg.includes('free daily')
  );
}

/**
 * Exponential cooldown guard for server-side Firestore reads.
 * Short-circuits repeated background queries while quota is exhausted
 * so Render logs and Firestore free-tier limits are not hammered continuously.
 */
export class ServerFirestoreQuotaGuard {
  private cooldownUntilMs = 0;
  private consecutiveExhaustions = 0;
  private lastLoggedWindowUntilMs = 0;

  isCoolingDown(nowMs = Date.now()): boolean {
    return nowMs < this.cooldownUntilMs;
  }

  remainingMs(nowMs = Date.now()): number {
    return Math.max(0, this.cooldownUntilMs - nowMs);
  }

  getConsecutiveExhaustions(): number {
    return this.consecutiveExhaustions;
  }

  /**
   * Records a quota exhaustion event and advances the backoff window.
   * Returns { cooldownMs, shouldLog } so callers emit at most one log per backoff window.
   */
  recordQuotaExceeded(nowMs = Date.now()): { cooldownMs: number; cooldownUntilMs: number; shouldLog: boolean } {
    const idx = Math.min(this.consecutiveExhaustions, QUOTA_BACKOFF_SCHEDULE_MS.length - 1);
    const cooldownMs = QUOTA_BACKOFF_SCHEDULE_MS[idx];
    this.consecutiveExhaustions += 1;
    const nextUntil = nowMs + cooldownMs;
    const shouldLog = nextUntil > this.lastLoggedWindowUntilMs;
    if (nextUntil > this.cooldownUntilMs) {
      this.cooldownUntilMs = nextUntil;
    }
    if (shouldLog) {
      this.lastLoggedWindowUntilMs = this.cooldownUntilMs;
    }
    return { cooldownMs, cooldownUntilMs: this.cooldownUntilMs, shouldLog };
  }

  recordSuccess(): void {
    this.consecutiveExhaustions = 0;
    this.cooldownUntilMs = 0;
    this.lastLoggedWindowUntilMs = 0;
  }

  reset(): void {
    this.recordSuccess();
  }
}

interface CacheEntry {
  isDeleted: boolean;
  expiresAtMs: number;
}

/**
 * Bounded in-memory positive/negative cache for `deleted_orders` tombstone lookups.
 * - Positive entries (deleted) are cached long-term (immutable tombstones).
 * - Negative entries (not deleted) are cached briefly so active orders are not re-queried
 *   every minute during reconciliation.
 * - Calling markPositive() immediately invalidates any cached negative entry.
 */
export class TombstoneLookupCache {
  private readonly store = new Map<string, CacheEntry>();
  private readonly maxEntries: number;
  private readonly positiveTtlMs: number;
  private readonly negativeTtlMs: number;

  constructor(options?: {
    maxEntries?: number;
    positiveTtlMs?: number;
    negativeTtlMs?: number;
  }) {
    this.maxEntries = options?.maxEntries ?? TOMBSTONE_CACHE_MAX_ENTRIES;
    this.positiveTtlMs = options?.positiveTtlMs ?? TOMBSTONE_POSITIVE_TTL_MS;
    this.negativeTtlMs = options?.negativeTtlMs ?? TOMBSTONE_NEGATIVE_TTL_MS;
  }

  /**
   * Returns:
   *  - true  if any key has a valid cached positive (deleted) entry
   *  - false if every key has a valid cached negative (not deleted) entry
   *  - null  if at least one key is missing or expired (caller should query Firestore)
   */
  lookup(keys: string[], nowMs = Date.now()): boolean | null {
    const clean = normalizeKeys(keys);
    if (clean.length === 0) return false;

    let allNegative = true;
    for (const key of clean) {
      const entry = this.store.get(key);
      if (!entry || entry.expiresAtMs <= nowMs) {
        if (entry) this.store.delete(key);
        allNegative = false;
        continue;
      }
      if (entry.isDeleted) {
        return true;
      }
    }
    return allNegative ? false : null;
  }

  markPositive(keys: string[], nowMs = Date.now()): void {
    const expiresAtMs = nowMs + this.positiveTtlMs;
    for (const key of normalizeKeys(keys)) {
      this.setBounded(key, { isDeleted: true, expiresAtMs });
    }
  }

  markNegative(keys: string[], nowMs = Date.now()): void {
    const expiresAtMs = nowMs + this.negativeTtlMs;
    for (const key of normalizeKeys(keys)) {
      const existing = this.store.get(key);
      // Never downgrade an active positive tombstone hit to negative.
      if (existing && existing.isDeleted && existing.expiresAtMs > nowMs) {
        continue;
      }
      this.setBounded(key, { isDeleted: false, expiresAtMs });
    }
  }

  size(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  private setBounded(key: string, entry: CacheEntry): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    }
    this.store.set(key, entry);
    while (this.store.size > this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.store.delete(oldestKey);
    }
  }
}

function normalizeKeys(rawKeys: Array<string | undefined | null>): string[] {
  return Array.from(new Set(rawKeys.map((k) => String(k || '').trim()).filter(Boolean)));
}

/**
 * Deduplicates raw order/payment keys plus sanitized Firestore document IDs
 * into a single list (capped at 10) for one `array-contains-any` query.
 */
export function buildTombstoneLookupKeys(
  rawKeys: Array<string | undefined | null>,
  sanitizeFn: (raw: string) => string,
  maxKeys = 10
): string[] {
  const out = new Set<string>();
  for (const raw of rawKeys) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    out.add(clean);
    if (out.size >= maxKeys) break;
    const safe = sanitizeFn(clean);
    if (safe) out.add(safe);
    if (out.size >= maxKeys) break;
  }
  return Array.from(out).slice(0, maxKeys);
}

/**
 * Deduplicates sanitized Firestore document IDs (capped at 10) for one
 * legacy `FieldPath.documentId() in [...]` / REST `__name__ IN` fallback query.
 */
export function buildSanitizedDocIds(
  rawKeys: Array<string | undefined | null>,
  sanitizeFn: (raw: string) => string,
  maxKeys = 10
): string[] {
  const out = new Set<string>();
  for (const raw of rawKeys) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    const safe = sanitizeFn(clean);
    if (safe) out.add(safe);
    if (out.size >= maxKeys) break;
  }
  return Array.from(out).slice(0, maxKeys);
}

export const serverFirestoreQuotaGuard = new ServerFirestoreQuotaGuard();
export const serverTombstoneCache = new TombstoneLookupCache();
