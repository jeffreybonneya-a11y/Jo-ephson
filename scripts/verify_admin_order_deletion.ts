import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  isOrderArchivedOrDeleted,
  hasFinancialOrCommissionRecords,
  type OrderAuditEntry,
} from '../src/lib/orderArchive';
import {
  executeAdminOrderDeletion,
  type OrderDeletionAdapter,
  type OrderDocSnapshot,
} from '../src/server/orderDeletion';
import { isOrderSuccessfullyPaid } from '../src/lib/orderDeduplication';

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

function createInMemoryHarness(initial: {
  orders?: Record<string, Record<string, any>>;
  agent_orders?: Record<string, Record<string, any>>;
  agents?: Record<string, Record<string, any>>;
  users?: Record<string, Record<string, any>>;
}) {
  const orders: StoreMap = new Map(Object.entries(initial.orders || {}));
  const agentOrders: StoreMap = new Map(Object.entries(initial.agent_orders || {}));
  const agents: StoreMap = new Map(Object.entries(initial.agents || {}));
  const users: StoreMap = new Map(Object.entries(initial.users || {}));
  const tombstones = new Map<string, OrderAuditEntry>();
  const ledger = new Map<string, { id: string; orderData: any; agentOrderData?: any; savedAtMs: number }>();
  const verifiedPayments = new Map<string, any>();
  const locks = new Map<string, Promise<void>>();
  const patchCalls: Array<{ col: string; id: string; updates: Record<string, any> }> = [];
  const deleteCalls: Array<{ col: string; id: string }> = [];

  for (const [id, data] of orders.entries()) {
    ledger.set(id, {
      id,
      orderData: { ...data },
      ...(agentOrders.has(id) ? { agentOrderData: { ...agentOrders.get(id) } } : {}),
      savedAtMs: Date.now(),
    });
  }

  const getStore = (col: 'orders' | 'agent_orders') => (col === 'orders' ? orders : agentOrders);

  const adapter: OrderDeletionAdapter = {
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
    patchDoc: async (col, docId, updates) => {
      const store = getStore(col);
      const cur = store.get(docId);
      if (!cur) throw new Error(`NOT_FOUND: ${col}/${docId}`);
      patchCalls.push({ col, id: docId, updates });
      store.set(docId, { ...cur, ...updates });
    },
    deleteDoc: async (col, docId) => {
      deleteCalls.push({ col, id: docId });
      getStore(col).delete(docId);
    },
    isTombstoned: (orderId) => tombstones.has(orderId),
    recordTombstone: (keys, entry) => {
      for (const k of keys) tombstones.set(k, entry);
      if (entry.action === 'archived') {
        const flags = {
          isArchived: true,
          archived: true,
          isDeleted: true,
          deleted: true,
          archiveStatus: 'archived',
          deletionMode: 'archived',
        };
        for (const [ledgerKey, le] of ledger.entries()) {
          if (keys.includes(ledgerKey) || keys.includes(String(le.orderData?.id || ''))) {
            le.orderData = { ...le.orderData, ...flags };
            if (le.agentOrderData) le.agentOrderData = { ...le.agentOrderData, ...flags };
          }
        }
      } else {
        for (const k of keys) {
          ledger.delete(k);
          verifiedPayments.delete(k);
        }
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

  // Mirrors /api/admin/sync-payments missingOrders + verifiedUpdates filtering
  function simulateMissingOrders(knownOrderIds: Set<string>) {
    const out: any[] = [];
    for (const entry of ledger.values()) {
      if (!entry?.id || knownOrderIds.has(entry.id)) continue;
      if (tombstones.has(entry.id) || isOrderArchivedOrDeleted(entry.orderData)) continue;
      const refCheck = String(entry.orderData?.paymentReference || '').trim();
      if (refCheck && tombstones.has(refCheck)) continue;
      out.push(entry);
    }
    return out;
  }

  return {
    orders,
    agentOrders,
    agents,
    users,
    tombstones,
    ledger,
    verifiedPayments,
    patchCalls,
    deleteCalls,
    adapter,
    simulateMissingOrders,
  };
}

const ADMIN_EMAIL = 'jeffreybonneya@gmail.com';
const ADMIN_UID = 'admin_uid_test';

async function main() {
  await runTest('Pending unpaid customer order is deleted & tombstoned (never resurrected)', async () => {
    const h = createInMemoryHarness({
      orders: {
        ord_pend_1: {
          id: 'ord_pend_1',
          status: 'pending',
          paymentStatus: 'pending',
          amount: 20,
          paymentReference: 'ord_pend_1',
          userId: 'cust_1',
        },
      },
      users: { cust_1: { walletBalance: 50 } },
    });

    const res = await executeAdminOrderDeletion({
      requestedOrderId: 'ord_pend_1',
      adminEmail: ADMIN_EMAIL,
      adminUid: ADMIN_UID,
      nowIso: '2026-12-27T10:00:00.000Z',
      adapter: h.adapter,
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.confirmed, true);
    assert.equal(res.body.action, 'deleted');
    assert.equal(h.orders.has('ord_pend_1'), false);
    assert.equal(h.tombstones.has('ord_pend_1'), true);
    assert.equal(h.simulateMissingOrders(new Set()).length, 0);
    assert.equal(h.users.get('cust_1')?.walletBalance, 50);
    return 'action=deleted, tombstoned, 0 missingOrders, walletBalance intact (50)';
  });

  await runTest('Declined unpaid order is deleted & tombstoned', async () => {
    const h = createInMemoryHarness({
      orders: {
        ord_dec_unpaid: {
          id: 'ord_dec_unpaid',
          status: 'declined',
          paymentStatus: 'failed',
          amount: 15,
        },
      },
    });

    const res = await executeAdminOrderDeletion({
      requestedOrderId: 'ord_dec_unpaid',
      adminEmail: ADMIN_EMAIL,
      adminUid: ADMIN_UID,
      adapter: h.adapter,
    });

    assert.equal(res.body.action, 'deleted');
    assert.equal(h.orders.has('ord_dec_unpaid'), false);
    assert.equal(h.tombstones.has('ord_dec_unpaid'), true);
    assert.equal(h.simulateMissingOrders(new Set()).length, 0);
    return 'action=deleted, tombstoned, 0 missingOrders';
  });

  await runTest('Declined order WITH payment reference is archived (financial fields preserved)', async () => {
    const h = createInMemoryHarness({
      orders: {
        ord_dec_paid: {
          id: 'ord_dec_paid',
          status: 'declined',
          paymentStatus: 'failed',
          paymentReference: 'PSTK_REF_998877',
          amountPaid: 45,
          momoSentClicked: true,
        },
      },
    });

    const res = await executeAdminOrderDeletion({
      requestedOrderId: 'ord_dec_paid',
      adminEmail: ADMIN_EMAIL,
      adminUid: ADMIN_UID,
      nowIso: '2026-12-27T10:05:00.000Z',
      adapter: h.adapter,
    });

    assert.equal(res.body.action, 'archived');
    const saved = h.orders.get('ord_dec_paid')!;
    assert.ok(saved, 'Document must remain in Firestore');
    assert.equal(isOrderArchivedOrDeleted(saved), true);
    assert.equal(saved.status, 'declined');
    assert.equal(saved.paymentReference, 'PSTK_REF_998877');
    assert.equal(saved.amountPaid, 45);
    assert.equal(saved.archivedBy, ADMIN_EMAIL);
    assert.equal(saved.archivedByUid, ADMIN_UID);
    assert.equal(saved.archivedAtIso, '2026-12-27T10:05:00.000Z');
    assert.equal(h.deleteCalls.length, 0);
    assert.equal(h.simulateMissingOrders(new Set()).length, 0);
    return 'action=archived, 0 hard deletes, ref PSTK_REF_998877 & amountPaid 45 preserved';
  });

  await runTest('Processing order is archived with status & payment ref preserved', async () => {
    const h = createInMemoryHarness({
      orders: {
        ord_proc_1: {
          id: 'ord_proc_1',
          status: 'processing',
          paymentStatus: 'success',
          paymentReference: 'MOO_PROC_123',
          amountPaid: 90,
          verifiedByBackend: true,
        },
      },
    });

    const res = await executeAdminOrderDeletion({
      requestedOrderId: 'ord_proc_1',
      adminEmail: ADMIN_EMAIL,
      adminUid: ADMIN_UID,
      adapter: h.adapter,
    });

    assert.equal(res.body.action, 'archived');
    const saved = h.orders.get('ord_proc_1')!;
    assert.equal(saved.status, 'processing');
    assert.equal(saved.paymentStatus, 'success');
    assert.equal(saved.paymentReference, 'MOO_PROC_123');
    assert.equal(isOrderArchivedOrDeleted(saved), true);
    assert.equal(isOrderSuccessfullyPaid(saved), false);
    return 'action=archived, status=processing preserved, excluded from active paid views';
  });

  await runTest('Delivered agent order archives both orders & agent_orders without touching commissions/balances', async () => {
    const h = createInMemoryHarness({
      orders: {
        ord_deliv_agent: {
          id: 'ord_deliv_agent',
          status: 'delivered',
          paymentStatus: 'success',
          paymentReference: 'PSTK_AG_7788',
          amountPaid: 100,
          agent_id: 'agent_1',
          agent_profit: 12.5,
          profit_credited: true,
          userId: 'cust_2',
        },
      },
      agent_orders: {
        ord_deliv_agent: {
          id: 'ord_deliv_agent',
          status: 'delivered',
          paymentStatus: 'success',
          paymentReference: 'PSTK_AG_7788',
          profit: 12.5,
          profit_credited: true,
        },
      },
      agents: { agent_1: { profit_balance: 85.0 } },
      users: { cust_2: { walletBalance: 30.0 } },
    });

    const res = await executeAdminOrderDeletion({
      requestedOrderId: 'ord_deliv_agent',
      adminEmail: ADMIN_EMAIL,
      adminUid: ADMIN_UID,
      adapter: h.adapter,
    });

    assert.equal(res.body.action, 'archived');
    assert.equal(res.body.agentOrderDocId, 'ord_deliv_agent');
    assert.equal(isOrderArchivedOrDeleted(h.orders.get('ord_deliv_agent')), true);
    assert.equal(isOrderArchivedOrDeleted(h.agentOrders.get('ord_deliv_agent')), true);
    assert.equal(h.orders.get('ord_deliv_agent')?.profit_credited, true);
    assert.equal(h.orders.get('ord_deliv_agent')?.agent_profit, 12.5);
    assert.equal(h.agentOrders.get('ord_deliv_agent')?.profit_credited, true);
    assert.equal(h.agents.get('agent_1')?.profit_balance, 85.0);
    assert.equal(h.users.get('cust_2')?.walletBalance, 30.0);
    assert.equal(h.deleteCalls.length, 0);
    return 'both collections archived; profit_balance=85, walletBalance=30, profit_credited=true intact';
  });

  await runTest('Mismatch between order.id and Firestore doc.id resolves real doc safely', async () => {
    const h = createInMemoryHarness({
      orders: {
        REAL_DOC_ID_XYZ: {
          id: 'CUSTOM_LOGICAL_ID_999',
          status: 'delivered',
          paymentStatus: 'success',
          paymentReference: 'REF_XYZ_999',
          amountPaid: 55,
        },
        CUSTOM_LOGICAL_ID_999: {
          id: 'UNRELATED_GUARD_DOC',
          status: 'pending',
          paymentStatus: 'pending',
        },
      },
    });

    // When hint matches real doc ID, it hits REAL_DOC_ID_XYZ directly and leaves CUSTOM_LOGICAL_ID_999 alone
    const resHint = await executeAdminOrderDeletion({
      requestedOrderId: 'CUSTOM_LOGICAL_ID_999',
      firestoreDocIdHint: 'REAL_DOC_ID_XYZ',
      adminEmail: ADMIN_EMAIL,
      adminUid: ADMIN_UID,
      adapter: h.adapter,
    });
    assert.equal(resHint.body.firestoreDocId, 'REAL_DOC_ID_XYZ');
    assert.equal(isOrderArchivedOrDeleted(h.orders.get('REAL_DOC_ID_XYZ')), true);
    assert.equal(isOrderArchivedOrDeleted(h.orders.get('CUSTOM_LOGICAL_ID_999')), false);

    // Fallback field lookup when no hint is provided and doc key != logical id
    const h2 = createInMemoryHarness({
      orders: {
        REAL_DOC_ONLY: {
          id: 'LOGICAL_REF_ONLY',
          status: 'delivered',
          paymentStatus: 'success',
          paymentReference: 'REF_FALLBACK_1',
        },
      },
    });
    const resFallback = await executeAdminOrderDeletion({
      requestedOrderId: 'LOGICAL_REF_ONLY',
      adminEmail: ADMIN_EMAIL,
      adminUid: ADMIN_UID,
      adapter: h2.adapter,
    });
    assert.equal(resFallback.body.firestoreDocId, 'REAL_DOC_ONLY');
    assert.equal(isOrderArchivedOrDeleted(h2.orders.get('REAL_DOC_ONLY')), true);
    assert.equal(h2.tombstones.has('REAL_DOC_ONLY'), true);
    assert.equal(h2.tombstones.has('LOGICAL_REF_ONLY'), true);
    return 'hint & fallback query resolved REAL_DOC_ID_XYZ / REAL_DOC_ONLY; unrelated doc untouched';
  });

  await runTest('Duplicate concurrent delete requests are idempotent with single audit entry', async () => {
    const h = createInMemoryHarness({
      orders: {
        ord_dup_1: {
          id: 'ord_dup_1',
          status: 'delivered',
          paymentStatus: 'success',
          paymentReference: 'PSTK_DUP_1',
          amountPaid: 25,
        },
      },
    });

    const [r1, r2] = await Promise.all([
      executeAdminOrderDeletion({
        requestedOrderId: 'ord_dup_1',
        adminEmail: ADMIN_EMAIL,
        adminUid: ADMIN_UID,
        adapter: h.adapter,
      }),
      executeAdminOrderDeletion({
        requestedOrderId: 'ord_dup_1',
        adminEmail: ADMIN_EMAIL,
        adminUid: ADMIN_UID,
        adapter: h.adapter,
      }),
    ]);

    const actions = [r1.body.action, r2.body.action].sort();
    assert.deepEqual(actions, ['already_archived', 'archived']);
    assert.equal(h.orders.get('ord_dup_1')?.auditTrail?.length, 1);
    return `actions=${actions.join(',')}, auditTrail.length=1`;
  });

  await runTest('Failed backend delete (HTTP 500) rejects cleanly without modifying order or UI', async () => {
    const h = createInMemoryHarness({
      orders: {
        ord_fail_1: {
          id: 'ord_fail_1',
          status: 'pending',
          paymentStatus: 'pending',
        },
      },
    });
    const failingAdapter: OrderDeletionAdapter = {
      ...h.adapter,
      deleteDoc: async () => {
        throw new Error('Simulated Firestore write failure');
      },
    };
    await assert.rejects(
      () =>
        executeAdminOrderDeletion({
          requestedOrderId: 'ord_fail_1',
          adminEmail: ADMIN_EMAIL,
          adminUid: ADMIN_UID,
          adapter: failingAdapter,
        }),
      /Simulated Firestore write failure/
    );
    assert.equal(h.orders.has('ord_fail_1'), true);
    assert.equal(h.tombstones.has('ord_fail_1'), false);
    return 'threw error, order intact, no tombstone written';
  });

  await runTest('Invalid orderId returns 400 and missing non-tombstoned order returns 404', async () => {
    const h = createInMemoryHarness({});
    const bad = await executeAdminOrderDeletion({
      requestedOrderId: '../bad/id',
      adminEmail: ADMIN_EMAIL,
      adminUid: ADMIN_UID,
      adapter: h.adapter,
    });
    assert.equal(bad.statusCode, 400);
    const missing = await executeAdminOrderDeletion({
      requestedOrderId: 'does_not_exist_999',
      adminEmail: ADMIN_EMAIL,
      adminUid: ADMIN_UID,
      adapter: h.adapter,
    });
    assert.equal(missing.statusCode, 404);
    return 'badId=400, missingOrder=404';
  });

  await runTest('Static code integrity checks on server.ts, AdminDashboard.tsx, AgentStore.tsx, Navbar.tsx', async () => {
    const serverSrc = fs.readFileSync('server.ts', 'utf8');
    const adminSrc = fs.readFileSync('src/components/AdminDashboard.tsx', 'utf8');
    const agentSrc = fs.readFileSync('src/components/AgentStore.tsx', 'utf8');
    const navSrc = fs.readFileSync('src/components/Navbar.tsx', 'utf8');

    assert.ok(serverSrc.includes("app.delete('/api/admin/orders/:orderId', handleAdminDeleteOrder)"));
    assert.ok(serverSrc.includes("app.post('/api/admin/orders/:orderId/delete', handleAdminDeleteOrder)"));
    assert.ok(serverSrc.includes('deletedOrderTombstones.has(orderId)'));
    assert.ok(serverSrc.includes('if (isOrderArchivedOrDeleted(orderData)) return true;'));
    assert.ok(serverSrc.includes('if (deletedOrderTombstones.has(orderId)) return;'));

    assert.ok(!adminSrc.includes('deleteDoc(doc(db, "orders"'), 'AdminDashboard must not hard-delete orders client-side');
    assert.ok(adminSrc.includes('recentlyDeletedOrArchivedIdsRef'));
    assert.ok(adminSrc.includes('deletingOrderIdsRef'));
    assert.ok(adminSrc.includes('firestoreDocId: doc.id'));
    assert.ok(adminSrc.includes('!isOrderArchivedOrDeleted(o)'));

    assert.ok(agentSrc.includes('firestoreDocId: d.id'));
    assert.ok(navSrc.includes('firestoreDocId: docSnap.id'));

    // Financial helper sanity check
    assert.equal(hasFinancialOrCommissionRecords({ id: 'a', status: 'pending', paymentReference: 'a' }, null, 'a'), false);
    assert.equal(hasFinancialOrCommissionRecords({ id: 'a', status: 'pending', paymentReference: 'PSTK_XYZ' }, null, 'a'), true);

    return 'zero client-side order deleteDoc calls, all tombstone & docId guards present';
  });

  const failed = results.filter((r) => r.status === 'FAIL').length;
  console.log(`\nSummary: ${results.length - failed}/${results.length} PASS, ${failed} FAIL`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
