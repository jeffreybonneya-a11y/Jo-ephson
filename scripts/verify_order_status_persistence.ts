import http from 'http';
import assert from 'assert';
import axios from 'axios';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.DATAGHANA_DISABLE_AUTOSTART = '1';

async function runTests() {
  const ledgerFile = path.join(os.tmpdir(), 'dgn-order-ledger.json');
  const hadLedgerFile = fs.existsSync(ledgerFile);
  const originalLedgerBackup = hadLedgerFile ? fs.readFileSync(ledgerFile, 'utf8') : null;
  const {
    app,
    serverAdminOrderOps,
    serverAuthOps,
    localOrderLedger,
    localVerifiedPayments,
    recordLocalOrder,
    recordVerifiedPayment,
    deriveSeparatedOrderStatuses,
    sanitizeOrderForCustomerHistory,
  } = await import('../server');
  const { deduplicateOrdersList } = await import('../src/lib/orderDeduplication');

  // Simulated authoritative Firestore database with optimistic updateTime precondition enforcement
  const mockDb: Record<string, Map<string, { data: Record<string, any>; updateTime: string }>> = {
    orders: new Map(),
    agent_orders: new Map(),
    efootballOrders: new Map(),
    users: new Map(),
    agents: new Map(),
  };

  let seq = 1;
  let forceNextPatchFailure = false;
  let forceErrorMessage = 'Simulated Firestore PERMISSION_DENIED / network failure';

  const origGetDoc = serverAdminOrderOps.getDoc;
  const origCommitAtomic = serverAdminOrderOps.commitAtomic;
  const origVerifyToken = serverAuthOps.verifyIdToken;

  serverAuthOps.verifyIdToken = async (token: string) => {
    if (token === 'valid-admin-token') {
      return { uid: 'admin-uid-1', email: 'jeffreybonneya@gmail.com', email_verified: true, phone_number: '' } as any;
    }
    if (token === 'non-admin-token') {
      return { uid: 'user-uid-1', email: 'customer@example.com', email_verified: true, phone_number: '' } as any;
    }
    throw new Error('Invalid token');
  };

  serverAdminOrderOps.getDoc = async (collectionName: string, docId: string) => {
    const col = mockDb[collectionName];
    if (!col || !col.has(docId)) {
      return { exists: false, id: docId, data: {} };
    }
    const entry = col.get(docId)!;
    return {
      exists: true,
      id: docId,
      data: JSON.parse(JSON.stringify(entry.data)),
      updateTime: entry.updateTime,
    };
  };

  serverAdminOrderOps.commitAtomic = async (ops) => {
    if (forceNextPatchFailure) {
      forceNextPatchFailure = false;
      const err: any = new Error(forceErrorMessage);
      err.httpStatus = 500;
      throw err;
    }
    const normalize = (data: Record<string, any>) => {
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(data)) {
        out[k] = v && typeof v === 'object' && v.__firestoreTimestamp ? v.__firestoreTimestamp : v;
      }
      return out;
    };
    for (const op of ops) {
      if (!mockDb[op.collection]) mockDb[op.collection] = new Map();
      const col = mockDb[op.collection];
      const existing = col.get(op.docId);
      const nextUpdateTime = `2026-11-30T16:00:${String(seq++).padStart(2, '0')}Z`;
      if (op.type === 'create') {
        if (existing) {
          const err: any = new Error(`ALREADY_EXISTS: ${op.collection}/${op.docId}`);
          err.httpStatus = 409;
          throw err;
        }
        col.set(op.docId, { data: normalize(op.data), updateTime: nextUpdateTime });
      } else if (op.type === 'update') {
        if (!existing) {
          const err: any = new Error(`Document ${op.collection}/${op.docId} does not exist`);
          err.httpStatus = 404;
          throw err;
        }
        if (op.expectedUpdateTime && existing.updateTime !== op.expectedUpdateTime) {
          const err: any = new Error('Precondition failed: updateTime mismatch');
          err.httpStatus = 409;
          throw err;
        }
        col.set(op.docId, { data: { ...existing.data, ...normalize(op.data) }, updateTime: nextUpdateTime });
      } else if (op.type === 'upsert') {
        col.set(op.docId, {
          data: { ...(existing?.data || {}), ...normalize(op.data) },
          updateTime: nextUpdateTime,
        });
      } else if (op.type === 'increment') {
        if (!existing) {
          const err: any = new Error(`Document ${op.collection}/${op.docId} does not exist`);
          err.httpStatus = 404;
          throw err;
        }
        existing.data[op.field] = Number(existing.data[op.field] || 0) + Number(op.delta);
        existing.updateTime = nextUpdateTime;
      }
    }
  };

  // Start temporary test HTTP server wrapping the real server.ts Express app
  const testServer = http.createServer(app);
  await new Promise<void>((resolve) => testServer.listen(0, '127.0.0.1', () => resolve()));
  const { port } = testServer.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;

  // Helper replicating AdminDashboard's fixed getStatusBadge resolution
  function resolveBadgeLabel(order: any): string {
    const s = String(order.status || '').toLowerCase().trim();
    const ps = String(order.paymentStatus || '').toLowerCase().trim();
    const fs = String(order.fulfillmentStatus || '').toLowerCase().trim();
    const eff =
      s === 'delivered' || fs === 'delivered' ? 'delivered' :
      s === 'completed' || fs === 'completed' ? 'completed' :
      s === 'processing' || fs === 'processing' ? 'processing' :
      s === 'accepted' || fs === 'accepted' ? 'accepted' :
      s === 'declined' || fs === 'declined' ? 'declined' :
      s === 'cancelled' || fs === 'cancelled' ? 'cancelled' :
      s === 'failed' || fs === 'failed' ? 'failed' :
      '';
    if (eff === 'delivered') return 'DELIVERED';
    if (eff === 'completed') return 'COMPLETED';
    if (eff === 'processing') return 'PROCESSING';
    if (eff === 'accepted') return 'ACCEPTED';
    if (eff === 'declined') return 'DECLINED';
    if (eff === 'cancelled') return 'CANCELLED';
    if (eff === 'failed') return 'FAILED';
    if (s === 'paid' || s === 'success' || s === 'successful' || ps === 'success' || ps === 'paid') {
      return 'SUCCESSFUL';
    }
    if (s === 'pending') return 'PENDING';
    return s.toUpperCase();
  }

  let passed = 0;
  let failed = 0;
  function check(cond: boolean, label: string, detail = '') {
    if (cond) {
      console.log(`✅ [PASS] ${label}${detail ? ` — ${detail}` : ''}`);
      passed++;
    } else {
      console.error(`❌ [FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
      failed++;
    }
  }

  const testOrderIds = [
    'TEST_ORD_PENDING_ACCEPT',
    'TEST_ORD_PENDING_DELIVER',
    'TEST_ORD_SUCCESSFUL_DELIVER',
    'TEST_ORD_SUCCESSFUL_DECLINE',
    'TEST_ORD_INDEPENDENT_A',
    'TEST_ORD_INDEPENDENT_B',
  ];

  try {
    // Seed temporary synthetic test records (never real customer orders)
    mockDb.agents.set('agent_test_1', {
      data: { id: 'agent_test_1', agent_name: 'Test Agent', profit_balance: 10 },
      updateTime: '2026-11-30T15:00:00Z',
    });

    const seedOrder = (id: string, data: Record<string, any>, withAgentOrder = false) => {
      mockDb.orders.set(id, { data: { id, reference: id, ...data }, updateTime: `2026-11-30T15:00:${String(seq++).padStart(2, '0')}Z` });
      recordLocalOrder(id, { id, reference: id, ...data }, withAgentOrder ? { id, status: data.status, paymentStatus: data.paymentStatus } : undefined);
      if (withAgentOrder) {
        mockDb.agent_orders.set(id, { data: { id, status: data.status, paymentStatus: data.paymentStatus, agent_id: data.agent_id, profit: data.agent_profit }, updateTime: `2026-11-30T15:00:${String(seq++).padStart(2, '0')}Z` });
      }
      if (data.paymentStatus === 'success') {
        recordVerifiedPayment(id, { orderId: id, status: 'paid', paymentStatus: 'success', amountPaid: data.amount });
      }
    };

    seedOrder('TEST_ORD_PENDING_ACCEPT', { status: 'pending', paymentStatus: 'pending', bundle: 'MTN 2GB', amount: 11, phone: '0550000001' });
    seedOrder('TEST_ORD_PENDING_DELIVER', { status: 'pending', paymentStatus: 'pending', bundle: 'MTN 5GB', amount: 25, phone: '0550000002' });
    seedOrder('TEST_ORD_SUCCESSFUL_DELIVER', { status: 'paid', paymentStatus: 'success', bundle: 'MTN 10GB', amount: 48, phone: '0550000003', agent_id: 'agent_test_1', agent_profit: 5 }, true);
    seedOrder('TEST_ORD_SUCCESSFUL_DECLINE', { status: 'paid', paymentStatus: 'success', bundle: 'Telecel 5GB', amount: 22, phone: '0550000004' });
    seedOrder('TEST_ORD_INDEPENDENT_A', { status: 'pending', paymentStatus: 'pending', bundle: 'MTN 1GB', amount: 5, phone: '0550000005' });
    seedOrder('TEST_ORD_INDEPENDENT_B', { status: 'paid', paymentStatus: 'success', bundle: 'AT 3GB', amount: 15, phone: '0550000006' });

    const adminHeaders = { Authorization: 'Bearer valid-admin-token', 'Content-Type': 'application/json' };

    // Auth / Validation checks
    const unauthRes = await axios.post(`${baseUrl}/api/admin/orders/TEST_ORD_PENDING_ACCEPT/status`, { status: 'processing' }, { validateStatus: () => true });
    check(unauthRes.status === 401, 'Auth guard rejects unauthenticated request with 401');

    const nonAdminRes = await axios.post(
      `${baseUrl}/api/admin/orders/TEST_ORD_PENDING_ACCEPT/status`,
      { status: 'processing' },
      { headers: { Authorization: 'Bearer non-admin-token' }, validateStatus: () => true }
    );
    check(nonAdminRes.status === 403, 'Auth guard rejects non-admin user with 403');

    const badStatusRes = await axios.post(
      `${baseUrl}/api/admin/orders/TEST_ORD_PENDING_ACCEPT/status`,
      { status: 'hacked_status' },
      { headers: adminHeaders, validateStatus: () => true }
    );
    check(badStatusRes.status === 400, 'Validation guard rejects invalid status with 400');

    // Scenario 1: Accept a Pending order
    const s1 = await axios.post(
      `${baseUrl}/api/admin/orders/TEST_ORD_PENDING_ACCEPT/status`,
      { status: 'processing' },
      { headers: adminHeaders }
    );
    const s1Db = await serverAdminOrderOps.getDoc('orders', 'TEST_ORD_PENDING_ACCEPT', 'valid-admin-token');
    check(
      s1.status === 200 &&
        s1.data.order?.status === 'processing' &&
        s1Db.data.status === 'processing' &&
        s1Db.data.fulfillmentStatus === 'PROCESSING' &&
        resolveBadgeLabel(s1Db.data) === 'PROCESSING',
      'Scenario 1: Accept Pending order persists as Processing across backend & DB'
    );

    // Scenario 2: Deliver a Pending order
    const s2 = await axios.post(
      `${baseUrl}/api/admin/orders/TEST_ORD_PENDING_DELIVER/status`,
      { status: 'delivered' },
      { headers: adminHeaders }
    );
    const s2Db = await serverAdminOrderOps.getDoc('orders', 'TEST_ORD_PENDING_DELIVER', 'valid-admin-token');
    check(
      s2.status === 200 &&
        s2.data.order?.status === 'delivered' &&
        s2Db.data.status === 'delivered' &&
        s2Db.data.fulfillmentStatus === 'DELIVERED' &&
        resolveBadgeLabel(s2Db.data) === 'DELIVERED',
      'Scenario 2: Deliver Pending order persists as Delivered across backend & DB'
    );

    // Scenario 3: Deliver a Successful/paid order (preserves paymentStatus='success' while fulfillment='DELIVERED')
    const s3 = await axios.post(
      `${baseUrl}/api/admin/orders/TEST_ORD_SUCCESSFUL_DELIVER/status`,
      { status: 'delivered' },
      { headers: adminHeaders }
    );
    const s3Db = await serverAdminOrderOps.getDoc('orders', 'TEST_ORD_SUCCESSFUL_DELIVER', 'valid-admin-token');
    const s3AgentOrder = await serverAdminOrderOps.getDoc('agent_orders', 'TEST_ORD_SUCCESSFUL_DELIVER', 'valid-admin-token');
    const s3AgentProfit = mockDb.agents.get('agent_test_1')?.data.profit_balance;
    const s3Separated = deriveSeparatedOrderStatuses(s3Db.data);
    check(
      s3.status === 200 &&
        s3Db.data.status === 'delivered' &&
        s3Db.data.fulfillmentStatus === 'DELIVERED' &&
        s3Db.data.paymentStatus === 'success' &&
        s3Separated.paymentStatus === 'success' &&
        s3Separated.fulfillmentStatus === 'delivered' &&
        s3AgentOrder.data.status === 'delivered' &&
        s3AgentProfit === 15,
      'Scenario 3: Deliver Successful order sets fulfillment Delivered while keeping paymentStatus=success & crediting agent profit'
    );

    // Scenario 4: Decline a Successful/paid order (paymentStatus='success' stays separate, badge shows DECLINED, never SUCCESSFUL)
    const s4 = await axios.post(
      `${baseUrl}/api/admin/orders/TEST_ORD_SUCCESSFUL_DECLINE/status`,
      { status: 'declined' },
      { headers: adminHeaders }
    );
    const s4Db = await serverAdminOrderOps.getDoc('orders', 'TEST_ORD_SUCCESSFUL_DECLINE', 'valid-admin-token');
    check(
      s4.status === 200 &&
        s4Db.data.status === 'declined' &&
        s4Db.data.fulfillmentStatus === 'DECLINED' &&
        s4Db.data.paymentStatus === 'success' &&
        resolveBadgeLabel(s4Db.data) === 'DECLINED',
      'Scenario 4: Decline Successful order persists Declined and badge renders DECLINED (not SUCCESSFUL)'
    );

    // Scenario 5 & 7: Refresh dashboard & background sync-payments / recordVerifiedPayment replay
    // Even if sync-payments is triggered with verified payment or local ledger, statuses must NEVER revert
    recordVerifiedPayment('TEST_ORD_PENDING_ACCEPT', { orderId: 'TEST_ORD_PENDING_ACCEPT', status: 'paid', paymentStatus: 'success' });
    recordVerifiedPayment('TEST_ORD_SUCCESSFUL_DECLINE', { orderId: 'TEST_ORD_SUCCESSFUL_DECLINE', status: 'paid', paymentStatus: 'success' });

    const syncRes = await axios.post(
      `${baseUrl}/api/admin/sync-payments`,
      {
        pendingOrders: [
          { id: 'TEST_ORD_PENDING_ACCEPT', reference: 'TEST_ORD_PENDING_ACCEPT', amount: 11, paymentMethod: 'Paystack' },
          { id: 'TEST_ORD_SUCCESSFUL_DECLINE', reference: 'TEST_ORD_SUCCESSFUL_DECLINE', amount: 22, paymentMethod: 'Paystack' },
        ],
        knownOrderIds: testOrderIds,
      },
      { headers: adminHeaders }
    );
    const ledgerDeclined = localOrderLedger.get('TEST_ORD_SUCCESSFUL_DECLINE')?.orderData;
    const ledgerDelivered = localOrderLedger.get('TEST_ORD_SUCCESSFUL_DELIVER')?.orderData;
    const syncDeclineUpdate = (syncRes.data.verifiedUpdates || []).find((u: any) => u.orderId === 'TEST_ORD_SUCCESSFUL_DECLINE');
    const testMissingOrders = (syncRes.data.missingOrders || []).filter((m: any) => testOrderIds.includes(m.orderId));
    check(
      syncRes.status === 200 &&
        testMissingOrders.length === 0 &&
        ledgerDeclined?.status === 'declined' &&
        ledgerDelivered?.status === 'delivered' &&
        (!syncDeclineUpdate || syncDeclineUpdate.status === 'declined'),
      'Scenario 5 & 7: sync-payments & recordVerifiedPayment replay preserve Delivered/Declined/Processing statuses',
      `missingTest=${testMissingOrders.length}, ledgerDeclined=${ledgerDeclined?.status}, ledgerDelivered=${ledgerDelivered?.status}, syncDecline=${syncDeclineUpdate?.status}`
    );

    // Scenario 6: Navigate away & return + deduplication check
    const allDbOrders = Array.from(mockDb.orders.values()).map((v) => v.data);
    const deduped = deduplicateOrdersList(allDbOrders);
    const returnedDeclined = deduped.find((o: any) => o.id === 'TEST_ORD_SUCCESSFUL_DECLINE');
    const returnedDelivered = deduped.find((o: any) => o.id === 'TEST_ORD_SUCCESSFUL_DELIVER');
    const customerHistoryView = sanitizeOrderForCustomerHistory('TEST_ORD_SUCCESSFUL_DELIVER', returnedDelivered);
    check(
      returnedDeclined?.status === 'declined' &&
        returnedDelivered?.status === 'delivered' &&
        customerHistoryView.fulfillmentStatus === 'delivered' &&
        customerHistoryView.paymentStatus === 'success',
      'Scenario 6: Fresh DB read + deduplication + customer history retain exact confirmed statuses'
    );

    // Scenario 8: Failed DB update does NOT return fake success or corrupt DB / ledger, and stale timestamp gets 409
    forceNextPatchFailure = true;
    const failRes = await axios.post(
      `${baseUrl}/api/admin/orders/TEST_ORD_INDEPENDENT_A/status`,
      { status: 'delivered' },
      { headers: adminHeaders, validateStatus: () => true }
    );
    const afterFailDb = await serverAdminOrderOps.getDoc('orders', 'TEST_ORD_INDEPENDENT_A', 'valid-admin-token');
    const afterFailLedger = localOrderLedger.get('TEST_ORD_INDEPENDENT_A')?.orderData;
    check(
      failRes.status === 500 &&
        failRes.data.success === false &&
        afterFailDb.data.status === 'pending' &&
        afterFailLedger?.status === 'pending',
      'Scenario 8a: Failed Firestore write returns HTTP 500 without faking success or mutating DB/ledger'
    );

    // Scenario 8b: Stale client update (older baseFulfillmentUpdatedAtMs) rejected with 409
    const staleRes = await axios.post(
      `${baseUrl}/api/admin/orders/TEST_ORD_PENDING_DELIVER/status`,
      { status: 'declined', baseFulfillmentUpdatedAtMs: 1000 },
      { headers: adminHeaders, validateStatus: () => true }
    );
    const afterStaleDb = await serverAdminOrderOps.getDoc('orders', 'TEST_ORD_PENDING_DELIVER', 'valid-admin-token');
    check(
      staleRes.status === 409 && afterStaleDb.data.status === 'delivered',
      'Scenario 8b: Stale/out-of-order client update returns 409 Conflict and preserves newer Delivered status'
    );

    // Scenario 9: Update two different orders independently
    const s9a = await axios.post(
      `${baseUrl}/api/admin/orders/TEST_ORD_INDEPENDENT_A/status`,
      { status: 'delivered' },
      { headers: adminHeaders }
    );
    const s9b = await axios.post(
      `${baseUrl}/api/admin/orders/TEST_ORD_INDEPENDENT_B/status`,
      { status: 'declined' },
      { headers: adminHeaders }
    );
    const s9aDb = await serverAdminOrderOps.getDoc('orders', 'TEST_ORD_INDEPENDENT_A', 'valid-admin-token');
    const s9bDb = await serverAdminOrderOps.getDoc('orders', 'TEST_ORD_INDEPENDENT_B', 'valid-admin-token');
    check(
      s9a.status === 200 &&
        s9b.status === 200 &&
        s9aDb.data.status === 'delivered' &&
        s9bDb.data.status === 'declined' &&
        s9bDb.data.paymentStatus === 'success',
      'Scenario 9: Two different orders updated independently retain distinct confirmed statuses'
    );

    // Also test LIVE port 3000 dev server auth/validation guards
    const liveUnauth = await axios.post('http://127.0.0.1:3000/api/admin/orders/TEST_LIVE_CHECK/status', { status: 'delivered' }, { validateStatus: () => true });
    check(liveUnauth.status === 401, 'Live port 3000 endpoint enforces authentication (HTTP 401)');

    console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
    assert.strictEqual(failed, 0, `${failed} verification check(s) failed`);
  } finally {
    // Cleanup temporary test data
    for (const id of testOrderIds) {
      localOrderLedger.delete(id);
      localVerifiedPayments.delete(id);
    }
    if (hadLedgerFile && originalLedgerBackup !== null) {
      fs.writeFileSync(ledgerFile, originalLedgerBackup, 'utf8');
    } else if (!hadLedgerFile && fs.existsSync(ledgerFile)) {
      fs.unlinkSync(ledgerFile);
    }
    serverAdminOrderOps.getDoc = origGetDoc;
    serverAdminOrderOps.commitAtomic = origCommitAtomic;
    serverAuthOps.verifyIdToken = origVerifyToken;
    testServer.close();
  }
}

runTests().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
