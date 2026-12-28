import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  processPaystackWebhookEvent,
  reconcilePendingPaystackOrders,
  validatePaystackChargeForOrder,
  verifyPaystackWebhookSignature,
  type PaystackAutoConfirmAdapter,
} from '../src/server/paystackAutoConfirm.ts';
import { evaluateOrderPaymentGate } from '../src/lib/orderPaymentGate.ts';
import {
  executeAdminOrderStatusUpdate,
  type AdminOrderStatusAdapter,
  type AtomicWriteOp,
} from '../src/server/adminOrderStatus.ts';

const TEST_SECRET = 'sk_test_simulated_only_do_not_use_live';

const ALLOWED_STATUSES = new Set([
  'pending',
  'processing',
  'accepted',
  'delivered',
  'completed',
  'declined',
  'cancelled',
  'failed',
]);

const FULFILLMENT_MAP: Record<string, string> = {
  pending: 'AWAITING_FULFILLMENT',
  processing: 'PROCESSING',
  accepted: 'ACCEPTED',
  delivered: 'DELIVERED',
  completed: 'COMPLETED',
  declined: 'DECLINED',
  cancelled: 'CANCELLED',
  failed: 'FAILED',
};

function signWebhook(body: string, secret = TEST_SECRET): string {
  return crypto.createHmac('sha512', secret).update(body).digest('hex');
}

function createMemoryStore() {
  const collections: Record<string, Map<string, Record<string, any>>> = {
    orders: new Map(),
    agent_orders: new Map(),
    agent_commissions: new Map(),
    agents: new Map(),
    efootballOrders: new Map(),
    users: new Map(),
    audit_logs: new Map(),
  };

  let commissionCreditCount = 0;

  const seed = (collection: string, id: string, data: Record<string, any>) => {
    if (!collections[collection]) collections[collection] = new Map();
    collections[collection].set(id, structuredClone(data));
  };

  const getDoc = (collection: string, id: string) => {
    const val = collections[collection]?.get(id);
    return val ? structuredClone(val) : null;
  };

  const paystackAdapter: PaystackAutoConfirmAdapter = {
    resolveOrder: async (reference: string) => {
      const direct = collections.orders.get(reference);
      if (direct) return { docId: reference, data: structuredClone(direct) };
      for (const [id, data] of collections.orders.entries()) {
        if (
          data.paymentReference === reference ||
          data.paystackReference === reference ||
          data.reference === reference
        ) {
          return { docId: id, data: structuredClone(data) };
        }
      }
      const agentDirect = collections.agent_orders.get(reference);
      if (agentDirect) return { docId: reference, data: structuredClone(agentDirect) };
      return { docId: reference, data: null };
    },

    markPaymentSuccess: async (orderId, payload, existingOrder) => {
      const existing = collections.orders.get(orderId) || existingOrder || { id: orderId };
      const updated = {
        ...structuredClone(existing),
        ...payload,
        // Never auto-deliver from payment confirmation
        fulfillmentStatus:
          existing.fulfillmentStatus &&
          ['PROCESSING', 'ACCEPTED', 'DELIVERED', 'COMPLETED'].includes(
            String(existing.fulfillmentStatus).toUpperCase()
          )
            ? existing.fulfillmentStatus
            : 'AWAITING_FULFILLMENT',
        updatedAt: new Date().toISOString(),
      };
      collections.orders.set(orderId, updated);
      if (collections.agent_orders.has(orderId)) {
        const agentOrd = collections.agent_orders.get(orderId)!;
        collections.agent_orders.set(orderId, {
          ...agentOrd,
          status: payload.status,
          paymentStatus: 'success',
          verifiedByBackend: true,
          currency: 'GHS',
          amountPaid: payload.amountPaid,
          paymentReference: payload.paymentReference,
          paymentTimestamp: payload.paymentTimestamp,
        });
      }
    },

    markRequiresReview: async (orderId, payload, existingOrder) => {
      const existing = collections.orders.get(orderId) || existingOrder || { id: orderId };
      collections.orders.set(orderId, {
        ...structuredClone(existing),
        ...payload,
        updatedAt: new Date().toISOString(),
      });
    },

    markPaymentFailed: async (orderId, reason, existingOrder) => {
      const existing = collections.orders.get(orderId) || existingOrder || { id: orderId };
      collections.orders.set(orderId, {
        ...structuredClone(existing),
        status: 'failed',
        paymentStatus: 'failed',
        failureReason: reason,
        updatedAt: new Date().toISOString(),
      });
    },
  };

  const applyAtomicOps = (ops: AtomicWriteOp[]) => {
    for (const op of ops) {
      if (!collections[op.collection]) collections[op.collection] = new Map();
      const map = collections[op.collection];
      const existing = map.get(op.docId);
      if (op.type === 'create') {
        if (existing) throw new Error(`ALREADY_EXISTS: ${op.collection}/${op.docId}`);
        map.set(op.docId, structuredClone(op.data));
      } else if (op.type === 'update') {
        const next = { ...(existing ? structuredClone(existing) : {}), ...structuredClone(op.data) };
        map.set(op.docId, next);
      } else if (op.type === 'increment') {
        if (!existing) throw new Error(`NOT_FOUND: ${op.collection}/${op.docId}`);
        const next = structuredClone(existing);
        next[op.field] = Number((Number(next[op.field] || 0) + op.delta).toFixed(2));
        if (op.collection === 'agents' && op.field === 'profit_balance') {
          commissionCreditCount += 1;
        }
        map.set(op.docId, next);
      } else if (op.type === 'upsert') {
        const next = { ...(existing ? structuredClone(existing) : {}), ...structuredClone(op.data) };
        map.set(op.docId, next);
      }
    }
  };

  const adminAdapter: AdminOrderStatusAdapter = {
    getDoc: async (collectionName, docId) => {
      const data = getDoc(collectionName, docId);
      return {
        exists: Boolean(data),
        id: docId,
        data: data || {},
      };
    },
    commitAtomic: async (ops) => {
      applyAtomicOps(ops);
    },
    withLock: async (_orderId, fn) => fn(),
  };

  return {
    collections,
    seed,
    getDoc,
    paystackAdapter,
    adminAdapter,
    getCommissionCreditCount: () => commissionCreditCount,
  };
}

