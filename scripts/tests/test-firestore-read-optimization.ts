import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  PAYSTACK_RECONCILE_INTERVAL_MS,
  QUOTA_BACKOFF_SCHEDULE_MS,
  ServerFirestoreQuotaGuard,
  TombstoneLookupCache,
  buildTombstoneLookupKeys,
  isServerFirestoreQuotaError,
} from '../../src/server/firestoreQuotaGuard.ts';

function sanitizeTest(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 128);
}

function runTests() {
  let passed = 0;
  const pass = (name: string) => {
    passed += 1;
    console.log(`PASS: ${name}`);
  };

  // 1. Quota error detection
  assert.equal(isServerFirestoreQuotaError({ code: 8, message: 'err' }), true);
  assert.equal(isServerFirestoreQuotaError({ code: 'RESOURCE_EXHAUSTED' }), true);
  assert.equal(isServerFirestoreQuotaError({ code: 429 }), true);
  assert.equal(isServerFirestoreQuotaError(new Error('Quota exceeded for quota metric Free daily read units')), true);
  assert.equal(isServerFirestoreQuotaError(new Error('resource-exhausted')), true);
  assert.equal(isServerFirestoreQuotaError(new Error('PERMISSION_DENIED')), false);
  assert.equal(isServerFirestoreQuotaError(null), false);
  pass('quota_error_detection');

  // 2. Exponential backoff progression + single log per window + reset on success
  const guard = new ServerFirestoreQuotaGuard();
  const t0 = 1_000_000;
  assert.equal(guard.isCoolingDown(t0), false);

  const r1 = guard.recordQuotaExceeded(t0);
  assert.equal(r1.cooldownMs, QUOTA_BACKOFF_SCHEDULE_MS[0]); // 2m
  assert.equal(r1.shouldLog, true);
  assert.equal(guard.isCoolingDown(t0 + 1000), true);
  assert.equal(guard.isCoolingDown(t0 + QUOTA_BACKOFF_SCHEDULE_MS[0]), false);

  const r2 = guard.recordQuotaExceeded(t0 + QUOTA_BACKOFF_SCHEDULE_MS[0] + 1);
  assert.equal(r2.cooldownMs, QUOTA_BACKOFF_SCHEDULE_MS[1]); // 5m
  assert.equal(r2.shouldLog, true);

  const r3 = guard.recordQuotaExceeded(t0 + 10_000);
  assert.equal(r3.cooldownMs, QUOTA_BACKOFF_SCHEDULE_MS[2]); // 15m

  const r4 = guard.recordQuotaExceeded(t0 + 20_000);
  assert.equal(r4.cooldownMs, QUOTA_BACKOFF_SCHEDULE_MS[3]); // 30m cap

  const r5 = guard.recordQuotaExceeded(t0 + 30_000);
  assert.equal(r5.cooldownMs, QUOTA_BACKOFF_SCHEDULE_MS[3]); // stays capped at 30m

  guard.recordSuccess();
  assert.equal(guard.isCoolingDown(t0 + 35_000), false);
  assert.equal(guard.getConsecutiveExhaustions(), 0);
  pass('exponential_quota_backoff_and_reset');

  // 3. Tombstone cache: positive, negative, invalidation, no downgrade, expiry, bounded eviction
  const cache = new TombstoneLookupCache({ maxEntries: 4, positiveTtlMs: 60_000, negativeTtlMs: 5_000 });
  assert.equal(cache.lookup(['ord_1', 'ref_1'], t0), null);

  cache.markNegative(['ord_1', 'ref_1'], t0);
  assert.equal(cache.lookup(['ord_1', 'ref_1'], t0 + 1000), false);
  assert.equal(cache.lookup(['ord_1', 'ref_new'], t0 + 1000), null); // partial miss must re-query
  assert.equal(cache.lookup(['ord_1', 'ref_1'], t0 + 6_000), null); // negative expired

  cache.markNegative(['ord_2'], t0);
  assert.equal(cache.lookup(['ord_2'], t0 + 100), false);
  cache.markPositive(['ord_2'], t0 + 200);
  assert.equal(cache.lookup(['ord_2'], t0 + 300), true); // positive immediately overrides negative
  cache.markNegative(['ord_2'], t0 + 400);
  assert.equal(cache.lookup(['ord_2'], t0 + 500), true); // negative never downgrades positive

  // Bounded eviction check
  cache.markNegative(['k1'], t0 + 1000);
  cache.markNegative(['k2'], t0 + 1000);
  cache.markNegative(['k3'], t0 + 1000);
  cache.markNegative(['k4'], t0 + 1000);
  assert.equal(cache.size(), 4);
  pass('tombstone_cache_semantics_and_bounds');

  // 4. Lookup key deduplication + sanitization + max cap
  const lookup = buildTombstoneLookupKeys(
    ['ord/1', 'ord/1', 'REF_2', '', null, 'k3', 'k4', 'k5', 'k6', 'k7', 'k8', 'k9'],
    sanitizeTest,
    10
  );
  assert.equal(lookup.length, 10);
  assert.equal(lookup.includes('ord/1'), true);
  assert.equal(lookup.includes('ord_1'), true);
  assert.equal(lookup.includes('REF_2'), true);
  pass('tombstone_lookup_keys_dedup_and_cap');

  // 5. Reconciler interval is 5 minutes (not disabled, not 60s)
  assert.equal(PAYSTACK_RECONCILE_INTERVAL_MS, 5 * 60 * 1000);
  pass('paystack_reconcile_interval_5min');

  // 6. Static verification of server.ts, CheckoutForm.tsx, Navbar.tsx, AdminDashboard.tsx
  const serverSrc = fs.readFileSync('server.ts', 'utf8');
  assert.equal(serverSrc.includes('PAYSTACK_RECONCILE_INTERVAL_MS'), true);
  assert.equal(serverSrc.includes('serverFirestoreQuotaGuard.isCoolingDown()'), true);
  assert.equal(serverSrc.includes('serverTombstoneCache.lookup(cleanKeys)'), true);
  assert.equal(serverSrc.includes('serverTombstoneCache.markPositive(cleanKeys)'), true);
  assert.equal(serverSrc.includes('reconcilePendingPaystackOrders({'), true);
  // Ensure old 6-key sequential doc().get() loop inside isOrderTombstonedDurable is gone
  assert.equal(
    serverSrc.includes("adminDb.collection('deleted_orders').doc(safeId).get()"),
    false,
    'Old per-key deleted_orders doc().get() loop should be removed'
  );

  const checkoutSrc = fs.readFileSync('src/components/CheckoutForm.tsx', 'utf8');
  assert.equal(checkoutSrc.includes('onSnapshot(doc(db, "orders", orderId)'), false);
  assert.equal(checkoutSrc.includes('setInterval(pollStatus, 3000)'), true);

  const navbarSrc = fs.readFileSync('src/components/Navbar.tsx', 'utf8');
  assert.equal(navbarSrc.includes('if (isFirestoreQuotaCoolingDown() || isAdminView)'), true);

  const adminSrc = fs.readFileSync('src/components/AdminDashboard.tsx', 'utf8');
  assert.equal(adminSrc.includes('if (isFirestoreQuotaCoolingDown()) {\n        return;\n      }\n      const hasAnyPending'), true);
  assert.equal(adminSrc.includes('}, 30000);'), true);
  assert.equal(adminSrc.includes('< 90000'), true);
  pass('static_optimization_guards_verified');

  console.log(`ALL_FIRESTORE_OPTIMIZATION_TESTS_PASSED=${passed}`);
}

runTests();
