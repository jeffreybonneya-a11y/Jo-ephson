import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildSanitizedDocIds,
  buildTombstoneLookupKeys,
  ServerFirestoreQuotaGuard,
  TombstoneLookupCache,
  PAYSTACK_RECONCILE_INTERVAL_MS,
} from '../../src/server/firestoreQuotaGuard.ts';
import {
  validatePaystackChargeForOrder,
  processPaystackWebhookEvent,
  reconcilePendingPaystackOrders,
  verifyPaystackWebhookSignature,
  type PaystackAutoConfirmAdapter,
  type PendingPaystackCandidate,
} from '../../src/server/paystackAutoConfirm.ts';
import {
  executeAdminOrderStatusUpdate,
  type AdminOrderStatusAdapter,
  type AtomicWriteOp,
} from '../../src/server/adminOrderStatus.ts';
import {
  setMoolreDbAdapterForTests,
  type MoolreDbAdapter,
  type MoolreDbDocRef,
  type MoolreDbDocSnapshot,
  type MoolreDbTransaction,
} from '../../server/payments/moolre/moolreFirestore.ts';
import { applyConfirmedMoolreOutcome } from '../../server/payments/moolre/moolrePaymentService.ts';
import { verifyMoolreSignature } from '../../server/payments/moolre/moolreSignature.ts';

function createInMemoryPaystackAdapter(
  initialOrders: Record<string, Record<string, any>>,
  deletedIds: string[] = []
) {
  const orders = new Map<string, Record<string, any>>(
    Object.entries(initialOrders).map(([k, v]) => [k, { ...v }])
  );
  const deleted = new Set<string>(deletedIds);
  const successWrites: Array<{ orderId: string; reference: string }> = [];
  const reviewWrites: Array<{ orderId: string; reason: string }> = [];
  const failedWrites: Array<{ orderId: string; reason: string }> = [];
  const unmatchedWrites: Array<{ orderId: string; reference: string; reason: string }> = [];

  const adapter: PaystackAutoConfirmAdapter = {
    isDeletedOrder: async (keys) => keys.some((k) => k && deleted.has(String(k).trim())),
    resolveOrder: async (reference) => {
      if (orders.has(reference)) {
        return { docId: reference, data: { ...orders.get(reference)! } };
      }
      for (const [id, data] of orders.entries()) {
        if (data.paymentReference === reference || data.reference === reference || data.paystackReference === reference) {
          return { docId: id, data: { ...data } };
        }
      }
      return { docId: reference, data: null };
    },
    markPaymentSuccess: async (orderId, payload) => {
      const cur = orders.get(orderId) || { id: orderId };
      orders.set(orderId, { ...cur, ...payload });
      successWrites.push({ orderId, reference: payload.paymentReference });
    },
    markRequiresReview: async (orderId, payload) => {
      const cur = orders.get(orderId) || { id: orderId };
      orders.set(orderId, { ...cur, ...payload });
      reviewWrites.push({ orderId, reason: payload.paymentReviewReason });
    },
    markPaymentFailed: async (orderId, reason) => {
      const cur = orders.get(orderId) || { id: orderId };
      orders.set(orderId, { ...cur, status: 'failed', paymentStatus: 'failed', failureReason: reason });
      failedWrites.push({ orderId, reason });
    },
    recordUnmatchedPayment: async (params) => {
      unmatchedWrites.push({ orderId: params.orderId, reference: params.reference, reason: params.reason });
    },
  };

  return { adapter, orders, successWrites, reviewWrites, failedWrites, unmatchedWrites, deleted };
}

