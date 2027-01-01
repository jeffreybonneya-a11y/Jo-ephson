import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  TombstoneLookupCache,
  normalizeTombstoneState,
  type TombstoneLookupState,
} from '../../src/server/firestoreQuotaGuard.ts';
import {
  processPaystackWebhookEvent,
  reconcilePendingPaystackOrders,
  type PaystackAutoConfirmAdapter,
} from '../../src/server/paystackAutoConfirm.ts';

function makeOrder(overrides: Record<string, any> = {}) {
  return {
    id: 'ORD_72_TEST',
    orderId: 'ORD_72_TEST',
    reference: 'ORD_72_TEST',
    paymentReference: 'ORD_72_TEST',
    amount: 20,
    status: 'pending',
    paymentStatus: 'pending',
    paymentMethod: 'Paystack',
    payment_provider: 'paystack',
    createdAtMs: Date.now() - 60_000,
    ...overrides,
  };
}

function makeAdapter(opts: {
  order?: Record<string, any> | null;
  tombState: TombstoneLookupState | boolean;
  calls?: string[];
}): PaystackAutoConfirmAdapter {
  const calls = opts.calls || [];
  return {
    resolveOrder: async (ref) => ({ docId: ref, data: opts.order ?? null }),
    isDeletedOrder: async () => {
      calls.push('isDeletedOrder');
      return opts.tombState;
    },
    markPaymentSuccess: async () => {
      calls.push('markPaymentSuccess');
    },
    markRequiresReview: async () => {
      calls.push('markRequiresReview');
    },
    markPaymentFailed: async () => {
      calls.push('markPaymentFailed');
    },
    creditReferralIfEligible: async () => {
      calls.push('creditReferralIfEligible');
    },
    recordUnmatchedPayment: async () => {
      calls.push('recordUnmatchedPayment');
    },
  };
}

