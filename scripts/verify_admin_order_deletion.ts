import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  PENDING_DELETION_WAIT_MS,
  evaluateOrderDeletionEligibility,
  hasFinancialOrCommissionRecords,
  type OrderAuditEntry,
} from '../src/lib/orderArchive';
import {
  executeAdminOrderDeletion,
  type OrderDeletionAdapter,
  type OrderDocSnapshot,
} from '../src/server/orderDeletion';
import {
  processPaystackWebhookEvent,
  reconcilePendingPaystackOrders,
  type PaystackAutoConfirmAdapter,
} from '../src/server/paystackAutoConfirm';

type StoreMap = Map<string, Record<string, any>>;

interface TestResult {
  name: string;
  status: 'PASS' | 'FAIL';
  evidence: string;
}

const results: TestResult[] = [];

async function runTest(name: string, fn: () => Promise<string> | string) {
  try {
    const evidence = await fn();
    results.push({ name, status: 'PASS', evidence });
    console.log(`PASS | ${name} — ${evidence}`);
  } catch (err: any) {
    const msg = err?.message || String(err);
    results.push({ name, status: 'FAIL', evidence: msg });
    console.error(`FAIL | ${name} — ${msg}`);
  }
}

function createHarness(initial: {
  orders?: Record<string, Record<string, any>>;
  agent_orders?: Record<string, Record<string, any>>;
  agent_commissions?: Record<string, Record<string, any>>;
  agents?: Record<string, Record<string, any>>;
  users?: Record<string, Record<string, any>>;
  deleted_orders?: Record<string, Record<string, any>>;
  unmatched_payments?: Record<string, Record<string, any>>;
}) {
  const orders: StoreMap = new Map(Object.entries(initial.orders || {}));
  const agentOrders: StoreMap = new Map(Object.entries(initial.agent_orders || {}));
  const commissions: StoreMap = new Map(Object.entries(initial.agent_commissions || {}));
  const agents: StoreMap = new Map(Object.entries(initial.agents || {}));
  const users: StoreMap = new Map(Object.entries(initial.users || {}));
  const durableTombstones: StoreMap = new Map(Object.entries(initial.deleted_orders || {}));
  const unmatchedPayments: StoreMap = new Map(Object.entries(initial.unmatched_payments || {}));
  const localTombstones = new Map<string, OrderAuditEntry>();
  const ledger = new Map<string, { id: string; orderData: any; agentOrderData?: any; savedAtMs: number }>();
  const verifiedPayments = new Map<string, any>();
  const locks = new Map<string, Promise<void>>();
  const deleteCalls: Array<{ col: string; id: string }> = [];
  const referralCredits: string[] = [];

  for (const [id, data] of orders.entries()) {
    ledger.set(id, {
      id,
      orderData: { ...data },
      ...(agentOrders.has(id) ? { agentOrderData: { ...agentOrders.get(id) } } : {}),
      savedAtMs: Date.now(),
    });
  }

  const getStore = (col: 'orders' | 'agent_orders') => (col === 'orders' ? orders : agentOrders);

  const isDurableTombstoned = async (keys: string[]) => {
    const clean = Array.from(new Set(keys.map((k) => String(k || '').trim()).filter(Boolean)));
    for (const k of clean) {
      if (durableTombstones.has(k)) return true;
    }
    for (const doc of durableTombstones.values()) {
      const tKeys: string[] = Array.isArray(doc.tombstoneKeys) ? doc.tombstoneKeys : [];
      if (clean.some((k) => tKeys.includes(k))) return true;
    }
    return false;
  };

  const deletionAdapter: OrderDeletionAdapter = {
    getDoc: async (col, docId): Promise<OrderDocSnapshot> => {
      const data = getStore(col).get(docId);
      return data ? { exists: true, id: docId, data: { ...data } } : { exists: false, id: docId, data: {} };
    },
    findOrderDocByField: async (fieldName, value) => {
      for (const [id, data] of orders.entries()) {
        if (String(data?.[fieldName] || '').trim() === value) {
          return { exists: true, id, data: { ...data } };
        }
      }
      return null;
    },
    findAgentOrderDocByField: async (fieldName, value) => {
      for (const [id, data] of agentOrders.entries()) {
        if (String(data?.[fieldName] || '').trim() === value) {
          return { exists: true, id, data: { ...data } };
        }
      }
      return null;
    },
    hasCommissionLedger: async (orderId) => commissions.has(orderId),
    patchDoc: async (col, docId, updates) => {
      const store = getStore(col);
      const cur = store.get(docId);
      if (!cur) throw new Error(`NOT_FOUND: ${col}/${docId}`);
      store.set(docId, { ...cur, ...updates });
    },
    deleteDoc: async (col, docId) => {
      deleteCalls.push({ col, id: docId });
      getStore(col).delete(docId);
    },
    verifyDocDeleted: async (col, docId) => !getStore(col).has(docId),
    isTombstoned: (orderId) => localTombstones.has(orderId),
    isDurableTombstoned,
    writeDurableTombstone: async (primaryDocId, keys, entry) => {
      durableTombstones.set(primaryDocId, {
        orderId: entry.orderId,
        firestoreDocId: primaryDocId,
        tombstoneKeys: Array.from(new Set(keys)),
        actorEmail: entry.actorEmail,
        actorUid: entry.actorUid,
        deletedAtIso: entry.timestampIso,
        reason: entry.reason,
        previousStatus: entry.previousStatus,
        previousPaymentStatus: entry.previousPaymentStatus,
      });
    },
    recordTombstone: (keys, entry) => {
      for (const k of keys) {
        localTombstones.set(k, entry);
        ledger.delete(k);
        verifiedPayments.delete(k);
      }
    },
    withLock: async <T>(orderId: string, fn: () => Promise<T>): Promise<T> => {
      const prev = locks.get(orderId) || Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((r) => {
        release = r;
      });
      locks.set(orderId, prev.then(() => current));
      await prev;
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };

  const paystackAdapter: PaystackAutoConfirmAdapter = {
    resolveOrder: async (ref) => {
      if (orders.has(ref)) return { docId: ref, data: { ...orders.get(ref) } };
      for (const [id, data] of orders.entries()) {
        if (
          String(data?.paymentReference || '').trim() === ref ||
          String(data?.paystackReference || '').trim() === ref
        ) {
          return { docId: id, data: { ...data } };
        }
      }
      return { docId: ref, data: null };
    },
    isDeletedOrder: async (keys) => {
      if (keys.some((k) => localTombstones.has(k))) return true;
      return isDurableTombstoned(keys);
    },
    recordUnmatchedPayment: async (params) => {
      const docId = params.reference;
      if (unmatchedPayments.has(docId)) return; // Idempotent for duplicate notifications
      unmatchedPayments.set(docId, {
        id: docId,
        orderId: params.orderId,
        paymentReference: params.reference,
        amountPaid: params.amountPaidGhs,
        paidPesewas: params.paidPesewas,
        currency: params.currency,
        paymentTimestamp: params.paymentTimestamp,
        customerEmail: params.gatewayData?.customer?.email || '',
        customerPhone: params.gatewayData?.metadata?.phone || '',
        source: params.source,
        reason: params.reason,
        status: 'requires_review',
      });
    },
    markPaymentSuccess: async (orderId, payload) => {
      const cur = orders.get(orderId) || {};
      orders.set(orderId, { ...cur, ...payload });
    },
    markRequiresReview: async (orderId, payload) => {
      const cur = orders.get(orderId) || {};
      orders.set(orderId, { ...cur, ...payload });
    },
    markPaymentFailed: async (orderId, reason) => {
      const cur = orders.get(orderId) || {};
      orders.set(orderId, { ...cur, paymentStatus: 'failed', failureReason: reason });
    },
    creditReferralIfEligible: async (orderId) => {
      referralCredits.push(orderId);
    },
  };

  function simulateBackendRestart() {
    localTombstones.clear();
    ledger.clear();
    verifiedPayments.clear();
  }

  return {
    orders,
    agentOrders,
    commissions,
    agents,
    users,
    durableTombstones,
    unmatchedPayments,
    localTombstones,
    ledger,
    verifiedPayments,
    deleteCalls,
    referralCredits,
    deletionAdapter,
    paystackAdapter,
    simulateBackendRestart,
  };
}

const ADMIN_EMAIL = 'jeffreybonneya@gmail.com';
const ADMIN_UID = 'admin_uid_test';
const NOW_MS = Date.parse('2026-12-28T10:00:00.000Z');
const NOW_ISO = new Date(NOW_MS).toISOString();
const HOURS = 60 * 60 * 1000;

async function main() {
  await runTest('Permanent deletion of eligible failed order removes main & agent_orders + writes durable tombstone', async () => {
    const h = createHarness({
      orders: {
        ord_at_1gb: {
          id: 'ord_at_1gb',
          network: 'AirtelTigo',
          bundle: '1GB',
          amount: 5.0,
          paymentMethod: 'Paystack',
          status: 'pending',
          paymentStatus: 'failed',
          paymentReference: 'ord_at_1gb',
          userId: 'cust_1',
          createdAt: new Date(NOW_MS - 2 * HOURS).toISOString(),
        },
      },
      agent_orders: {
        ord_at_1gb: {
          id: 'ord_at_1gb',
          status: 'pending',
          paymentStatus: 'failed',
        },
      },
      users: { cust_1: { walletBalance: 50 } },
    });

    const res = await executeAdminOrderDeletion({
      requestedOrderId: 'ord_at_1gb',
      adminEmail: ADMIN_EMAIL,
      adminUid: ADMIN_UID,
      nowIso: NOW_ISO,
      nowMs: NOW_MS,
      adapter: h.deletionAdapter,
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.confirmed, true);
    assert.equal(res.body.deleted, true);
    assert.equal(res.body.action, 'deleted');
    assert.equal(h.orders.has('ord_at_1gb'), false);
    assert.equal(h.agentOrders.has('ord_at_1gb'), false);
    assert.equal(h.durableTombstones.has('ord_at_1gb'), true);
    assert.equal(h.users.get('cust_1')?.walletBalance, 50);
    return 'deleted from orders & agent_orders, durable tombstone created, balance intact';
  });

  await runTest('Pending and abandoned orders enforce strict 48-hour waiting period (and missing timestamp blocks)', async () => {
    const h = createHarness({
      orders: {
        ord_pend_fresh: {
          id: 'ord_pend_fresh',
          status: 'pending',
          paymentStatus: 'pending',
          amount: 10,
          createdAt: new Date(NOW_MS - 12 * HOURS).toISOString(),
        },
        ord_pend_47h: {
          id: 'ord_pend_47h',
          status: 'pending',
          paymentStatus: 'pending',
          amount: 10,
          createdAt: new Date(NOW_MS - 47 * HOURS).toISOString(),
        },
        ord_abandoned_10h: {
          id: 'ord_abandoned_10h',
          status: 'abandoned',
          paymentStatus: 'abandoned',
          amount: 10,
          createdAt: new Date(NOW_MS - 10 * HOURS).toISOString(),
        },
        ord_missing_ts: {
          id: 'ord_missing_ts',
          status: 'pending',
          paymentStatus: 'pending',
          amount: 10,
        },
        ord_pend_49h: {
          id: 'ord_pend_49h',
          status: 'pending',
          paymentStatus: 'pending',
          amount: 10,
          createdAt: new Date(NOW_MS - 49 * HOURS).toISOString(),
        },
        ord_abandoned_50h: {
          id: 'ord_abandoned_50h',
          status: 'abandoned',
          paymentStatus: 'abandoned',
          amount: 10,
          createdAt: new Date(NOW_MS - 50 * HOURS).toISOString(),
        },
      },
    });

    assert.equal(PENDING_DELETION_WAIT_MS, 48 * 60 * 60 * 1000);

    for (const [id, expectedWait] of [
      ['ord_pend_fresh', 36],
      ['ord_pend_47h', 1],
      ['ord_abandoned_10h', 38],
      ['ord_missing_ts', 48],
    ] as const) {
      const r = await executeAdminOrderDeletion({
        requestedOrderId: id,
        adminEmail: ADMIN_EMAIL,
        adminUid: ADMIN_UID,
        nowIso: NOW_ISO,
        nowMs: NOW_MS,
        adapter: h.deletionAdapter,
      });
      assert.equal(r.statusCode, 409, `${id} must be blocked with 409`);
      assert.equal(r.body.blocked, true);
      assert.equal(r.body.code, 'WAITING_PERIOD_ACTIVE');
      assert.equal(r.body.remainingWaitHours, expectedWait);
      assert.equal(h.orders.has(id), true, `${id} must remain in Firestore`);
    }

    for (const id of ['ord_pend_49h', 'ord_abandoned_50h']) {
      const r = await executeAdminOrderDeletion({
        requestedOrderId: id,
        adminEmail: ADMIN_EMAIL,
        adminUid: ADMIN_UID,
        nowIso: NOW_ISO,
        nowMs: NOW_MS,
        adapter: h.deletionAdapter,
      });
      assert.equal(r.statusCode, 200, `${id} >48h must delete`);
      assert.equal(r.body.deleted, true);
      assert.equal(h.orders.has(id), false);
    }

    return '4 fresh/missing-timestamp orders blocked (409 + remainingWaitHours); 2 expired (>48h) deleted';
  });

  await runTest('Cancelled unpaid order is eligible immediately; cancelled paid order is blocked', async () => {
    const h = createHarness({
      orders: {
        ord_cancel_unpaid: {
          id: 'ord_cancel_unpaid',
          status: 'cancelled',
          paymentStatus: 'pending',
          amount: 12,
          createdAt: new Date(NOW_MS - 10 * 60 * 1000).toISOString(),
        },
        ord_cancel_paid: {
          id: 'ord_cancel_paid',
          status: 'cancelled',
          paymentStatus: 'success',
          amount: 12,
          amountPaid: 12,
          verifiedByBackend: true,
        },
      },
    });

    const unpaid = await executeAdminOrderDeletion({
      requestedOrderId: 'ord_cancel_unpaid',
      adminEmail: ADMIN_EMAIL,
      adminUid: ADMIN_UID,
      nowIso: NOW_ISO,
      nowMs: NOW_MS,
      adapter: h.deletionAdapter,
    });
    assert.equal(unpaid.statusCode, 200);
    assert.equal(unpaid.body.deleted, true);

    const paid = await executeAdminOrderDeletion({
      requestedOrderId: 'ord_cancel_paid',
      adminEmail: ADMIN_EMAIL,
      adminUid: ADMIN_UID,
      nowIso: NOW_ISO,
      nowMs: NOW_MS,
      adapter: h.deletionAdapter,
    });
    assert.equal(paid.statusCode, 409);
    assert.equal(paid.body.blocked, true);
    assert.equal(paid.body.code, 'PROTECTED_PAID');
    assert.equal(h.orders.has('ord_cancel_paid'), true);

    return 'unpaid cancelled deleted immediately; paid cancelled blocked with 409 PROTECTED_PAID';
  });

  await runTest('All protected order classes return 409 and preserve docs, commissions, and balances', async () => {
    const protectedCases: Array<{ id: string; code: string; data: Record<string, any> }> = [
      { id: 'p_paid', code: 'PROTECTED_PAID', data: { status: 'paid', paymentStatus: 'success', amountPaid: 20, verifiedByBackend: true } },
      { id: 'p_deliv', code: 'PROTECTED_DELIVERED', data: { status: 'delivered', paymentStatus: 'success', amountPaid: 20 } },
      { id: 'p_proc', code: 'PROTECTED_PROCESSING', data: { status: 'processing', paymentStatus: 'pending', amount: 20 } },
      { id: 'p_accept', code: 'PROTECTED_PROCESSING', data: { status: 'accepted', paymentStatus: 'pending', amount: 20 } },
      { id: 'p_review', code: 'PROTECTED_REQUIRES_REVIEW', data: { status: 'requires_review', paymentStatus: 'requires_review', amount: 20 } },
      { id: 'p_comm_flag', code: 'PROTECTED_COMMISSION', data: { status: 'delivered', paymentStatus: 'success', profit_credited: true } },
      { id: 'p_comm_ledger', code: 'PROTECTED_COMMISSION', data: { status: 'failed', paymentStatus: 'failed' } },
      { id: 'p_amt_paid', code: 'PROTECTED_PAID', data: { status: 'failed', paymentStatus: 'failed', amountPaid: 5 } },
      { id: 'p_verified', code: 'PROTECTED_PAID', data: { status: 'failed', paymentStatus: 'failed', verifiedByBackend: true } },
      { id: 'p_momo_sent', code: 'PROTECTED_PAYMENT_RECORD', data: { status: 'pending', paymentStatus: 'pending', momoSentClicked: true } },
    ];

    const h = createHarness({
      orders: Object.fromEntries(protectedCases.map((c) => [c.id, { id: c.id, ...c.data }])),
      agent_commissions: { p_comm_ledger: { orderId: 'p_comm_ledger', amount: 3.5 } },
      agents: { ag_1: { profit_balance: 100 } },
    });

    for (const c of protectedCases) {
      const r = await executeAdminOrderDeletion({
        requestedOrderId: c.id,
        adminEmail: ADMIN_EMAIL,
        adminUid: ADMIN_UID,
        nowIso: NOW_ISO,
        nowMs: NOW_MS,
        adapter: h.deletionAdapter,
      });
      assert.equal(r.statusCode, 409, `${c.id} must return 409`);
      assert.equal(r.body.blocked, true);
      assert.equal(r.body.code, c.code, `${c.id} expected ${c.code}, got ${r.body.code}`);
      assert.equal(h.orders.has(c.id), true);
    }

    assert.equal(h.commissions.has('p_comm_ledger'), true);
    assert.equal(h.agents.get('ag_1')?.profit_balance, 100);
    assert.equal(h.deleteCalls.length, 0);
    return `all ${protectedCases.length} protected scenarios blocked with 409; 0 deletes; commission & balance intact`;
  });

  await runTest('Doc ID and paymentReference / paystackReference mismatch resolves both orders & agent_orders', async () => {
    const h = createHarness({
      orders: {
        REAL_ORDER_DOC_1: {
          id: 'LOGICAL_ORD_77',
          paymentReference: 'PSTK_REF_77',
          paystackReference: 'PSTK_ALT_77',
          status: 'failed',
          paymentStatus: 'failed',
          amount: 5,
        },
      },
      agent_orders: {
        REAL_AGENT_DOC_99: {
          id: 'AGENT_ROW_99',
          paymentReference: 'PSTK_REF_77',
          status: 'failed',
          paymentStatus: 'failed',
        },
      },
    });

    const res = await executeAdminOrderDeletion({
      requestedOrderId: 'PSTK_ALT_77',
      adminEmail: ADMIN_EMAIL,
      adminUid: ADMIN_UID,
      nowIso: NOW_ISO,
      nowMs: NOW_MS,
      adapter: h.deletionAdapter,
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.firestoreDocId, 'REAL_ORDER_DOC_1');
    assert.equal(res.body.agentOrderDocId, 'REAL_AGENT_DOC_99');
    assert.equal(h.orders.has('REAL_ORDER_DOC_1'), false);
    assert.equal(h.agentOrders.has('REAL_AGENT_DOC_99'), false);
    assert.equal(await h.deletionAdapter.isDurableTombstoned!(['PSTK_REF_77']), true);
    assert.equal(await h.deletionAdapter.isDurableTombstoned!(['PSTK_ALT_77']), true);
    assert.equal(await h.deletionAdapter.isDurableTombstoned!(['LOGICAL_ORD_77']), true);
    return 'resolved REAL_ORDER_DOC_1 & REAL_AGENT_DOC_99 via reference; all alias keys durably tombstoned';
  });

  await runTest('Durable tombstone survives backend restart and blocks re-delete / webhook / reconciler resurrection', async () => {
    const h = createHarness({
      orders: {
        ord_restart_1: {
          id: 'ord_restart_1',
          paymentReference: 'PSTK_RESTART_1',
          status: 'cancelled',
          paymentStatus: 'failed',
          amount: 15,
        },
      },
    });

    const del = await executeAdminOrderDeletion({
      requestedOrderId: 'ord_restart_1',
      adminEmail: ADMIN_EMAIL,
      adminUid: ADMIN_UID,
      nowIso: NOW_ISO,
      nowMs: NOW_MS,
      adapter: h.deletionAdapter,
    });
    assert.equal(del.statusCode, 200);

    // Simulate full backend restart (all RAM maps cleared)
    h.simulateBackendRestart();
    assert.equal(h.localTombstones.size, 0);

    // Re-calling delete returns already_deleted without recreating or erroring
    const retry = await executeAdminOrderDeletion({
      requestedOrderId: 'PSTK_RESTART_1',
      adminEmail: ADMIN_EMAIL,
      adminUid: ADMIN_UID,
      nowIso: NOW_ISO,
      nowMs: NOW_MS,
      adapter: h.deletionAdapter,
    });
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.body.action, 'already_deleted');

    // Reconciler skips tombstoned candidate after restart
    let verifyCalled = 0;
    const summary = await reconcilePendingPaystackOrders({
      candidates: [{ id: 'ord_restart_1', paymentReference: 'PSTK_RESTART_1', status: 'pending', paymentStatus: 'pending', createdAtMs: NOW_MS - HOURS }],
      verifyTransaction: async () => {
        verifyCalled += 1;
        return { status: true, data: { status: 'success', reference: 'PSTK_RESTART_1', amount: 1500, currency: 'GHS' } };
      },
      adapter: h.paystackAdapter,
      nowMs: NOW_MS,
    });
    assert.equal(summary.skipped, 1);
    assert.equal(summary.checked, 0);
    assert.equal(verifyCalled, 0);
    assert.equal(h.orders.has('ord_restart_1'), false);

    return 'tombstone survived RAM wipe; retry=already_deleted; reconciler skipped without calling Paystack';
  });

  await runTest('Delayed Paystack charge.success on deleted order records unmatched_payments (no resurrection, idempotent)', async () => {
    const h = createHarness({
      orders: {
        ord_late_1: {
          id: 'ord_late_1',
          paymentReference: 'PSTK_LATE_1',
          status: 'pending',
          paymentStatus: 'pending',
          amount: 25,
          createdAt: new Date(NOW_MS - 50 * HOURS).toISOString(),
        },
      },
    });

    const delLate = await executeAdminOrderDeletion({
      requestedOrderId: 'ord_late_1',
      adminEmail: ADMIN_EMAIL,
      adminUid: ADMIN_UID,
      nowIso: NOW_ISO,
      nowMs: NOW_MS,
      adapter: h.deletionAdapter,
    });
    assert.equal(delLate.statusCode, 200, 'Eligible >48h pending order with checkout paymentReference must delete');
    assert.equal(delLate.body.deleted, true);

    h.simulateBackendRestart();

    const webhookPayload = {
      event: 'charge.success',
      data: {
        reference: 'PSTK_LATE_1',
        status: 'success',
        amount: 2500,
        currency: 'GHS',
        paid_at: NOW_ISO,
        customer: { email: 'buyer@example.com' },
        metadata: { phone: '0241234567' },
      },
    };

    // First delayed webhook
    const w1 = await processPaystackWebhookEvent({
      payload: webhookPayload,
      adapter: h.paystackAdapter,
      source: 'webhook',
    });
    // Duplicate delayed webhook
    const w2 = await processPaystackWebhookEvent({
      payload: webhookPayload,
      adapter: h.paystackAdapter,
      source: 'webhook',
    });

    assert.equal(w1.statusCode, 200);
    assert.equal(w1.outcome, 'unmatched_deleted_order');
    assert.equal(w2.statusCode, 200);
    assert.equal(w2.outcome, 'unmatched_deleted_order');
    assert.equal(h.orders.has('ord_late_1'), false, 'Deleted order MUST NOT be recreated');
    assert.equal(h.referralCredits.length, 0, 'Must NOT credit referral');
    assert.equal(h.unmatchedPayments.size, 1, 'Duplicate webhook must not create duplicate review records');

    const unmatched = h.unmatchedPayments.get('PSTK_LATE_1')!;
    assert.equal(unmatched.amountPaid, 25);
    assert.equal(unmatched.currency, 'GHS');
    assert.equal(unmatched.reason, 'paid_after_deleted');
    assert.equal(unmatched.status, 'requires_review');
    assert.equal(unmatched.customerEmail, 'buyer@example.com');

    return 'both webhooks returned 200 unmatched_deleted_order; 1 unmatched_payments doc; 0 order/referral created';
  });

  await runTest('Firestore deletion failure or unconfirmed delete fails loudly without local tombstone', async () => {
    const h = createHarness({
      orders: {
        ord_fail_del: {
          id: 'ord_fail_del',
          status: 'failed',
          paymentStatus: 'failed',
        },
        ord_unconfirmed: {
          id: 'ord_unconfirmed',
          status: 'failed',
          paymentStatus: 'failed',
        },
      },
    });

    const throwingAdapter: OrderDeletionAdapter = {
      ...h.deletionAdapter,
      deleteDoc: async () => {
        throw new Error('Simulated Firestore write failure');
      },
    };
    await assert.rejects(
      () =>
        executeAdminOrderDeletion({
          requestedOrderId: 'ord_fail_del',
          adminEmail: ADMIN_EMAIL,
          adminUid: ADMIN_UID,
          nowIso: NOW_ISO,
          nowMs: NOW_MS,
          adapter: throwingAdapter,
        }),
      /Simulated Firestore write failure/
    );
    assert.equal(h.orders.has('ord_fail_del'), true);
    assert.equal(h.localTombstones.has('ord_fail_del'), false);

    const unconfirmedAdapter: OrderDeletionAdapter = {
      ...h.deletionAdapter,
      verifyDocDeleted: async () => false,
    };
    await assert.rejects(
      () =>
        executeAdminOrderDeletion({
          requestedOrderId: 'ord_unconfirmed',
          adminEmail: ADMIN_EMAIL,
          adminUid: ADMIN_UID,
          nowIso: NOW_ISO,
          nowMs: NOW_MS,
          adapter: unconfirmedAdapter,
        }),
      /could not be confirmed deleted/
    );
    assert.equal(h.localTombstones.has('ord_unconfirmed'), false);

    return 'write error & verifyDocDeleted=false both threw without recording local tombstone';
  });

  await runTest('Static code integrity checks: missingOrders removed, in-app dialog copy, case-insensitive Paystack check, firestore rules', async () => {
    const serverSrc = fs.readFileSync('server.ts', 'utf8');
    const adminSrc = fs.readFileSync('src/components/AdminDashboard.tsx', 'utf8');
    const rulesSrc = fs.readFileSync('firestore.rules', 'utf8');

    // server.ts checks
    assert.ok(serverSrc.includes('missingOrders: []'), 'sync-payments must always return missingOrders: []');
    assert.ok(serverSrc.includes("normalizedPaymentMethod === 'paystack' ? orderId : generatedRef"), 'case-insensitive paystack check required');
    assert.ok(serverSrc.includes('isOrderTombstonedDurable'));
    assert.ok(serverSrc.includes('writeDurableDeletedOrderTombstone'));
    assert.ok(serverSrc.includes('recordUnmatchedDeletedOrderPayment'));
    assert.ok(serverSrc.includes("code: 'ORDER_DELETED_PAYMENT_REVIEW'"));
    assert.ok(serverSrc.includes('ORDER_DELETED_PAYMENT_REVIEW') && !serverSrc.includes('const missingOrders: any[] = []'));

    // AdminDashboard.tsx checks
    assert.ok(!adminSrc.includes('setDoc(\n          doc(db, "orders", m.orderId)'), 'AdminDashboard must NOT recreate missingOrders');
    assert.ok(!adminSrc.includes('data.missingOrders'), 'AdminDashboard must NOT consume data.missingOrders');
    assert.ok(!adminSrc.includes('deleteDoc(doc(db, "orders"'), 'AdminDashboard must NOT hard-delete orders client-side');
    assert.ok(adminSrc.includes('Permanently delete this order?'), 'Exact confirmation modal title required');
    assert.ok(
      adminSrc.includes('This action cannot be undone. The eligible order will be permanently removed from the database.'),
      'Exact confirmation modal body required'
    );
    assert.ok(!adminSrc.includes('window.confirm(\n      `Royal Command: Remove this'), 'Old window.confirm must be replaced with in-app modal');
    assert.ok(adminSrc.includes('Unmatched Payments Requiring Review'), 'Admin unmatched payments review panel required');

    // firestore.rules checks
    assert.ok(rulesSrc.includes('match /deleted_orders/{orderId}'));
    assert.ok(rulesSrc.includes('match /unmatched_payments/{paymentId}'));

    // Helper sanity check
    assert.equal(evaluateOrderDeletionEligibility(null, null).code, 'ALREADY_DELETED');
    assert.equal(hasFinancialOrCommissionRecords({ id: 'a', status: 'pending', paymentReference: 'a' }, null, 'a'), false);
    assert.equal(hasFinancialOrCommissionRecords({ id: 'a', status: 'requires_review' }, null, 'a'), true);

    return 'all static guards in server.ts, AdminDashboard.tsx, and firestore.rules verified';
  });

  const failed = results.filter((r) => r.status === 'FAIL').length;
  console.log(`\nSummary: ${results.length - failed}/${results.length} PASS, ${failed} FAIL`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