function createInMemoryMoolreDb(seed: Record<string, Record<string, Record<string, any>>>) {
  const cols = new Map<string, Map<string, Record<string, any>>>();
  for (const [col, docs] of Object.entries(seed)) {
    cols.set(col, new Map(Object.entries(docs).map(([id, d]) => [id, { ...d }])));
  }

  const getCol = (name: string) => {
    if (!cols.has(name)) cols.set(name, new Map());
    return cols.get(name)!;
  };

  const makeSnap = (col: string, id: string): MoolreDbDocSnapshot => {
    const map = getCol(col);
    const exists = map.has(id);
    return {
      exists,
      id,
      data: () => (exists ? { ...map.get(id)! } : undefined),
    };
  };

  const makeRef = (col: string, id: string): MoolreDbDocRef => ({
    id,
    get: async () => makeSnap(col, id),
    set: async (data, opts) => {
      const map = getCol(col);
      if (opts?.merge && map.has(id)) {
        map.set(id, { ...map.get(id)!, ...data });
      } else {
        map.set(id, { ...data });
      }
    },
    update: async (data) => {
      const map = getCol(col);
      if (!map.has(id)) throw new Error(`Missing doc ${col}/${id}`);
      map.set(id, { ...map.get(id)!, ...data });
    },
    delete: async () => {
      getCol(col).delete(id);
    },
  });

  const adapter: MoolreDbAdapter = {
    doc: (col, id) => makeRef(col, id),
    generateId: (col) => `${col}_auto_${Math.random().toString(36).slice(2, 10)}`,
    queryByField: async (col, field, value, limit = 5) => {
      const out: MoolreDbDocSnapshot[] = [];
      for (const [id, data] of getCol(col).entries()) {
        if (data[field] === value) {
          out.push(makeSnap(col, id));
          if (out.length >= limit) break;
        }
      }
      return out;
    },
    runTransaction: async <T>(fn: (tx: MoolreDbTransaction) => Promise<T>): Promise<T> => {
      const tx: MoolreDbTransaction = {
        get: (ref) => ref.get(),
        set: (ref, data, opts) => ref.set(data, opts),
        update: (ref, data) => ref.update(data),
        create: (ref, data) => ref.set(data, { merge: false }),
        delete: (ref) => ref.delete(),
      };
      return fn(tx);
    },
    serverTimestamp: () => new Date().toISOString(),
    increment: (delta) => delta,
    timestampFromMs: (ms) => new Date(ms).toISOString(),
  };

  return { adapter, getCol };
}

function createInMemoryAdminOrderAdapter(seed: Record<string, Record<string, Record<string, any>>>) {
  const cols = new Map<string, Map<string, Record<string, any>>>();
  for (const [col, docs] of Object.entries(seed)) {
    cols.set(col, new Map(Object.entries(docs).map(([id, d]) => [id, { ...d }])));
  }
  const getCol = (name: string) => {
    if (!cols.has(name)) cols.set(name, new Map());
    return cols.get(name)!;
  };
  let lockChain = Promise.resolve();

  const adapter: AdminOrderStatusAdapter = {
    withLock: async <T>(_orderId: string, fn: () => Promise<T>): Promise<T> => {
      const prev = lockChain;
      let release!: () => void;
      lockChain = new Promise<void>((r) => {
        release = r;
      });
      await prev;
      try {
        return await fn();
      } finally {
        release();
      }
    },
    getDoc: async (collectionName, docId) => {
      const map = getCol(collectionName);
      if (!map.has(docId)) return { exists: false, id: docId, data: {} };
      return { exists: true, id: docId, data: { ...map.get(docId)! }, updateTime: 'v1' };
    },
    commitAtomic: async (ops: AtomicWriteOp[]) => {
      for (const op of ops) {
        const map = getCol(op.collection);
        if (op.type === 'create') {
          if (map.has(op.docId)) {
            const err: any = new Error('ALREADY_EXISTS');
            err.code = 6;
            throw err;
          }
          map.set(op.docId, { ...op.data });
        } else if (op.type === 'update' || op.type === 'upsert') {
          const cur = map.get(op.docId) || {};
          map.set(op.docId, { ...cur, ...op.data });
        } else if (op.type === 'increment') {
          const cur = map.get(op.docId) || {};
          const prevVal = Number(cur[op.field] || 0);
          map.set(op.docId, { ...cur, [op.field]: prevVal + op.delta });
        }
      }
    },
  };

  return { adapter, getCol };
}