async function testSlidingTtlCache() {
  // Minimal browser shims BEFORE importing publicStoreCache dynamically
  const store = new Map<string, string>();
  const origDateNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;

  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };

  (globalThis as any).window = { localStorage: mockStorage };
  (globalThis as any).localStorage = mockStorage;

  let fetchCalls = 0;
  let remotePrice = 15;
  (globalThis as any).fetch = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      json: async () => ({
        success: true,
        bundles: [
          {
            id: 'mtn_1gb',
            name: 'MTN 1GB',
            network: 'MTN',
            category: 'MTN',
            dataAmount: '1GB',
            price: remotePrice,
            active: true,
          },
        ],
        settings: {},
      }),
    };
  };

  try {
    const esbuild = await import('esbuild');
    const built = await esbuild.build({
      entryPoints: ['src/lib/publicStoreCache.ts'],
      bundle: true,
      platform: 'node',
      format: 'esm',
      write: false,
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'offline-stubs',
          setup(build) {
            build.onResolve({ filter: /^\.\/firebase$/ }, () => ({
              path: 'stub:firebase',
              namespace: 'offline-stub',
            }));
            build.onResolve({ filter: /^\.\/api$/ }, () => ({
              path: 'stub:api',
              namespace: 'offline-stub',
            }));
            build.onResolve({ filter: /^firebase\/firestore$/ }, () => ({
              path: 'stub:firestore',
              namespace: 'offline-stub',
            }));
            build.onLoad({ filter: /.*/, namespace: 'offline-stub' }, (args) => {
              if (args.path === 'stub:firebase') {
                return { contents: 'export const db = {}; export const auth = { currentUser: null };', loader: 'js' };
              }
              if (args.path === 'stub:api') {
                return { contents: 'export function getApiUrl(p) { return p; }', loader: 'js' };
              }
              return {
                contents: 'export function collection(){return {}} export function doc(){return {}} export function onSnapshot(){return ()=>{}}',
                loader: 'js',
              };
            });
          },
        },
      ],
    });
    const code = built.outputFiles[0].text;
    const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
    const cacheMod = await import(dataUrl);
    const {
      CACHE_TTL_MS,
      PUBLIC_CACHE_STORAGE_KEY,
      ensurePublicBootstrap,
      invalidatePublicCatalogCaches,
      subscribePublicBundles,
      updateCachedBundles,
    } = cacheMod;

    await invalidatePublicCatalogCaches('all');
    fetchCalls = 0;

    // 1. Cold fetch populates localStorage with fetchedAt = fakeNow
    const first = await ensurePublicBootstrap();
    assert.equal(fetchCalls, 1);
    assert.equal(first.bundles[0].price, 15);
    const initialStored = JSON.parse(store.get(PUBLIC_CACHE_STORAGE_KEY) || '{}');
    assert.equal(initialStored.fetchedAt, fakeNow);
    const initialFetchedAt = initialStored.fetchedAt;

    // 2. Multiple cache hits inside 5-minute TTL MUST NOT change fetchedAt
    fakeNow += 2 * 60 * 1000; // +2m
    const receivedSnapshots: number[] = [];
    const unsub1 = subscribePublicBundles((b) => receivedSnapshots.push(b[0]?.price));
    await ensurePublicBootstrap();
    await new Promise((r) => setTimeout(r, 10));
    unsub1();

    fakeNow += 2 * 60 * 1000; // +4m total
    const unsub2 = subscribePublicBundles((b) => receivedSnapshots.push(b[0]?.price));
    await ensurePublicBootstrap();
    await new Promise((r) => setTimeout(r, 10));
    unsub2();

    assert.equal(fetchCalls, 1, 'Cache hits within 5m must not re-fetch');
    const afterHitsStored = JSON.parse(store.get(PUBLIC_CACHE_STORAGE_KEY) || '{}');
    assert.equal(afterHitsStored.fetchedAt, initialFetchedAt, 'localStorage cache hits must NOT refresh fetchedAt');
    assert.ok(receivedSnapshots.includes(15));

    // 3. updateCachedBundles(bundles, false) preserves existing fetchedAt
    updateCachedBundles(first.bundles, false);
    assert.equal(JSON.parse(store.get(PUBLIC_CACHE_STORAGE_KEY) || '{}').fetchedAt, initialFetchedAt);

    // 4. Advance past original 5-minute TTL (+5m01s from initial fetch, only +1m01s from last hit!)
    remotePrice = 18;
    fakeNow = initialFetchedAt + CACHE_TTL_MS + 1000;
    const refreshed = await ensurePublicBootstrap();
    assert.equal(fetchCalls, 2, 'Expired cache must trigger fresh network fetch even after repeated hits');
    assert.equal(refreshed.bundles[0].price, 18);
    assert.equal(JSON.parse(store.get(PUBLIC_CACHE_STORAGE_KEY) || '{}').fetchedAt, fakeNow, 'Fresh network response must refresh fetchedAt');

    // 5. Genuine live update (refreshTimestamp = true) refreshes fetchedAt
    fakeNow += 30_000;
    updateCachedBundles(refreshed.bundles, true);
    assert.equal(JSON.parse(store.get(PUBLIC_CACHE_STORAGE_KEY) || '{}').fetchedAt, fakeNow);
  } finally {
    Date.now = origDateNow;
    delete (globalThis as any).window;
    delete (globalThis as any).localStorage;
    delete (globalThis as any).fetch;
  }
}

