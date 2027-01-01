import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  AGENT_STORE_SLUG_CACHE_TTL_MS,
  ORDER_STATUS_POLL_CACHE_TTL_MS,
  PAYSTACK_RECONCILE_INTERVAL_MS,
  PUBLIC_BOOTSTRAP_CACHE_TTL_MS,
  PUBLIC_BUNDLES_CACHE_TTL_MS,
  PUBLIC_SETTINGS_CACHE_TTL_MS,
  SERVICE_STATUS_CACHE_TTL_MS,
  TOMBSTONE_NEGATIVE_TTL_MS,
  TOMBSTONE_POSITIVE_TTL_MS,
  TombstoneLookupCache,
  shouldSkipReconcilerTombstoneCheck,
} from '../../src/server/firestoreQuotaGuard.ts';

function runTests() {
  let passed = 0;
  const pass = (name: string) => {
    passed += 1;
    console.log(`PASS: ${name}`);
  };

  // 1. Negative tombstone TTL strictly exceeds reconciler interval (fixes 0% cache hit rate bug)
  assert.ok(
    TOMBSTONE_NEGATIVE_TTL_MS >= PAYSTACK_RECONCILE_INTERVAL_MS * 2,
    `Expected negative TTL (${TOMBSTONE_NEGATIVE_TTL_MS}ms) to be at least 2x reconcile interval (${PAYSTACK_RECONCILE_INTERVAL_MS}ms)`
  );
  assert.equal(TOMBSTONE_NEGATIVE_TTL_MS, 15 * 60 * 1000);
  assert.equal(TOMBSTONE_POSITIVE_TTL_MS, 6 * 60 * 60 * 1000);

  const cache = new TombstoneLookupCache();
  const t0 = 10_000_000;
  cache.markNegative(['ord_active_1', 'ref_active_1'], t0);
  // Next reconciler tick (+5m) must HIT cache (false, not null)
  assert.equal(cache.lookup(['ord_active_1', 'ref_active_1'], t0 + PAYSTACK_RECONCILE_INTERVAL_MS), false);
  // Second reconciler tick (+10m) must STILL HIT cache
  assert.equal(cache.lookup(['ord_active_1', 'ref_active_1'], t0 + 2 * PAYSTACK_RECONCILE_INTERVAL_MS), false);
  // Third tick (+15m) expires cleanly so deleted status is re-verified periodically
  assert.equal(cache.lookup(['ord_active_1', 'ref_active_1'], t0 + TOMBSTONE_NEGATIVE_TTL_MS), null);
  // Positive mark immediately overrides negative
  cache.markNegative(['ord_del'], t0);
  cache.markPositive(['ord_del'], t0 + 100);
  assert.equal(cache.lookup(['ord_del'], t0 + 200), true);
  pass('negative_tombstone_ttl_hits_across_reconciler_ticks');

  // 2. Explicit TTL constants are positive and safely bounded
  assert.equal(PUBLIC_SETTINGS_CACHE_TTL_MS, 10 * 60 * 1000);
  assert.equal(PUBLIC_BUNDLES_CACHE_TTL_MS, 10 * 60 * 1000);
  assert.equal(PUBLIC_BOOTSTRAP_CACHE_TTL_MS, 5 * 60 * 1000);
  assert.equal(SERVICE_STATUS_CACHE_TTL_MS, 2 * 60 * 1000);
  assert.equal(AGENT_STORE_SLUG_CACHE_TTL_MS, 3 * 60 * 1000);
  assert.equal(ORDER_STATUS_POLL_CACHE_TTL_MS, 3 * 1000);
  pass('server_cache_ttl_constants_verified');

  // 3. shouldSkipReconcilerTombstoneCheck filters non-eligible records while keeping pending Paystack orders
  const now = Date.now();
  const cutoffMs = now - 48 * 60 * 60 * 1000;
  assert.equal(shouldSkipReconcilerTombstoneCheck(null, cutoffMs), true);
  assert.equal(shouldSkipReconcilerTombstoneCheck({ archived: true, paymentStatus: 'pending' }, cutoffMs), true);
  assert.equal(shouldSkipReconcilerTombstoneCheck({ isArchived: true, paymentStatus: 'pending' }, cutoffMs), true);
  assert.equal(shouldSkipReconcilerTombstoneCheck({ deleted: true, paymentStatus: 'pending' }, cutoffMs), true);
  assert.equal(shouldSkipReconcilerTombstoneCheck({ isDeleted: true, paymentStatus: 'pending' }, cutoffMs), true);
  assert.equal(shouldSkipReconcilerTombstoneCheck({ paymentStatus: 'pending' }, cutoffMs, cutoffMs - 1000), true);
  assert.equal(shouldSkipReconcilerTombstoneCheck({ paymentMethod: 'moolre', paymentStatus: 'pending' }, cutoffMs, now), true);
  assert.equal(shouldSkipReconcilerTombstoneCheck({ payment_provider: 'moolre', paymentStatus: 'pending' }, cutoffMs, now), true);
  assert.equal(shouldSkipReconcilerTombstoneCheck({ paymentMethod: 'momo_direct', paymentStatus: 'pending' }, cutoffMs, now), true);
  assert.equal(shouldSkipReconcilerTombstoneCheck({ paymentMethod: 'manual_momo', paymentStatus: 'pending' }, cutoffMs, now), true);
  assert.equal(shouldSkipReconcilerTombstoneCheck({ paymentMethod: 'momo', paymentStatus: 'pending' }, cutoffMs, now), true);
  assert.equal(shouldSkipReconcilerTombstoneCheck({ paymentMethod: 'Paystack', paymentStatus: 'success' }, cutoffMs, now), true);
  assert.equal(shouldSkipReconcilerTombstoneCheck({ paymentMethod: 'Paystack', paymentStatus: 'paid' }, cutoffMs, now), true);
  assert.equal(shouldSkipReconcilerTombstoneCheck({ paymentMethod: 'Paystack', paymentStatus: 'delivered' }, cutoffMs, now), true);
  assert.equal(shouldSkipReconcilerTombstoneCheck({ paymentMethod: 'Paystack', paymentStatus: 'cancelled' }, cutoffMs, now), true);
  assert.equal(shouldSkipReconcilerTombstoneCheck({ paymentMethod: 'Paystack', paymentStatus: 'failed' }, cutoffMs, now), true);

  // Eligible pending Paystack orders MUST NOT be skipped
  assert.equal(
    shouldSkipReconcilerTombstoneCheck({ paymentMethod: 'Paystack', payment_provider: 'paystack', paymentStatus: 'pending' }, cutoffMs, now - 60_000),
    false
  );
  assert.equal(
    shouldSkipReconcilerTombstoneCheck({ paymentStatus: 'pending' }, cutoffMs, 0),
    false
  );
  assert.equal(
    shouldSkipReconcilerTombstoneCheck({ paymentMethod: 'paystack', paymentStatus: 'pending' }, cutoffMs, now - 10_000),
    false
  );
  pass('reconciler_pre_filter_preserves_paystack_and_skips_ineligible');

  // 4. publicStoreCache.ts static guards
  const cacheSrc = fs.readFileSync('src/lib/publicStoreCache.ts', 'utf8');
  assert.equal(cacheSrc.includes('let bootstrapSatisfied = false;'), true);
  assert.equal(cacheSrc.includes("bootstrapSatisfied = true;\n      lastBootstrapSource = 'cache';\n      return cached;"), true);
  assert.equal(cacheSrc.includes('(options?.live || !bootstrapNetworkSucceeded)'), false, 'Old cache-hit live bundles bug must be removed');
  assert.equal(cacheSrc.includes('if (bootstrapSatisfied && hasRealBundles) {\n      updateCachedBundles(raw);\n    }'), false, 'Sliding-TTL bug must remain removed');
  assert.equal(cacheSrc.includes('export function updateCachedBundles(bundles: Bundle[], refreshTimestamp = true)'), true);
  assert.equal(cacheSrc.includes("lastBootstrapSource === 'cache'"), true);
  const liveMatches = cacheSrc.match(/if \(options\?\.live && !isFirestoreQuotaCoolingDown\(\)\)/g) || [];
  assert.equal(liveMatches.length, 2, 'Expected exactly 2 guarded options.live checks (1 setting, 1 bundles)');
  pass('public_store_cache_guards_verified');

  // 5. server.ts static guards
  const serverSrc = fs.readFileSync('server.ts', 'utf8');
  assert.equal(serverSrc.includes('function recordUnifiedServerQuotaExceeded()'), true);
  assert.equal(serverSrc.includes('function isUnifiedServerQuotaCoolingDown('), true);
  assert.equal(serverSrc.includes('async function getCachedPublicSetting('), true);
  assert.equal(serverSrc.includes("getCachedPublicSetting('fast_delivery')"), true);
  assert.equal(serverSrc.includes("getCachedPublicSetting('hidden_charges')"), true);
  assert.equal(serverSrc.includes("getCachedPublicSetting('agent_store')"), true);
  assert.equal(serverSrc.includes("getCachedPublicSetting('airtime')"), true);
  assert.equal(serverSrc.includes('PUBLIC_BOOTSTRAP_CACHE_TTL_MS'), true);
  assert.equal(serverSrc.includes('PUBLIC_BUNDLES_CACHE_TTL_MS'), true);
  assert.equal(serverSrc.includes('SERVICE_STATUS_CACHE_TTL_MS'), true);
  assert.equal(serverSrc.includes('AGENT_STORE_SLUG_CACHE_TTL_MS'), true);
  assert.equal(serverSrc.includes('ORDER_STATUS_POLL_CACHE_TTL_MS'), true);

  // Order status polling fast path & invalidation
  assert.equal(serverSrc.includes("localVerified?.paymentStatus === 'success'"), true);
  assert.equal(serverSrc.includes('localVerified?.verifiedByBackend === true'), true);
  assert.equal(serverSrc.includes('localEntry?.orderData?.orderAccessToken'), true);
  const statusInvMatches = serverSrc.match(/invalidateServerReadCache\(`order:status:\$\{/g) || [];
  assert.ok(statusInvMatches.length >= 3, `Expected >=3 order:status invalidations, found ${statusInvMatches.length}`);

  // Reconciler orders pre-filter BEFORE durable tombstone check
  const recStart = serverSrc.indexOf("where('paymentStatus', '==', 'pending')");
  assert.ok(recStart > 0);
  const recSlice = serverSrc.slice(recStart, recStart + 1000);
  const preFilterIdx = recSlice.indexOf('shouldSkipReconcilerTombstoneCheck(');
  const durableIdx = recSlice.indexOf('isOrderTombstonedDurable(');
  assert.ok(preFilterIdx > 0 && durableIdx > preFilterIdx, 'Reconciler must pre-filter before calling isOrderTombstonedDurable');

  // sync-payments skips Moolre/manual-MoMo & stale uncached orders BEFORE durable tombstone check
  const syncStart = serverSrc.indexOf("app.post('/api/admin/sync-payments'");
  assert.ok(syncStart > 0);
  const syncSlice = serverSrc.slice(syncStart, syncStart + 3500);
  const syncMoolreIdx = syncSlice.indexOf("methodLower === 'moolre'");
  const syncStaleIdx = syncSlice.indexOf('ageMs > 48 * 60 * 60 * 1000');
  const syncDurableIdx = syncSlice.indexOf('isOrderTombstonedDurable(');
  assert.ok(syncMoolreIdx > 0 && syncStaleIdx > 0 && syncDurableIdx > syncStaleIdx && syncDurableIdx > syncMoolreIdx);

  // Agent store slug lookup queries lowercase first (no parallel Promise.all over slugCandidates)
  assert.equal(serverSrc.includes('slugCandidates.map('), false, 'Should query normalized lowercase slug before raw fallback');

  // Critical payment safety invariants remain intact
  assert.equal(serverSrc.includes('verifyPaystackWebhookSignature('), true);
  assert.equal(serverSrc.includes('reconcilePendingPaystackOrders({'), true);
  assert.equal(serverSrc.includes('validatePaystackChargeForOrder('), true);
  pass('server_read_storm_and_payment_safety_guards_verified');

  // 6. AdminDownloadsManager bounded + quota guarded
  const downloadsSrc = fs.readFileSync('src/components/AdminDownloadsManager.tsx', 'utf8');
  assert.equal(downloadsSrc.includes('isFirestoreQuotaCoolingDown()'), true);
  assert.equal(downloadsSrc.includes('limit(200)'), true);
  assert.equal(downloadsSrc.includes('logFirestoreNotice("AdminDownloads"'), true);
  pass('admin_downloads_bounded_and_guarded');

  // 7. CheckoutForm preserves *170# guidance and 3s polling
  const checkoutSrc = fs.readFileSync('src/components/CheckoutForm.tsx', 'utf8');
  assert.equal(checkoutSrc.includes('*170#'), true);
  assert.equal(checkoutSrc.includes('setInterval(pollStatus, 3000)'), true);
  pass('checkout_ussd_and_polling_preserved');

  console.log(`ALL_READ_STORM_FIX_TESTS_PASSED=${passed}`);
}

runTests();