async function runTests() {
  let passed = 0;
  async function test(name: string, fn: () => void | Promise<void>) {
    await fn();
    passed += 1;
    console.log(`PASS [${passed}]: ${name}`);
  }

  // 1. Paystack normal payment verification + webhook signature
  await test('Paystack webhook signature and normal payment confirmation succeed for valid GHS charge', async () => {
    const secret = 'test_paystack_secret';
    const payload = {
      event: 'charge.success',
      data: {
        reference: 'REF_100',
        amount: 2550,
        currency: 'GHS',
        status: 'success',
        id: 9001,
      },
    };
    const raw = JSON.stringify(payload);
    const sig = crypto.createHmac('sha512', secret).update(raw).digest('hex');
    assert.equal(verifyPaystackWebhookSignature(raw, sig, secret).valid, true);
    assert.equal(verifyPaystackWebhookSignature(raw, 'bad_sig', secret).valid, false);

    const store = createInMemoryPaystackAdapter({
      ORD_100: {
        id: 'ORD_100',
        paymentReference: 'REF_100',
        amount: 25.5,
        status: 'pending',
        paymentStatus: 'pending',
        paymentMethod: 'Paystack',
      },
    });
    const res = await processPaystackWebhookEvent({
      payload,
      adapter: store.adapter,
      source: 'webhook',
    });
    assert.equal(res.outcome, 'confirmed');
    assert.equal(store.orders.get('ORD_100')?.paymentStatus, 'success');
    assert.equal(store.orders.get('ORD_100')?.status, 'paid');
  });

  // 2. Paystack *170# approval flow (pending/ongoing/abandoned -> delayed success)
  await test('Paystack *170# pending/ongoing/abandoned stays pending until delayed charge.success', async () => {
    const store = createInMemoryPaystackAdapter({
      ORD_USSD_170: {
        id: 'ORD_USSD_170',
        paymentReference: 'REF_USSD_170',
        amount: 12.0,
        status: 'pending',
        paymentStatus: 'pending',
        paymentMethod: 'Paystack',
      },
    });

    for (const status of ['pending', 'ongoing', 'abandoned'] as const) {
      const mid = await processPaystackWebhookEvent({
        payload: {
          event: status === 'abandoned' ? 'charge.abandoned' : 'charge.pending',
          data: { reference: 'REF_USSD_170', amount: 1200, currency: 'GHS', status },
        },
        adapter: store.adapter,
        source: 'webhook',
      });
      assert.equal(mid.outcome, 'kept_pending');
      assert.equal(store.orders.get('ORD_USSD_170')?.paymentStatus, 'pending');
      assert.equal(store.orders.get('ORD_USSD_170')?.status, 'pending');
    }

    const done = await processPaystackWebhookEvent({
      payload: {
        event: 'charge.success',
        data: { reference: 'REF_USSD_170', amount: 1200, currency: 'GHS', status: 'success', id: 9002 },
      },
      adapter: store.adapter,
      source: 'reconciler',
    });
    assert.equal(done.outcome, 'confirmed');
    assert.equal(store.orders.get('ORD_USSD_170')?.paymentStatus, 'success');
    assert.equal(store.orders.get('ORD_USSD_170')?.status, 'paid');
  });

  // 3. Correct order matching (reference mismatch rejected)
  await test('Reference mismatch is strictly rejected', () => {
    const check = validatePaystackChargeForOrder(
      'ORD_MATCH',
      { id: 'ORD_MATCH', paymentReference: 'REF_EXPECTED', amount: 20 },
      { reference: 'REF_OTHER', amount: 2000, currency: 'GHS', status: 'success' },
      'REF_OTHER'
    );
    assert.equal(check.ok, false);
    if (!check.ok) assert.equal(check.reasonCode, 'reference_mismatch');
  });

  // 4. Exact GHS payment amount verification
  await test('Exact GHS pesewas amount verification rejects underpaid, overpaid, non-GHS, and missing amount', () => {
    const baseOrder = { id: 'ORD_AMT', paymentReference: 'REF_AMT', amount: 15.75 };

    const under = validatePaystackChargeForOrder(
      'ORD_AMT',
      baseOrder,
      { reference: 'REF_AMT', amount: 1574, currency: 'GHS', status: 'success' },
      'REF_AMT'
    );
    assert.equal(under.ok, false);
    if (!under.ok) assert.equal(under.reasonCode, 'underpaid');

    const over = validatePaystackChargeForOrder(
      'ORD_AMT',
      baseOrder,
      { reference: 'REF_AMT', amount: 1576, currency: 'GHS', status: 'success' },
      'REF_AMT'
    );
    assert.equal(over.ok, false);
    if (!over.ok) assert.equal(over.reasonCode, 'overpaid');

    const badCur = validatePaystackChargeForOrder(
      'ORD_AMT',
      baseOrder,
      { reference: 'REF_AMT', amount: 1575, currency: 'NGN', status: 'success' },
      'REF_AMT'
    );
    assert.equal(badCur.ok, false);
    if (!badCur.ok) assert.equal(badCur.reasonCode, 'invalid_currency');

    const missingAmt = validatePaystackChargeForOrder(
      'ORD_AMT',
      { id: 'ORD_AMT', paymentReference: 'REF_AMT' },
      { reference: 'REF_AMT', amount: 1575, currency: 'GHS', status: 'success' },
      'REF_AMT'
    );
    assert.equal(missingAmt.ok, false);
    if (!missingAmt.ok) assert.equal(missingAmt.reasonCode, 'missing_expected_amount');

    const exact = validatePaystackChargeForOrder(
      'ORD_AMT',
      baseOrder,
      { reference: 'REF_AMT', amount: 1575, currency: 'GHS', status: 'success' },
      'REF_AMT'
    );
    assert.equal(exact.ok, true);
  });

  // 5. Moolre payment verification (timestamped HMAC signature + replay protection + currency + underpayment + confirmation + idempotency)
  await test('Moolre HMAC signature verification and payment confirmation work offline', async () => {
    const secret = 'test_moolre_hmac_secret';
    const rawBody = JSON.stringify({ event: 'payment', data: { externalref: 'MOO_TEST_1', txstatus: 1 } });
    const nowSec = Math.floor(Date.now() / 1000);
    const v1 = crypto.createHmac('sha256', secret).update(`${nowSec}.${rawBody}`).digest('hex');
    const goodHeader = `t=${nowSec},v1=${v1}`;
    const expiredTs = nowSec - 600;
    const expiredV1 = crypto.createHmac('sha256', secret).update(`${expiredTs}.${rawBody}`).digest('hex');
    const expiredHeader = `t=${expiredTs},v1=${expiredV1}`;

    assert.equal(
      verifyMoolreSignature({ signatureHeader: goodHeader, rawBody, signingSecret: secret, nowSeconds: nowSec }).valid,
      true
    );
    assert.equal(
      verifyMoolreSignature({ signatureHeader: `t=${nowSec},v1=${'0'.repeat(64)}`, rawBody, signingSecret: secret, nowSeconds: nowSec }).valid,
      false
    );
    assert.equal(
      verifyMoolreSignature({ signatureHeader: expiredHeader, rawBody, signingSecret: secret, nowSeconds: nowSec }).reason,
      'signature_timestamp_expired'
    );

    const mockDb = createInMemoryMoolreDb({
      orders: {
        MOO_ORD_1: {
          id: 'MOO_ORD_1',
          payment_provider: 'moolre',
          paymentMethod: 'Moolre',
          moolreExternalRef: 'MOO_TEST_1',
          amount: 10.3,
          status: 'pending',
          paymentStatus: 'pending',
        },
      },
    });
    setMoolreDbAdapterForTests(mockDb.adapter);
    try {
      await assert.rejects(
        () =>
          applyConfirmedMoolreOutcome({
            orderId: 'MOO_ORD_1',
            externalref: 'MOO_TEST_1',
            outcome: 'paid',
            statusData: { txstatus: 1, amount: 10.3, currency: 'USD' },
            source: 'callback',
          }),
        /Currency mismatch/i
      );

      await assert.rejects(
        () =>
          applyConfirmedMoolreOutcome({
            orderId: 'MOO_ORD_1',
            externalref: 'MOO_TEST_1',
            outcome: 'paid',
            statusData: { txstatus: 1, amount: 5.0, currency: 'GHS' },
            source: 'callback',
          }),
        /less than expected/i
      );

      const confirmed = await applyConfirmedMoolreOutcome({
        orderId: 'MOO_ORD_1',
        externalref: 'MOO_TEST_1',
        outcome: 'paid',
        statusData: { txstatus: 1, amount: 10.3, currency: 'GHS', transactionid: 'TX123' },
        source: 'callback',
      });
      assert.equal(confirmed.paymentStatus, 'success');
      assert.equal(confirmed.status, 'paid');

      // Duplicate confirmation is idempotent
      const dup = await applyConfirmedMoolreOutcome({
        orderId: 'MOO_ORD_1',
        externalref: 'MOO_TEST_1',
        outcome: 'paid',
        statusData: { txstatus: 1, amount: 10.3, currency: 'GHS', transactionid: 'TX123' },
        source: 'verify',
      });
      assert.equal(dup.paymentStatus, 'success');

      // Delayed failed callback never downgrades paid order
      const lateFail = await applyConfirmedMoolreOutcome({
        orderId: 'MOO_ORD_1',
        externalref: 'MOO_TEST_1',
        outcome: 'failed',
        source: 'callback',
      });
      assert.equal(lateFail.paymentStatus, 'success');
      assert.equal(mockDb.getCol('orders').get('MOO_ORD_1')?.paymentStatus, 'success');
    } finally {
      setMoolreDbAdapterForTests(null);
    }
  });

  // 6. Pending-order handling (delayed charge.failed never downgrades paid/delivered orders)
  await test('Delayed Paystack charge.failed does not downgrade paid/delivered orders', async () => {
    const store = createInMemoryPaystackAdapter({
      ORD_PAID: {
        id: 'ORD_PAID',
        paymentReference: 'REF_PAID',
        amount: 30,
        status: 'delivered',
        paymentStatus: 'success',
        paymentMethod: 'Paystack',
      },
    });
    const res = await processPaystackWebhookEvent({
      payload: {
        event: 'charge.failed',
        data: { reference: 'REF_PAID', amount: 3000, currency: 'GHS', status: 'failed' },
      },
      adapter: store.adapter,
      source: 'webhook',
    });
    assert.equal(res.outcome, 'ignored');
    assert.equal(store.orders.get('ORD_PAID')?.status, 'delivered');
    assert.equal(store.orders.get('ORD_PAID')?.paymentStatus, 'success');
    assert.equal(store.failedWrites.length, 0);
  });

  // 7. Deleted-order protection (including legacy tombstones without tombstoneKeys)
  await test('Deleted orders and legacy tombstones without tombstoneKeys are blocked', async () => {
    const safeIds = buildSanitizedDocIds(
      ['REF/100', 'REF/100', 'ORD:200', '  '],
      (s) => s.replace(/[^a-zA-Z0-9_-]/g, '_'),
      10
    );
    assert.deepEqual(safeIds, ['REF_100', 'ORD_200']);

    const lookupKeys = buildTombstoneLookupKeys(
      ['REF/100'],
      (s) => s.replace(/[^a-zA-Z0-9_-]/g, '_'),
      10
    );
    assert.deepEqual(lookupKeys, ['REF/100', 'REF_100']);

    const serverSource = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
    assert.match(serverSource, /where\(FieldPath\.documentId\(\),\s*'in',\s*safeDocIds\)/);
    assert.match(serverSource, /fieldPath:\s*'__name__'[\s\S]{0,120}op:\s*'IN'/);
    assert.match(serverSource, /referenceValue:\s*`\$\{documentPrefix\}\/deleted_orders\/\$\{id\}`/);

    const store = createInMemoryPaystackAdapter({}, ['REF_DELETED']);
    const res = await processPaystackWebhookEvent({
      payload: {
        event: 'charge.success',
        data: { reference: 'REF_DELETED', amount: 1500, currency: 'GHS', status: 'success' },
      },
      adapter: store.adapter,
      source: 'webhook',
    });
    assert.equal(res.outcome, 'unmatched_deleted_order');
    assert.equal(store.orders.size, 0);
    assert.equal(store.successWrites.length, 0);
    assert.equal(store.unmatchedWrites.length, 1);
  });

  // 8. Agent commission rules (credited only on delivery, deterministic idempotency)
  await test('Agent commissions are credited strictly once upon delivery of a verified paid order', async () => {
    const adminStore = createInMemoryAdminOrderAdapter({
      orders: {
        AG_ORD_1: {
          id: 'AG_ORD_1',
          agent_id: 'AGENT_1',
          agent_profit: 3.5,
          amount: 20,
          status: 'pending',
          paymentStatus: 'pending',
          verifiedByBackend: false,
        },
        AG_ORD_2: {
          id: 'AG_ORD_2',
          agent_id: 'AGENT_1',
          agent_profit: 4.0,
          amount: 25,
          amountPaid: 25,
          currency: 'GHS',
          paymentMethod: 'Paystack',
          status: 'paid',
          paymentStatus: 'success',
          verifiedByBackend: true,
          paymentReference: 'REF_AG_2',
          reference: 'REF_AG_2',
          verifiedPaymentReference: 'REF_AG_2',
          payment_provider: 'paystack',
        },
      },
      agents: {
        AGENT_1: { id: 'AGENT_1', profit_balance: 10 },
      },
    });
    const allowedStatuses = new Set(['pending', 'processing', 'delivered', 'declined']);
    const statusMap = { pending: 'PENDING', processing: 'PROCESSING', delivered: 'DELIVERED', declined: 'DECLINED' };

    // Unpaid order cannot be delivered or credit commission
    const blocked = await executeAdminOrderStatusUpdate({
      orderId: 'AG_ORD_1',
      requestedStatus: 'delivered',
      adminEmail: 'admin@dataghananow.com',
      idToken: 'tok',
      allowedStatuses,
      fulfillmentStatusMap: statusMap,
      adapter: adminStore.adapter,
    });
    assert.equal(blocked.statusCode, 403);
    assert.equal(adminStore.getCol('agents').get('AGENT_1')?.profit_balance, 10);

    // Moving verified paid order to processing does not credit commission
    const proc = await executeAdminOrderStatusUpdate({
      orderId: 'AG_ORD_2',
      requestedStatus: 'processing',
      adminEmail: 'admin@dataghananow.com',
      idToken: 'tok',
      allowedStatuses,
      fulfillmentStatusMap: statusMap,
      adapter: adminStore.adapter,
    });
    assert.equal(proc.statusCode, 200);
    assert.equal(proc.body.profitCredited, 0);
    assert.equal(adminStore.getCol('agents').get('AGENT_1')?.profit_balance, 10);

    // Delivering verified paid order credits exactly once
    const deliv1 = await executeAdminOrderStatusUpdate({
      orderId: 'AG_ORD_2',
      requestedStatus: 'delivered',
      adminEmail: 'admin@dataghananow.com',
      idToken: 'tok',
      allowedStatuses,
      fulfillmentStatusMap: statusMap,
      adapter: adminStore.adapter,
    });
    assert.equal(deliv1.statusCode, 200);
    assert.equal(deliv1.body.profitCredited, 4.0);
    assert.equal(adminStore.getCol('agents').get('AGENT_1')?.profit_balance, 14.0);
    assert.equal(adminStore.getCol('agent_commissions').get('AG_ORD_2')?.status, 'credited');

    // Duplicate delivery request does not double-credit
    const deliv2 = await executeAdminOrderStatusUpdate({
      orderId: 'AG_ORD_2',
      requestedStatus: 'delivered',
      adminEmail: 'admin@dataghananow.com',
      idToken: 'tok',
      allowedStatuses,
      fulfillmentStatusMap: statusMap,
      adapter: adminStore.adapter,
    });
    assert.equal(deliv2.statusCode, 200);
    assert.equal(deliv2.body.profitCredited, 0);
    assert.equal(adminStore.getCol('agents').get('AGENT_1')?.profit_balance, 14.0);
  });

  // 9. Quota exhaustion and recovery
  await test('ServerFirestoreQuotaGuard backs off exponentially and recovers cleanly', () => {
    const guard = new ServerFirestoreQuotaGuard();
    assert.equal(guard.isCoolingDown(0), false);
    const e1 = guard.recordQuotaExceeded(0);
    assert.equal(e1.cooldownMs, 2 * 60 * 1000);
    assert.equal(e1.shouldLog, true);
    assert.equal(guard.isCoolingDown(60_000), true);
    guard.recordSuccess();
    assert.equal(guard.isCoolingDown(60_000), false);
    assert.equal(guard.getConsecutiveExhaustions(), 0);
    assert.equal(PAYSTACK_RECONCILE_INTERVAL_MS, 5 * 60 * 1000);
  });

  // 10. Checkout order tracking preserves *170# and 3s HTTP polling without onSnapshot
  await test('CheckoutForm keeps *170# approval button and HTTP polling without redundant onSnapshot', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/components/CheckoutForm.tsx'), 'utf8');
    assert.equal(/\bonSnapshot\b/.test(src), false, 'CheckoutForm should not use redundant onSnapshot');
    assert.match(src, /\/api\/orders\/status\//);
    assert.match(src, /setInterval\(pollStatus,\s*3000\)/);
    assert.match(src, /tel:\*170%23/);
    assert.match(src, /DIAL \*170#/);
  });

  // 11. Admin notifications suppress duplicate listeners in admin view
  await test('Navbar guards admin badge listeners during admin view and quota cooldown', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/components/Navbar.tsx'), 'utf8');
    assert.match(src, /if\s*\(\s*isFirestoreQuotaCoolingDown\(\)\s*\|\|\s*isAdminView\s*\)/);
  });

  // 12. Tombstone cache behavior (positive/negative TTL, invalidation, no downgrade, bounded size)
  await test('TombstoneLookupCache handles TTLs, invalidation, non-downgrade, and maxEntries eviction', () => {
    const cache = new TombstoneLookupCache({ maxEntries: 2, positiveTtlMs: 60_000, negativeTtlMs: 5_000 });
    cache.markNegative(['K1'], 0);
    assert.equal(cache.lookup(['K1'], 1_000), false);
    assert.equal(cache.lookup(['K1'], 6_000), null);

    cache.markNegative(['K1'], 6_000);
    cache.markPositive(['K1'], 6_500);
    assert.equal(cache.lookup(['K1'], 7_000), true);
    cache.markNegative(['K1'], 8_000); // must not downgrade
    assert.equal(cache.lookup(['K1'], 9_000), true);

    cache.markNegative(['K2'], 9_000);
    cache.markNegative(['K3'], 9_000);
    assert.equal(cache.size(), 2);
    assert.equal(cache.lookup(['K1'], 9_500), null); // evicted LRU
  });

  // 13. Concurrent reconciliation & duplicate webhook idempotency
  await test('Concurrent Paystack webhook and reconciler runs never double-confirm or touch Moolre orders', async () => {
    const store = createInMemoryPaystackAdapter({
      ORD_CONC: {
        id: 'ORD_CONC',
        paymentReference: 'REF_CONC',
        amount: 50,
        status: 'pending',
        paymentStatus: 'pending',
        paymentMethod: 'Paystack',
      },
      ORD_MOO_SKIP: {
        id: 'ORD_MOO_SKIP',
        paymentReference: 'MOO_SKIP_1',
        amount: 50,
        status: 'pending',
        paymentStatus: 'pending',
        paymentMethod: 'Moolre',
        payment_provider: 'moolre',
      },
    });
    const candidates: PendingPaystackCandidate[] = [
      { id: 'ORD_CONC', paymentReference: 'REF_CONC', amount: 50, status: 'pending', paymentStatus: 'pending', paymentMethod: 'Paystack' },
      { id: 'ORD_MOO_SKIP', paymentReference: 'MOO_SKIP_1', amount: 50, status: 'pending', paymentStatus: 'pending', paymentMethod: 'Moolre', payment_provider: 'moolre' },
    ];
    let verifyCalls = 0;
    const verifyFn = async (ref: string) => {
      verifyCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return {
        status: true,
        data: { reference: ref, amount: 5000, currency: 'GHS', status: 'success', id: 7777 },
      };
    };

    const [whRes, recRes] = await Promise.all([
      processPaystackWebhookEvent({
        payload: { event: 'charge.success', data: { reference: 'REF_CONC', amount: 5000, currency: 'GHS', status: 'success', id: 7777 } },
        adapter: store.adapter,
        source: 'webhook',
      }),
      reconcilePendingPaystackOrders({
        candidates,
        verifyTransaction: verifyFn,
        adapter: store.adapter,
        maxChecksPerRun: 10,
      }),
    ]);

    assert.equal(store.orders.get('ORD_CONC')?.paymentStatus, 'success');
    assert.equal(store.orders.get('ORD_MOO_SKIP')?.paymentStatus, 'pending');
    assert.equal(store.successWrites.length, 1);
    assert.equal(whRes.outcome, 'confirmed');
    assert.equal(recRes.skipped, 1);
    assert.equal(recRes.confirmed, 1);
    assert.ok(verifyCalls >= 1);

    const serverSource = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
    assert.match(serverSource, /if \(paystackReconcileRunning\) return;/);
  });

  console.log(`\nALL ${passed}/${passed} PAYMENT RELIABILITY & QUOTA VALIDATION TESTS PASSED.`);
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