let passed = 0;
async function runTest(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}

async function main() {
  // Test 1: Customer completes *170# USSD payment -> charge.success webhook confirms payment automatically
  await runTest('USSD *170# payment webhook confirms payment without auto-delivery or commission credit', async () => {
    const store = createMemoryStore();
    store.seed('agents', 'agent_1', { id: 'agent_1', profit_balance: 10.0 });
    store.seed('orders', 'ORD-USSD-001', {
      id: 'ORD-USSD-001',
      amount: 40.5,
      status: 'pending',
      paymentStatus: 'pending',
      paymentReference: 'ORD-USSD-001',
      paymentMethod: 'momo',
      agent_id: 'agent_1',
      agent_profit: 3.5,
      verifiedByBackend: false,
      profit_credited: false,
    });
    store.seed('agent_orders', 'ORD-USSD-001', {
      id: 'ORD-USSD-001',
      agent_id: 'agent_1',
      agent_profit: 3.5,
      amount: 40.5,
      status: 'pending',
      paymentStatus: 'pending',
      profit_credited: false,
    });

    const payload = {
      event: 'charge.success',
      data: {
        reference: 'ORD-USSD-001',
        status: 'success',
        amount: 4050,
        currency: 'GHS',
        paid_at: '2026-12-28T17:00:00.000Z',
        channel: 'mobile_money',
      },
    };
    const rawBody = JSON.stringify(payload);
    const sigCheck = verifyPaystackWebhookSignature(rawBody, signWebhook(rawBody), TEST_SECRET);
    assert.equal(sigCheck.valid, true);
    assert.equal(sigCheck.statusCode, 200);

    const res = await processPaystackWebhookEvent({
      payload,
      adapter: store.paystackAdapter,
      source: 'webhook',
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.outcome, 'confirmed');

    const ord = store.getDoc('orders', 'ORD-USSD-001')!;
    assert.equal(ord.status, 'paid');
    assert.equal(ord.paymentStatus, 'success');
    assert.equal(ord.verifiedByBackend, true);
    assert.equal(ord.verifiedByWebhook, true);
    assert.equal(ord.currency, 'GHS');
    assert.equal(ord.amountPaid, 40.5);
    assert.equal(ord.fulfillmentStatus, 'AWAITING_FULFILLMENT');
    assert.notEqual(ord.status, 'delivered');
    // Must NOT credit commission on payment confirmation
    assert.equal(store.getDoc('agents', 'agent_1')!.profit_balance, 10.0);
    assert.equal(store.getCommissionCreditCount(), 0);
    assert.equal(store.getDoc('agent_commissions', 'ORD-USSD-001'), null);
  });

  // Test 2: Customer closes browser before confirmation (server-only independent webhook)
  await runTest('Browser closed before confirmation still transitions pending -> paid/success independently', async () => {
    const store = createMemoryStore();
    store.seed('orders', 'ORD-CLOSED-002', {
      id: 'ORD-CLOSED-002',
      amount: 25.0,
      status: 'pending',
      paymentStatus: 'pending',
      paymentReference: 'REF-CLOSED-002',
      paymentMethod: 'Paystack',
      verifiedByBackend: false,
    });

    const res = await processPaystackWebhookEvent({
      payload: {
        event: 'charge.success',
        data: {
          reference: 'REF-CLOSED-002',
          status: 'success',
          amount: 2500,
          currency: 'GHS',
          paid_at: '2026-12-28T17:02:00.000Z',
        },
      },
      adapter: store.paystackAdapter,
      source: 'webhook',
    });

    assert.equal(res.outcome, 'confirmed');
    const ord = store.getDoc('orders', 'ORD-CLOSED-002')!;
    assert.equal(ord.status, 'paid');
    assert.equal(ord.paymentStatus, 'success');
    assert.equal(ord.verifiedByBackend, true);
    assert.equal(ord.verifiedPaymentReference, 'REF-CLOSED-002');
  });

  // Test 3: Customer loses connectivity & webhook is missed -> background reconciler confirms automatically
  await runTest('Missed webhook reconciled automatically while skipping Moolre, manual MoMo, and archived orders', async () => {
    const store = createMemoryStore();
    const now = Date.now();
    store.seed('orders', 'ORD-RECON-003', {
      id: 'ORD-RECON-003',
      amount: 15.75,
      status: 'pending',
      paymentStatus: 'pending',
      paymentReference: 'ORD-RECON-003',
      paymentMethod: 'Paystack',
      createdAtMs: now - 5 * 60_000,
    });
    store.seed('orders', 'ORD-MOOLRE-SKIP', {
      id: 'ORD-MOOLRE-SKIP',
      amount: 20,
      status: 'pending',
      paymentStatus: 'pending',
      payment_provider: 'moolre',
      paymentMethod: 'moolre',
      createdAtMs: now - 5 * 60_000,
    });
    store.seed('orders', 'ORD-MANUAL-SKIP', {
      id: 'ORD-MANUAL-SKIP',
      amount: 20,
      status: 'pending',
      paymentStatus: 'pending',
      paymentMethod: 'momo_direct',
      createdAtMs: now - 5 * 60_000,
    });
    store.seed('orders', 'ORD-ARCHIVED-SKIP', {
      id: 'ORD-ARCHIVED-SKIP',
      amount: 20,
      status: 'archived',
      archived: true,
      paymentStatus: 'pending',
      createdAtMs: now - 5 * 60_000,
    });

    const verifiedRefs: string[] = [];
    const summary = await reconcilePendingPaystackOrders({
      candidates: [
        store.getDoc('orders', 'ORD-RECON-003')!,
        store.getDoc('orders', 'ORD-MOOLRE-SKIP')!,
        store.getDoc('orders', 'ORD-MANUAL-SKIP')!,
        store.getDoc('orders', 'ORD-ARCHIVED-SKIP')!,
      ] as any[],
      nowMs: now,
      adapter: store.paystackAdapter,
      verifyTransaction: async (ref) => {
        verifiedRefs.push(ref);
        return {
          status: true,
          data: {
            reference: 'ORD-RECON-003',
            status: 'success',
            amount: 1575,
            currency: 'GHS',
            paid_at: '2026-12-28T17:05:00.000Z',
          },
        };
      },
    });

    assert.deepEqual(verifiedRefs, ['ORD-RECON-003']);
    assert.equal(summary.checked, 1);
    assert.equal(summary.confirmed, 1);
    assert.equal(summary.skipped, 3);
    assert.equal(summary.requiresReview, 0);

    const ord = store.getDoc('orders', 'ORD-RECON-003')!;
    assert.equal(ord.status, 'paid');
    assert.equal(ord.paymentStatus, 'success');
    assert.equal(ord.verifiedByBackend, true);
    assert.equal(ord.verifiedByReconciler, true);
    assert.equal(ord.currency, 'GHS');
  });

  // Test 4: Late payment confirmation after abandoned/failed/declined
  await runTest('Late charge.success upgrades abandoned/failed orders and flags declined orders safely', async () => {
    const store = createMemoryStore();
    store.seed('orders', 'ORD-LATE-004A', {
      id: 'ORD-LATE-004A',
      amount: 30.0,
      status: 'pending',
      paymentStatus: 'pending',
      paymentReference: 'ORD-LATE-004A',
    });

    const abandoned = await processPaystackWebhookEvent({
      payload: {
        event: 'charge.abandoned',
        data: { reference: 'ORD-LATE-004A', status: 'abandoned', amount: 3000, currency: 'GHS' },
      },
      adapter: store.paystackAdapter,
    });
    assert.equal(abandoned.outcome, 'kept_pending');
    assert.equal(store.getDoc('orders', 'ORD-LATE-004A')!.status, 'pending');

    const failed = await processPaystackWebhookEvent({
      payload: {
        event: 'charge.failed',
        data: { reference: 'ORD-LATE-004A', status: 'failed', gateway_response: 'Timed out' },
      },
      adapter: store.paystackAdapter,
    });
    assert.equal(failed.outcome, 'failed');

    // Late *170# approval finally succeeds
    const lateSuccess = await processPaystackWebhookEvent({
      payload: {
        event: 'charge.success',
        data: { reference: 'ORD-LATE-004A', status: 'success', amount: 3000, currency: 'GHS' },
      },
      adapter: store.paystackAdapter,
    });
    assert.equal(lateSuccess.outcome, 'confirmed');
    assert.equal(store.getDoc('orders', 'ORD-LATE-004A')!.status, 'paid');
    assert.equal(store.getDoc('orders', 'ORD-LATE-004A')!.paymentStatus, 'success');

    // Declined order paid late keeps status='declined' with review flag
    store.seed('orders', 'ORD-LATE-004B', {
      id: 'ORD-LATE-004B',
      amount: 12.0,
      status: 'declined',
      paymentStatus: 'pending',
      paymentReference: 'ORD-LATE-004B',
    });
    const declinedLate = await processPaystackWebhookEvent({
      payload: {
        event: 'charge.success',
        data: { reference: 'ORD-LATE-004B', status: 'success', amount: 1200, currency: 'GHS' },
      },
      adapter: store.paystackAdapter,
    });
    assert.equal(declinedLate.outcome, 'confirmed');
    const decOrd = store.getDoc('orders', 'ORD-LATE-004B')!;
    assert.equal(decOrd.status, 'declined');
    assert.equal(decOrd.paymentStatus, 'success');
    assert.equal(decOrd.paymentReviewRequired, true);
    assert.equal(decOrd.paymentReviewReason, 'paid_after_declined');
  });

  // Test 5: Duplicate payment notifications & delayed failure never downgrade
  await runTest('Duplicate webhooks and delayed failure events are idempotent and preserve fulfillment status', async () => {
    const store = createMemoryStore();
    store.seed('orders', 'ORD-DUP-005', {
      id: 'ORD-DUP-005',
      amount: 50.0,
      status: 'pending',
      paymentStatus: 'pending',
      paymentReference: 'ORD-DUP-005',
    });

    const eventPayload = {
      event: 'charge.success',
      data: { reference: 'ORD-DUP-005', status: 'success', amount: 5000, currency: 'GHS' },
    };
    const [r1, r2] = await Promise.all([
      processPaystackWebhookEvent({ payload: eventPayload, adapter: store.paystackAdapter }),
      processPaystackWebhookEvent({ payload: eventPayload, adapter: store.paystackAdapter }),
    ]);
    assert.equal(r1.statusCode, 200);
    assert.equal(r2.statusCode, 200);
    assert.ok(['confirmed', 'already_confirmed'].includes(r1.outcome));
    assert.ok(['confirmed', 'already_confirmed'].includes(r2.outcome));

    // Third duplicate after order enters processing must not revert status
    store.seed('orders', 'ORD-DUP-005', {
      ...store.getDoc('orders', 'ORD-DUP-005')!,
      status: 'processing',
      fulfillmentStatus: 'PROCESSING',
    });
    const r3 = await processPaystackWebhookEvent({
      payload: eventPayload,
      adapter: store.paystackAdapter,
      source: 'reconciler',
    });
    assert.equal(r3.outcome, 'already_confirmed');
    assert.equal(store.getDoc('orders', 'ORD-DUP-005')!.status, 'processing');

    // Delayed charge.failed must never downgrade a paid/processing order
    const delayedFail = await processPaystackWebhookEvent({
      payload: {
        event: 'charge.failed',
        data: { reference: 'ORD-DUP-005', status: 'failed' },
      },
      adapter: store.paystackAdapter,
    });
    assert.equal(delayedFail.outcome, 'ignored');
    assert.equal(store.getDoc('orders', 'ORD-DUP-005')!.status, 'processing');
    assert.equal(store.getDoc('orders', 'ORD-DUP-005')!.paymentStatus, 'success');
  });

  // Test 6: Incorrect payment amount, currency, or reference -> requires_review (HTTP 200), blocked by gate
  await runTest('Underpayment, 1-pesewa short, overpayment, wrong currency, and reference mismatch enter requires_review', async () => {
    const cases = [
      { id: 'ORD-BAD-010', expected: 40.5, paidPesewas: 10, currency: 'GHS', ref: 'ORD-BAD-010', code: 'underpaid' },
      { id: 'ORD-BAD-4049', expected: 40.5, paidPesewas: 4049, currency: 'GHS', ref: 'ORD-BAD-4049', code: 'underpaid' },
      { id: 'ORD-BAD-OVER', expected: 40.5, paidPesewas: 4500, currency: 'GHS', ref: 'ORD-BAD-OVER', code: 'overpaid' },
      { id: 'ORD-BAD-USD', expected: 40.5, paidPesewas: 4050, currency: 'USD', ref: 'ORD-BAD-USD', code: 'invalid_currency' },
    ];

    for (const c of cases) {
      const store = createMemoryStore();
      store.seed('orders', c.id, {
        id: c.id,
        amount: c.expected,
        status: 'pending',
        paymentStatus: 'pending',
        paymentReference: c.id,
        verifiedByBackend: false,
      });

      const res = await processPaystackWebhookEvent({
        payload: {
          event: 'charge.success',
          data: { reference: c.ref, status: 'success', amount: c.paidPesewas, currency: c.currency },
        },
        adapter: store.paystackAdapter,
      });

      assert.equal(res.statusCode, 200);
      assert.equal(res.outcome, 'requires_review');
      assert.equal(res.reviewReason, c.code);

      const ord = store.getDoc('orders', c.id)!;
      assert.equal(ord.status, 'requires_review');
      assert.equal(ord.paymentStatus, 'requires_review');
      assert.equal(ord.verifiedByBackend, false);
      assert.equal(ord.paymentReviewRequired, true);

      const gate = evaluateOrderPaymentGate(ord);
      assert.equal(gate.allowed, false);
      assert.equal(gate.badge, 'REQUIRES REVIEW');
    }

    // Direct reference mismatch validation check
    const refCheck = validatePaystackChargeForOrder(
      'ORD-REAL-1',
      { id: 'ORD-REAL-1', amount: 40.5, paymentReference: 'ORD-REAL-1' },
      { amount: 4050, currency: 'GHS', status: 'success' },
      'ORD-OTHER-2'
    );
    assert.equal(refCheck.ok, false);
    if (!refCheck.ok) {
      assert.equal(refCheck.reasonCode, 'reference_mismatch');
    }
  });

  // Test 7: Payment remains pending across pending/ongoing/abandoned and network errors
  await runTest('Pending/ongoing/abandoned events and reconciler network timeouts keep orders Pending', async () => {
    const store = createMemoryStore();
    const now = Date.now();
    store.seed('orders', 'ORD-PEND-007', {
      id: 'ORD-PEND-007',
      amount: 18.0,
      status: 'pending',
      paymentStatus: 'pending',
      paymentReference: 'ORD-PEND-007',
      createdAtMs: now - 60_000,
    });

    for (const evt of ['charge.pending', 'charge.ongoing', 'charge.abandoned']) {
      const res = await processPaystackWebhookEvent({
        payload: { event: evt, data: { reference: 'ORD-PEND-007', status: evt.split('.')[1] } },
        adapter: store.paystackAdapter,
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.outcome, 'kept_pending');
    }

    const rPending = await reconcilePendingPaystackOrders({
      candidates: [store.getDoc('orders', 'ORD-PEND-007')!] as any[],
      nowMs: now,
      adapter: store.paystackAdapter,
      verifyTransaction: async () => ({ status: true, data: { reference: 'ORD-PEND-007', status: 'pending' } }),
    });
    assert.equal(rPending.stillPending, 1);
    assert.equal(rPending.confirmed, 0);

    const rTimeout = await reconcilePendingPaystackOrders({
      candidates: [store.getDoc('orders', 'ORD-PEND-007')!] as any[],
      nowMs: now,
      adapter: store.paystackAdapter,
      verifyTransaction: async () => {
        throw new Error('ETIMEDOUT');
      },
    });
    assert.equal(rTimeout.errors, 1);
    assert.equal(rTimeout.stillPending, 1);

    const ord = store.getDoc('orders', 'ORD-PEND-007')!;
    assert.equal(ord.status, 'pending');
    assert.equal(ord.paymentStatus, 'pending');
  });

  // Test 8: Missing / invalid webhook signature rejected
  await runTest('Missing or invalid Paystack webhook signature is rejected', () => {
    const body = JSON.stringify({ event: 'charge.success', data: { reference: 'ORD-1' } });
    const missing = verifyPaystackWebhookSignature(body, undefined, TEST_SECRET);
    assert.equal(missing.valid, false);
    assert.equal(missing.statusCode, 400);

    const wrong = verifyPaystackWebhookSignature(body, 'deadbeef', TEST_SECRET);
    assert.equal(wrong.valid, false);
    assert.equal(wrong.statusCode, 401);

    const tampered = verifyPaystackWebhookSignature(body + ' ', signWebhook(body), TEST_SECRET);
    assert.equal(tampered.valid, false);
    assert.equal(tampered.statusCode, 401);
  });

  // Test 9: Webhook-confirmed order passes Phase 1 gate & credits commission ONLY on admin delivery
  await runTest('Webhook-confirmed order passes payment gate and credits agent commission only after delivery', async () => {
    const store = createMemoryStore();
    store.seed('agents', 'agent_9', { id: 'agent_9', profit_balance: 5.0 });
    store.seed('orders', 'ORD-LIFE-009', {
      id: 'ORD-LIFE-009',
      amount: 40.5,
      status: 'pending',
      paymentStatus: 'pending',
      paymentReference: 'ORD-LIFE-009',
      agent_id: 'agent_9',
      agent_profit: 4.25,
      profit_credited: false,
      verifiedByBackend: false,
    });
    store.seed('agent_orders', 'ORD-LIFE-009', {
      id: 'ORD-LIFE-009',
      agent_id: 'agent_9',
      agent_profit: 4.25,
      amount: 40.5,
      status: 'pending',
      paymentStatus: 'pending',
      profit_credited: false,
    });

    await processPaystackWebhookEvent({
      payload: {
        event: 'charge.success',
        data: { reference: 'ORD-LIFE-009', status: 'success', amount: 4050, currency: 'GHS' },
      },
      adapter: store.paystackAdapter,
      source: 'webhook',
    });

    // Gate must now allow admin acceptance/delivery
    const paidOrder = store.getDoc('orders', 'ORD-LIFE-009')!;
    const gate = evaluateOrderPaymentGate(paidOrder);
    assert.equal(gate.allowed, true);
    assert.equal(store.getDoc('agents', 'agent_9')!.profit_balance, 5.0);

    // Admin marks processing -> still no commission
    const procRes = await executeAdminOrderStatusUpdate({
      orderId: 'ORD-LIFE-009',
      requestedStatus: 'processing',
      adminEmail: 'admin@test.local',
      adminUid: 'admin_1',
      idToken: 'simulated-token',
      allowedStatuses: ALLOWED_STATUSES,
      fulfillmentStatusMap: FULFILLMENT_MAP,
      adapter: store.adminAdapter,
    });
    assert.equal(procRes.statusCode, 200);
    assert.equal(store.getDoc('agents', 'agent_9')!.profit_balance, 5.0);

    // Admin marks delivered -> atomic commission credited exactly once
    const delRes = await executeAdminOrderStatusUpdate({
      orderId: 'ORD-LIFE-009',
      requestedStatus: 'delivered',
      adminEmail: 'admin@test.local',
      adminUid: 'admin_1',
      idToken: 'simulated-token',
      allowedStatuses: ALLOWED_STATUSES,
      fulfillmentStatusMap: FULFILLMENT_MAP,
      adapter: store.adminAdapter,
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(store.getDoc('agents', 'agent_9')!.profit_balance, 9.25);
    assert.equal(store.getCommissionCreditCount(), 1);
    assert.ok(store.getDoc('agent_commissions', 'ORD-LIFE-009'));
  });

  console.log(`\nALL ${passed} PAYSTACK AUTO-CONFIRM TESTS PASSED.`);
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