async function runTests() {
  let passed = 0;
  const pass = (name: string) => {
    passed += 1;
    console.log(`PASS: ${name}`);
  };

  // 1. Sliding-TTL cache behavioral tests
  await testSlidingTtlCache();
  pass('sliding_ttl_bundle_cache_behavior');

  // 2. Bundle deletion invalidation guard in AdminDashboard.tsx
  const adminSrc = fs.readFileSync('src/components/AdminDashboard.tsx', 'utf8');
  const delIdx = adminSrc.indexOf('await deleteDoc(doc(db, "bundles", b.id));');
  assert.ok(delIdx > 0, 'Bundle delete must await deleteDoc');
  const delBlock = adminSrc.slice(Math.max(0, delIdx - 80), delIdx + 260);
  const tryIdx = delBlock.indexOf('try {');
  const awaitDelIdx = delBlock.indexOf('await deleteDoc(doc(db, "bundles", b.id));');
  const invIdx = delBlock.indexOf("notifyAdminCacheInvalidation('bundles');");
  const catchIdx = delBlock.indexOf('catch');
  assert.ok(tryIdx >= 0 && awaitDelIdx > tryIdx && invIdx > awaitDelIdx && catchIdx > invIdx,
    'notifyAdminCacheInvalidation must run only after successful await deleteDoc inside try block');
  pass('bundle_delete_invalidates_only_on_success');

  // 3. Tri-state normalization
  assert.equal(normalizeTombstoneState(true), 'DELETED');
  assert.equal(normalizeTombstoneState('DELETED'), 'DELETED');
  assert.equal(normalizeTombstoneState(false), 'NOT_DELETED');
  assert.equal(normalizeTombstoneState('NOT_DELETED'), 'NOT_DELETED');
  assert.equal(normalizeTombstoneState('UNKNOWN'), 'UNKNOWN');
  assert.equal(normalizeTombstoneState(null), 'UNKNOWN');
  assert.equal(normalizeTombstoneState(undefined), 'UNKNOWN');
  pass('tombstone_tri_state_normalization');

  // 4. Webhook: UNKNOWN fails closed with 503, never confirms, never credits commission, never marks failed
  {
    const calls: string[] = [];
    const res = await processPaystackWebhookEvent({
      payload: {
        event: 'charge.success',
        data: { reference: 'ORD_72_TEST', status: 'success', amount: 2000, currency: 'GHS' },
      },
      adapter: makeAdapter({ order: makeOrder(), tombState: 'UNKNOWN', calls }),
      source: 'webhook',
    });
    assert.equal(res.statusCode, 503);
    assert.equal(res.outcome, 'deferred_tombstone_unknown');
    assert.deepEqual(calls, ['isDeletedOrder']);
  }
  pass('webhook_unknown_tombstone_defers_safely');

  // 5. Webhook: DELETED blocks resurrection, logs unmatched payment, never confirms or credits commission
  {
    const calls: string[] = [];
    const res = await processPaystackWebhookEvent({
      payload: {
        event: 'charge.success',
        data: { reference: 'ORD_72_TEST', status: 'success', amount: 2000, currency: 'GHS' },
      },
      adapter: makeAdapter({ order: makeOrder(), tombState: 'DELETED', calls }),
      source: 'webhook',
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.outcome, 'unmatched_deleted_order');
    assert.deepEqual(calls, ['isDeletedOrder', 'recordUnmatchedPayment']);
  }
  pass('webhook_deleted_tombstone_blocks_resurrection');

  // 6. Webhook: NOT_DELETED confirms valid GHS charge normally and keeps *170# pending
  {
    const callsOk: string[] = [];
    const resOk = await processPaystackWebhookEvent({
      payload: {
        event: 'charge.success',
        data: { reference: 'ORD_72_TEST', status: 'success', amount: 2000, currency: 'GHS' },
      },
      adapter: makeAdapter({ order: makeOrder(), tombState: 'NOT_DELETED', calls: callsOk }),
      source: 'webhook',
    });
    assert.equal(resOk.statusCode, 200);
    assert.equal(resOk.outcome, 'confirmed');
    assert.ok(callsOk.includes('markPaymentSuccess'));

    const callsPending: string[] = [];
    const resPending = await processPaystackWebhookEvent({
      payload: {
        event: 'charge.pending',
        data: { reference: 'ORD_72_TEST', status: 'pay_offline', amount: 2000, currency: 'GHS' },
      },
      adapter: makeAdapter({ order: makeOrder(), tombState: 'NOT_DELETED', calls: callsPending }),
      source: 'webhook',
    });
    assert.equal(resPending.outcome, 'kept_pending');
    assert.equal(callsPending.includes('markPaymentSuccess'), false);
  }
  pass('webhook_not_deleted_confirms_and_preserves_ussd_pending');

  // 7. Reconciler: UNKNOWN leaves pending without calling verifyTransaction; DELETED skips; NOT_DELETED confirms
  {
    let verifyCalls = 0;
    const unknownCalls: string[] = [];
    const unknownSummary = await reconcilePendingPaystackOrders({
      candidates: [makeOrder()],
      verifyTransaction: async () => {
        verifyCalls += 1;
        return { status: true, data: { reference: 'ORD_72_TEST', status: 'success', amount: 2000, currency: 'GHS' } };
      },
      adapter: makeAdapter({ order: makeOrder(), tombState: 'UNKNOWN', calls: unknownCalls }),
    });
    assert.equal(verifyCalls, 0);
    assert.equal(unknownSummary.stillPending, 1);
    assert.equal(unknownSummary.errors, 1);
    assert.equal(unknownSummary.confirmed, 0);
    assert.deepEqual(unknownCalls, ['isDeletedOrder']);

    let delVerifyCalls = 0;
    const delSummary = await reconcilePendingPaystackOrders({
      candidates: [makeOrder()],
      verifyTransaction: async () => {
        delVerifyCalls += 1;
        return { status: true, data: { reference: 'ORD_72_TEST', status: 'success', amount: 2000, currency: 'GHS' } };
      },
      adapter: makeAdapter({ order: makeOrder(), tombState: 'DELETED' }),
    });
    assert.equal(delVerifyCalls, 0);
    assert.equal(delSummary.skipped, 1);
    assert.equal(delSummary.confirmed, 0);

    let okVerifyCalls = 0;
    const okCalls: string[] = [];
    const okSummary = await reconcilePendingPaystackOrders({
      candidates: [makeOrder()],
      verifyTransaction: async () => {
        okVerifyCalls += 1;
        return { status: true, data: { reference: 'ORD_72_TEST', status: 'success', amount: 2000, currency: 'GHS' } };
      },
      adapter: makeAdapter({ order: makeOrder(), tombState: 'NOT_DELETED', calls: okCalls }),
    });
    assert.equal(okVerifyCalls, 1);
    assert.equal(okSummary.confirmed, 1);
    assert.ok(okCalls.includes('markPaymentSuccess'));
  }
  pass('reconciler_tri_state_handling');

  // 8. TombstoneLookupCache never turns UNKNOWN/miss into negative cache entry; positive always wins
  {
    const tc = new TombstoneLookupCache();
    const t0 = 5_000_000;
    assert.equal(tc.lookup(['ord_err'], t0), null); // miss/unknown stays null, never false
    tc.markPositive(['ord_local'], t0);
    assert.equal(tc.lookup(['ord_local'], t0 + 100), true);
    tc.markNegative(['ord_local'], t0 + 200);
    assert.equal(tc.lookup(['ord_local'], t0 + 300), true); // positive never downgraded
  }
  pass('tombstone_cache_never_caches_unknown_or_downgrades_positive');

  // 9. server.ts tri-state integration & verify-payment ordering guard
  const serverSrc = fs.readFileSync('server.ts', 'utf8');
  assert.equal(serverSrc.includes('): Promise<TombstoneLookupState> {'), true);
  assert.equal(serverSrc.includes("if (serverFirestoreQuotaGuard.isCoolingDown()) {\n        return 'UNKNOWN';"), true);
  assert.equal(serverSrc.includes("code: 'ORDER_VERIFICATION_DEFERRED'"), true);
  assert.equal(serverSrc.includes("syncTombState === 'DELETED' || syncTombState === 'UNKNOWN'"), true);
  assert.equal(serverSrc.includes("recTombState === 'DELETED' || recTombState === 'UNKNOWN'"), true);
  assert.equal(serverSrc.includes("if (deleteTombState === 'UNKNOWN')"), true);
  assert.equal(serverSrc.includes("isDurableTombstoned: async (keys) => (await isOrderTombstonedDurable(keys, idToken)) === 'DELETED'"), true);
  assert.equal(serverSrc.includes('status: result.statusCode < 400'), true);

  // Confirm /api/verify-payment checks tombstone BEFORE calling recordVerifiedPayment
  const vpStart = serverSrc.indexOf('const verifyDeleteKeys = [');
  assert.ok(vpStart > 0);
  const vpSlice = serverSrc.slice(vpStart, vpStart + 2600);
  const vpTombIdx = vpSlice.indexOf('const verifyTombState = await isOrderTombstonedDurable(verifyDeleteKeys);');
  const vpRecIdx = vpSlice.indexOf('recordVerifiedPayment(resolvedId,');
  assert.ok(vpTombIdx > 0 && vpRecIdx > vpTombIdx, 'verify-payment must check tri-state tombstone BEFORE recordVerifiedPayment');
  pass('server_tri_state_fail_closed_guards_verified');

  console.log(`ALL_PHASE_7_2_SAFETY_TESTS_PASSED=${passed}`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
