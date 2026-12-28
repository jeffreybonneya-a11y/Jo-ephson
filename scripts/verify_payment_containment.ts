import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  evaluateOrderPaymentGate,
  parsePositivePesewas,
} from '../src/lib/orderPaymentGate.ts';
import {
  executeAdminOrderStatusUpdate,
  type AdminOrderStatusAdapter,
  type AtomicWriteOp,
} from '../src/server/adminOrderStatus.ts';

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

interface MockDocEntry {
  data: Record<string, any>;
  version: number;
}

interface MockDbState {
  collections: Record<string, Map<string, MockDocEntry>>;
  commitCalls: AtomicWriteOp[][];
  commissionIncrementEvents: Array<{ agentId: string; delta: number }>;
  failNextCommit: boolean;
  commitThenTimeout: boolean;
  failNextReconcileReads: number;
  armReconcileFailuresAfterTimeout: number;
  simulateRaceCreateBeforeNextCommit: boolean;
}

function cloneCollections(
  collections: Record<string, Map<string, MockDocEntry>>
): Record<string, Map<string, MockDocEntry>> {
  const copy: Record<string, Map<string, MockDocEntry>> = {};
  for (const [name, map] of Object.entries(collections)) {
    const next = new Map<string, MockDocEntry>();
    for (const [id, entry] of map.entries()) {
      next.set(id, { data: structuredClone(entry.data), version: entry.version });
    }
    copy[name] = next;
  }
  return copy;
}

function createMockHarness() {
  const state: MockDbState = {
    collections: {
      orders: new Map(),
      agent_orders: new Map(),
      agent_commissions: new Map(),
      agents: new Map(),
      efootballOrders: new Map(),
      users: new Map(),
      audit_logs: new Map(),
    },
    commitCalls: [],
    commissionIncrementEvents: [],
    failNextCommit: false,
    commitThenTimeout: false,
    failNextReconcileReads: 0,
    armReconcileFailuresAfterTimeout: 0,
    simulateRaceCreateBeforeNextCommit: false,
  };

  const locks = new Map<string, Promise<void>>();
  const withLock = async <T>(orderId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = locks.get(orderId) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((r) => (release = r));
    const chained = prev.then(() => current, () => current);
    locks.set(orderId, chained);
    try {
      await prev.catch(() => {});
      return await fn();
    } finally {
      release();
      if (locks.get(orderId) === chained) locks.delete(orderId);
    }
  };

  const getMap = (name: string) => {
    if (!state.collections[name]) state.collections[name] = new Map();
    return state.collections[name];
  };

  const seed = (collection: string, id: string, data: Record<string, any>) => {
    getMap(collection).set(id, { data: structuredClone(data), version: 1 });
  };

  const getAgentBalance = (agentId: string): number => {
    const val = Number(getMap('agents').get(agentId)?.data?.profit_balance ?? 0);
    return Number(val.toFixed(2));
  };

  const setAgentBalance = (agentId: string, balance: number) => {
    seed('agents', agentId, { id: agentId, profit_balance: balance });
  };

  const applyAtomicOps = (ops: AtomicWriteOp[]) => {
    // Work on a deep clone so any failure rolls back the entire transaction atomically
    const snapshot = cloneCollections(state.collections);
    const pendingIncrements: Array<{ agentId: string; delta: number }> = [];

    const snapMap = (name: string) => {
      if (!snapshot[name]) snapshot[name] = new Map();
      return snapshot[name];
    };

    for (const op of ops) {
      const map = snapMap(op.collection);
      const existing = map.get(op.docId);

      if (op.type === 'create') {
        if (existing) {
          const err: any = new Error(`ALREADY_EXISTS: ${op.collection}/${op.docId}`);
          err.httpStatus = 409;
          err.code = 6;
          throw err;
        }
        map.set(op.docId, { data: structuredClone(op.data), version: 1 });
      } else if (op.type === 'update') {
        if (!existing) {
          const err: any = new Error(`NOT_FOUND: ${op.collection}/${op.docId}`);
          err.httpStatus = 404;
          err.code = 5;
          throw err;
        }
        if (op.expectedUpdateTime && op.expectedUpdateTime !== `v${existing.version}`) {
          const err: any = new Error(`FAILED_PRECONDITION: stale update time on ${op.collection}/${op.docId}`);
          err.httpStatus = 412;
          err.code = 9;
          throw err;
        }
        map.set(op.docId, {
          data: { ...structuredClone(existing.data), ...structuredClone(op.data) },
          version: existing.version + 1,
        });
      } else if (op.type === 'upsert') {
        map.set(op.docId, {
          data: { ...(existing ? structuredClone(existing.data) : {}), ...structuredClone(op.data) },
          version: (existing?.version || 0) + 1,
        });
      } else if (op.type === 'increment') {
        if (!existing) {
          const err: any = new Error(`NOT_FOUND: ${op.collection}/${op.docId}`);
          err.httpStatus = 404;
          err.code = 5;
          throw err;
        }
        const currentVal = Number(existing.data[op.field] ?? 0);
        const nextVal = Number((currentVal + op.delta).toFixed(2));
        map.set(op.docId, {
          data: { ...structuredClone(existing.data), [op.field]: nextVal },
          version: existing.version + 1,
        });
        if (op.collection === 'agents' && op.field === 'profit_balance') {
          pendingIncrements.push({ agentId: op.docId, delta: op.delta });
        }
      }
    }

    // All ops succeeded — swap snapshot in atomically
    state.collections = snapshot;
    state.commissionIncrementEvents.push(...pendingIncrements);
  };

  let auditCounter = 0;
  const adapter: AdminOrderStatusAdapter = {
    getDoc: async (collectionName, docId) => {
      if (state.failNextReconcileReads > 0) {
        state.failNextReconcileReads -= 1;
        const err: any = new Error('ETIMEDOUT: Simulated reconciliation read outage');
        err.code = 'ETIMEDOUT';
        throw err;
      }
      const entry = getMap(collectionName).get(docId);
      if (!entry) return { exists: false, id: docId, data: {} };
      return {
        exists: true,
        id: docId,
        data: structuredClone(entry.data),
        updateTime: `v${entry.version}`,
      };
    },
    commitAtomic: async (ops) => {
      state.commitCalls.push(structuredClone(ops));

      if (state.failNextCommit) {
        state.failNextCommit = false;
        const err: any = new Error('Simulated atomic commit abort (pre-commit failure)');
        err.httpStatus = 500;
        throw err;
      }

      if (state.simulateRaceCreateBeforeNextCommit) {
        state.simulateRaceCreateBeforeNextCommit = false;
        // Simulate another worker having already committed the commission atomically before us
        const createCommOp = ops.find((o) => o.collection === 'agent_commissions' && o.type === 'create');
        if (createCommOp && createCommOp.type === 'create') {
          applyAtomicOps([
            {
              type: 'update',
              collection: 'orders',
              docId: createCommOp.docId,
              data: { status: 'delivered', profit_credited: true, profitAwarded: true },
            },
            createCommOp,
            {
              type: 'increment',
              collection: 'agents',
              docId: String(createCommOp.data.agentId),
              field: 'profit_balance',
              delta: Number(createCommOp.data.amount),
            },
          ]);
        }
      }

      // Apply all ops atomically (will throw ALREADY_EXISTS if a race occurred)
      applyAtomicOps(ops);

      // Simulate network timeout AFTER Firestore already persisted the atomic commit
      if (state.commitThenTimeout) {
        state.commitThenTimeout = false;
        if (state.armReconcileFailuresAfterTimeout > 0) {
          state.failNextReconcileReads = state.armReconcileFailuresAfterTimeout;
          state.armReconcileFailuresAfterTimeout = 0;
        }
        const err: any = new Error('ETIMEDOUT: Simulated timeout after server commit');
        err.code = 'ETIMEDOUT';
        throw err;
      }
    },
    withLock,
    generateAuditId: (orderId, action) => {
      auditCounter += 1;
      return `audit_${orderId}_${action}_${auditCounter}`;
    },
  };

  const callStatus = (
    orderId: string,
    requestedStatus: string,
    extras?: {
      agentUnlockAction?: 'grant' | 'relock';
      revertAgentProfit?: boolean;
      baseFulfillmentUpdatedAtMs?: number;
      adminEmail?: string;
      adminUid?: string;
    }
  ) =>
    executeAdminOrderStatusUpdate({
      orderId,
      requestedStatus,
      adminEmail: extras?.adminEmail || 'jeffreybonneya@gmail.com',
      adminUid: extras?.adminUid || 'admin_uid_123',
      idToken: 'mock-token',
      allowedStatuses: ALLOWED_STATUSES,
      fulfillmentStatusMap: FULFILLMENT_MAP,
      adapter,
      ...(extras || {}),
    });

  return { state, seed, getAgentBalance, setAgentBalance, callStatus };
}

function makeVerifiedOrder(id: string, overrides: Record<string, any> = {}) {
  return {
    id,
    reference: id,
    paymentReference: id,
    status: 'paid',
    paymentStatus: 'success',
    verifiedByBackend: true,
    currency: 'GHS',
    amount: 40.5,
    amountPaid: 40.5,
    bundle: 'MTN 8GB',
    agentId: 'agent_1',
    agent_id: 'agent_1',
    agent_profit: 3.5,
    profit: 3.5,
    profit_credited: false,
    profitAwarded: false,
    ...overrides,
  };
}

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

async function run() {
  // === Phase 1 Containment Regression Suite ===

  await test('parsePositivePesewas rejects invalid values and converts accurately', () => {
    assert.equal(parsePositivePesewas(40.5), 4050);
    assert.equal(parsePositivePesewas('0.10'), 10);
    assert.equal(parsePositivePesewas(19.99), 1999);
    assert.equal(parsePositivePesewas(0), null);
    assert.equal(parsePositivePesewas(-10), null);
    assert.equal(parsePositivePesewas(''), null);
    assert.equal(parsePositivePesewas(null), null);
    assert.equal(parsePositivePesewas(undefined), null);
    assert.equal(parsePositivePesewas(true), null);
    assert.equal(parsePositivePesewas('abc'), null);
  });

  await test('Pending order cannot be accepted', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_pending', {
      id: 'ord_pending',
      reference: 'ord_pending',
      paymentReference: 'ord_pending',
      status: 'pending',
      paymentStatus: 'pending',
      verifiedByBackend: false,
      amount: 40.5,
    });
    const res = await h.callStatus('ord_pending', 'processing');
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.blocked, true);
    assert.equal(res.body.badge, 'PAYMENT NOT VERIFIED');
    assert.equal(h.state.collections.orders.get('ord_pending')?.data.status, 'pending');
  });

  await test('Unpaid order cannot be delivered', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_unpaid', makeVerifiedOrder('ord_unpaid', {
      status: 'pending',
      paymentStatus: 'pending',
      verifiedByBackend: false,
      amountPaid: undefined,
    }));
    const res = await h.callStatus('ord_unpaid', 'delivered');
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.blocked, true);
    assert.equal(h.state.commissionIncrementEvents.length, 0);
  });

  await test('GHS 0.10 payment cannot satisfy GHS 40.50 order', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_incident', makeVerifiedOrder('ord_incident', {
      amount: 40.5,
      amountPaid: 0.1,
    }));
    const res = await h.callStatus('ord_incident', 'delivered');
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'UNDERPAID');
    assert.equal(res.body.badge, 'UNDERPAID');
    assert.equal(res.body.paymentGate.expectedPesewas, 4050);
    assert.equal(res.body.paymentGate.paidPesewas, 10);
    assert.equal(h.state.commissionIncrementEvents.length, 0);
  });

  await test('GHS 40.49 payment cannot satisfy GHS 40.50 order (zero tolerance)', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_short1p', makeVerifiedOrder('ord_short1p', {
      amount: 40.5,
      amountPaid: 40.49,
    }));
    const res = await h.callStatus('ord_short1p', 'processing');
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'UNDERPAID');
  });

  await test('Missing paymentStatus rejected even if status says success', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_no_ps', makeVerifiedOrder('ord_no_ps', {
      status: 'success',
      paymentStatus: undefined,
    }));
    const res = await h.callStatus('ord_no_ps', 'delivered');
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'PAYMENT_NOT_VERIFIED');
  });

  await test('Missing or falsy verifiedByBackend rejected', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_no_vb', makeVerifiedOrder('ord_no_vb', { verifiedByBackend: undefined }));
    h.seed('orders', 'ord_str_vb', makeVerifiedOrder('ord_str_vb', { verifiedByBackend: 'true' }));
    assert.equal((await h.callStatus('ord_no_vb', 'processing')).statusCode, 403);
    assert.equal((await h.callStatus('ord_str_vb', 'processing')).statusCode, 403);
  });

  await test('Missing amount or amountPaid rejected', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_no_amt', makeVerifiedOrder('ord_no_amt', { amount: undefined }));
    h.seed('orders', 'ord_no_paid', makeVerifiedOrder('ord_no_paid', { amountPaid: undefined }));
    assert.equal((await h.callStatus('ord_no_amt', 'processing')).body.code, 'MISSING_EXPECTED_AMOUNT');
    assert.equal((await h.callStatus('ord_no_paid', 'processing')).body.code, 'MISSING_PAID_AMOUNT');
  });

  await test('Wrong currency or missing currency rejected', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_usd', makeVerifiedOrder('ord_usd', { currency: 'USD' }));
    h.seed('orders', 'ord_nocurr', makeVerifiedOrder('ord_nocurr', { currency: undefined }));
    assert.equal((await h.callStatus('ord_usd', 'processing')).body.code, 'INVALID_CURRENCY');
    assert.equal((await h.callStatus('ord_nocurr', 'processing')).body.code, 'INVALID_CURRENCY');
  });

  await test('Payment reference mismatch or missing reference rejected', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_ref_bad', makeVerifiedOrder('ord_ref_bad', { paymentReference: 'OTHER_ORDER_REF' }));
    h.seed('orders', 'ord_ref_missing', makeVerifiedOrder('ord_ref_missing', { paymentReference: '' }));
    h.seed('orders', 'ord_ref_conflict', makeVerifiedOrder('ord_ref_conflict', { paystackReference: 'STOLEN_REF' }));
    assert.equal((await h.callStatus('ord_ref_bad', 'delivered')).body.code, 'REFERENCE_MISMATCH');
    assert.equal((await h.callStatus('ord_ref_missing', 'delivered')).body.code, 'REFERENCE_MISMATCH');
    assert.equal((await h.callStatus('ord_ref_conflict', 'delivered')).body.code, 'REFERENCE_MISMATCH');
  });

  await test('Declined and cancelled orders cannot be delivered', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_declined', makeVerifiedOrder('ord_declined', { status: 'declined' }));
    h.seed('orders', 'ord_cancelled', makeVerifiedOrder('ord_cancelled', { status: 'cancelled' }));
    h.seed('orders', 'ord_failed', makeVerifiedOrder('ord_failed', { status: 'failed' }));
    assert.equal((await h.callStatus('ord_declined', 'delivered')).statusCode, 409);
    assert.equal((await h.callStatus('ord_cancelled', 'delivered')).statusCode, 409);
    assert.equal((await h.callStatus('ord_failed', 'delivered')).statusCode, 409);
  });

  await test('Standard order cannot bypass payment gate via agentUnlockAction', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_spoof', {
      id: 'ord_spoof',
      reference: 'ord_spoof',
      paymentReference: 'ord_spoof',
      status: 'pending',
      paymentStatus: 'pending',
      amount: 40.5,
      bundle: 'MTN 8GB',
    });
    const res = await h.callStatus('ord_spoof', 'delivered', { agentUnlockAction: 'grant' });
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'AGENT_UNLOCK_ACTION_FORBIDDEN');
  });

  await test('Direct gate check returns exact reason and pesewas for underpayment', () => {
    const g = evaluateOrderPaymentGate(makeVerifiedOrder('x', { amount: 40.5, amountPaid: 0.1 }));
    assert.equal(g.allowed, false);
    assert.equal(g.code, 'UNDERPAID');
    assert.equal(g.badge, 'UNDERPAID');
    assert.match(g.reason, /0\.10/);
    assert.match(g.reason, /40\.50/);
  });

  // === Phase 1.1 Commission Atomicity & Security Corrections Suite ===

  await test('P1.1-1: Timeout AFTER successful atomic commit reconciles without double credit', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_timeout_ok', makeVerifiedOrder('ord_timeout_ok'));
    h.seed('agent_orders', 'ord_timeout_ok', makeVerifiedOrder('ord_timeout_ok'));
    h.setAgentBalance('agent_1', 20.0);
    h.state.commitThenTimeout = true;

    const res = await h.callStatus('ord_timeout_ok', 'delivered');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.reconciledFromTimeout, true);
    assert.equal(res.body.profitCredited, 3.5);
    assert.equal(h.getAgentBalance('agent_1'), 23.5);
    assert.equal(h.state.collections.agent_commissions.get('ord_timeout_ok')?.data.status, 'credited');
    assert.equal(h.state.collections.agent_commissions.size, 1);

    // Follow-up retry must NOT credit again
    const retry = await h.callStatus('ord_timeout_ok', 'delivered');
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.body.profitCredited, 0);
    assert.equal(h.getAgentBalance('agent_1'), 23.5);
    assert.equal(h.state.commissionIncrementEvents.length, 1);
  });

  await test('P1.1-2: Server interruption / ambiguous commit returns 503 and never resets profit_credited', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_ambig', makeVerifiedOrder('ord_ambig'));
    h.setAgentBalance('agent_1', 15.0);
    h.state.commitThenTimeout = true;
    // Simulate both reconciliation reads failing right after timeout (after initial getDoc succeeds)
    h.state.armReconcileFailuresAfterTimeout = 2;

    const res = await h.callStatus('ord_ambig', 'delivered');
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, 'COMMIT_OUTCOME_AMBIGUOUS');
    assert.equal(res.body.retryable, true);
    // Crucial: profit_credited was NEVER rolled back to false!
    assert.equal(h.state.collections.orders.get('ord_ambig')?.data.profit_credited, true);
    assert.equal(h.getAgentBalance('agent_1'), 18.5);

    // Subsequent retry sees the committed ledger and returns profitCredited: 0
    const retry = await h.callStatus('ord_ambig', 'delivered');
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.body.profitCredited, 0);
    assert.equal(h.getAgentBalance('agent_1'), 18.5);
    assert.equal(h.state.commissionIncrementEvents.length, 1);
  });

  await test('P1.1-3: Concurrent delivery requests credit commission strictly once with 1 ledger doc', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_conc', makeVerifiedOrder('ord_conc'));
    h.seed('agent_orders', 'ord_conc', makeVerifiedOrder('ord_conc'));
    h.setAgentBalance('agent_1', 10.0);

    const results = await Promise.all([
      h.callStatus('ord_conc', 'delivered'),
      h.callStatus('ord_conc', 'delivered'),
      h.callStatus('ord_conc', 'delivered'),
      h.callStatus('ord_conc', 'delivered'),
    ]);

    for (const r of results) {
      assert.equal(r.statusCode, 200);
    }
    const totalCreditedReturned = results.reduce((sum, r) => sum + Number(r.body.profitCredited || 0), 0);
    assert.equal(totalCreditedReturned, 3.5);
    assert.equal(h.getAgentBalance('agent_1'), 13.5);
    assert.equal(h.state.commissionIncrementEvents.length, 1);
    assert.equal(h.state.collections.agent_commissions.size, 1);
    assert.equal(h.state.collections.agent_commissions.get('ord_conc')?.data.creditCount, 1);
  });

  await test('P1.1-4: Duplicate commission transaction race (ALREADY_EXISTS) returns idempotent 200', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_race', makeVerifiedOrder('ord_race'));
    h.setAgentBalance('agent_1', 5.0);
    h.state.simulateRaceCreateBeforeNextCommit = true;

    const res = await h.callStatus('ord_race', 'delivered');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.alreadyCredited, true);
    assert.equal(res.body.profitCredited, 0);
    assert.equal(h.getAgentBalance('agent_1'), 8.5);
    assert.equal(h.state.commissionIncrementEvents.length, 1);
    assert.equal(h.state.collections.agent_commissions.size, 1);
  });

  await test('P1.1-5: Commission reversal failure aborts atomically leaving balance and ledger intact', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_rev_fail', makeVerifiedOrder('ord_rev_fail'));
    h.seed('agent_orders', 'ord_rev_fail', makeVerifiedOrder('ord_rev_fail'));
    h.setAgentBalance('agent_1', 10.0);

    const delRes = await h.callStatus('ord_rev_fail', 'delivered');
    assert.equal(delRes.statusCode, 200);
    assert.equal(h.getAgentBalance('agent_1'), 13.5);

    // Abort reversal commit (HTTP 500 -> ambiguous outcome check -> safe retryable 503)
    h.state.failNextCommit = true;
    const revFail = await h.callStatus('ord_rev_fail', 'accepted', { revertAgentProfit: true });
    assert.equal(revFail.statusCode, 503);
    assert.equal(revFail.body.code, 'COMMIT_OUTCOME_AMBIGUOUS');
    assert.equal(revFail.body.retryable, true);
    // Everything must remain in the credited state
    assert.equal(h.state.collections.orders.get('ord_rev_fail')?.data.profit_credited, true);
    assert.equal(h.state.collections.agent_commissions.get('ord_rev_fail')?.data.status, 'credited');
    assert.equal(h.getAgentBalance('agent_1'), 13.5);
  });

  await test('P1.1-6: Duplicate commission reversal rejected cleanly with 409', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_rev_dup', makeVerifiedOrder('ord_rev_dup'));
    h.seed('agent_orders', 'ord_rev_dup', makeVerifiedOrder('ord_rev_dup'));
    h.setAgentBalance('agent_1', 10.0);

    assert.equal((await h.callStatus('ord_rev_dup', 'delivered')).statusCode, 200);
    assert.equal(h.getAgentBalance('agent_1'), 13.5);

    const rev1 = await h.callStatus('ord_rev_dup', 'accepted', { revertAgentProfit: true });
    assert.equal(rev1.statusCode, 200);
    assert.equal(rev1.body.profitReverted, 3.5);
    assert.equal(h.getAgentBalance('agent_1'), 10.0);
    assert.equal(h.state.collections.agent_commissions.get('ord_rev_dup')?.data.status, 'reversed');

    const rev2 = await h.callStatus('ord_rev_dup', 'accepted', { revertAgentProfit: true });
    assert.equal(rev2.statusCode, 409);
    assert.equal(rev2.body.code, 'COMMISSION_NOT_CREDITED');
    assert.equal(h.getAgentBalance('agent_1'), 10.0);
  });

  await test('P1.1-7: Failed atomic commit on delivery leaves order and balance untouched for clean retry', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_retry', makeVerifiedOrder('ord_retry'));
    h.setAgentBalance('agent_1', 5.0);
    h.state.failNextCommit = true;

    const failedDelivery = await h.callStatus('ord_retry', 'delivered');
    assert.equal(failedDelivery.statusCode, 503);
    assert.equal(failedDelivery.body.code, 'COMMIT_OUTCOME_AMBIGUOUS');
    assert.equal(failedDelivery.body.retryable, true);
    assert.equal(h.state.collections.orders.get('ord_retry')?.data.profit_credited, false);
    assert.equal(h.state.collections.agent_commissions.has('ord_retry'), false);
    assert.equal(h.getAgentBalance('agent_1'), 5.0);

    const retry = await h.callStatus('ord_retry', 'delivered');
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.body.profitCredited, 3.5);
    assert.equal(h.getAgentBalance('agent_1'), 8.5);
    assert.equal(h.state.collections.agent_commissions.get('ord_retry')?.data.status, 'credited');
  });

  await test('P1.1-8: Manual agent unlock grant & relock create atomic immutable audit logs and stamps', async () => {
    const h = createMockHarness();
    h.seed('orders', 'ord_unlock', {
      id: 'ord_unlock',
      reference: 'ord_unlock',
      paymentReference: 'ord_unlock',
      serviceType: 'agent_unlock',
      bundle: 'AGENT ACCESS UNLOCK',
      userId: 'user_abc',
      email: 'newagent@example.com',
      status: 'pending',
      paymentStatus: 'pending',
      verifiedByBackend: false,
      amount: 45,
      agentId: 'agent_should_not_credit',
      agent_profit: 99,
    });

    // Normal processing without explicit manual grant is still blocked
    const normalProc = await h.callStatus('ord_unlock', 'processing');
    assert.equal(normalProc.statusCode, 403);

    // Explicit manual grant creates user doc + audit_logs entry atomically with zero commission
    const grantRes = await h.callStatus('ord_unlock', 'delivered', {
      agentUnlockAction: 'grant',
      adminEmail: 'jeffreybonneya@gmail.com',
      adminUid: 'uid_admin_jeff',
    });
    assert.equal(grantRes.statusCode, 200);
    assert.equal(grantRes.body.agentUnlocked, true);
    assert.equal(grantRes.body.profitCredited, 0);
    assert.equal(h.state.collections.users.get('user_abc')?.data.isAgent, true);
    assert.equal(h.state.collections.users.get('user_abc')?.data.manualUnlockBy, 'jeffreybonneya@gmail.com');
    assert.equal(h.state.collections.users.get('user_abc')?.data.manualUnlockPaymentBypassed, true);
    assert.equal(h.state.collections.orders.get('ord_unlock')?.data.manualUnlockBy, 'jeffreybonneya@gmail.com');
    assert.equal(h.state.commissionIncrementEvents.length, 0);

    // Verify grant audit log
    assert.equal(h.state.collections.audit_logs.size, 1);
    const grantAudit = Array.from(h.state.collections.audit_logs.values())[0].data;
    assert.equal(grantAudit.action, 'manual_agent_unlock_grant');
    assert.equal(grantAudit.adminEmail, 'jeffreybonneya@gmail.com');
    assert.equal(grantAudit.adminUid, 'uid_admin_jeff');
    assert.equal(grantAudit.targetUserId, 'user_abc');
    assert.equal(grantAudit.orderId, 'ord_unlock');
    assert.equal(grantAudit.paymentBypassed, true);
    assert.equal(grantAudit.previousIsAgent, false);
    assert.equal(grantAudit.newIsAgent, true);
    assert.equal(grantAudit.previousOrderStatus, 'pending');
    assert.equal(grantAudit.newOrderStatus, 'delivered');

    // Relock creates second immutable audit log entry
    const relockRes = await h.callStatus('ord_unlock', 'declined', {
      agentUnlockAction: 'relock',
      adminEmail: 'jeffreybonneya@gmail.com',
      adminUid: 'uid_admin_jeff',
    });
    assert.equal(relockRes.statusCode, 200);
    assert.equal(relockRes.body.agentRelocked, true);
    assert.equal(h.state.collections.users.get('user_abc')?.data.isAgent, false);
    assert.equal(h.state.collections.orders.get('ord_unlock')?.data.manualRelockBy, 'jeffreybonneya@gmail.com');
    assert.equal(h.state.collections.audit_logs.size, 2);
    const relockAudit = Array.from(h.state.collections.audit_logs.values())[1].data;
    assert.equal(relockAudit.action, 'manual_agent_unlock_relock');
    assert.equal(relockAudit.previousIsAgent, true);
    assert.equal(relockAudit.newIsAgent, false);
  });

  await test('P1.1-9: Static policy check on firestore.rules blocks forged agent_unlock, enforces email_verified, and locks audit_logs', () => {
    const rules = fs.readFileSync('firestore.rules', 'utf8');
    // email_verified required in isAdmin()
    assert.match(rules, /request\.auth\.token\.email_verified\s*==\s*true/);
    // Forged agent_unlock creation blocked on non-admin orders create
    assert.match(rules, /function isAgentUnlockOrderPayload\(data\)/);
    assert.match(rules, /!isAgentUnlockOrderPayload\(request\.resource\.data\)/);
    assert.match(rules, /!\('amountPaid' in request\.resource\.data\)/);
    // audit_logs strictly admin-only and immutable
    assert.match(rules, /match \/audit_logs\/\{logId\}[\s\S]*allow get:\s*if isValidId\(logId\) && isAdmin\(\);/);
    assert.match(rules, /match \/audit_logs\/\{logId\}[\s\S]*allow update, delete:\s*if false;/);
    // agent_commissions non-deletable
    assert.match(rules, /match \/agent_commissions\/\{orderId\}[\s\S]*allow delete:\s*if false;/);
  });

  await test('P1.1-10: Static policy check confirms AgentStore fallback removed, server uses emailVerified, and customer checkout compatible', () => {
    const agentStoreSrc = fs.readFileSync('src/components/AgentStore.tsx', 'utf8');
    assert.equal(
      agentStoreSrc.includes("setDoc(orderRef"),
      false,
      'AgentStore.tsx must not write agent_unlock orders directly to Firestore via setDoc'
    );
    assert.equal(
      agentStoreSrc.includes('AGENT ACCESS UNLOCK'),
      false,
      'AgentStore.tsx must not construct AGENT ACCESS UNLOCK Firestore documents client-side'
    );

    const serverSrc = fs.readFileSync('server.ts', 'utf8');
    assert.match(serverSrc, /emailVerified:\s*decoded\.email_verified\s*===\s*true/);
    assert.match(serverSrc, /function isAuthorizedAdminUser\(/);
    assert.match(serverSrc, /commitAdminFirestoreAtomic/);
    // Verify no route uses raw ADMIN_EMAILS_LIST.includes(...) anymore
    const rawIncludes = serverSrc.match(/ADMIN_EMAILS_LIST\.includes\(/g) || [];
    assert.equal(rawIncludes.length, 1, 'Only isAuthorizedAdminUser should call ADMIN_EMAILS_LIST.includes()');
    // Verify /api/agent-access/prepare-order no longer calls createPendingOrderViaRest
    const prepareIdx = serverSrc.indexOf("'/api/agent-access/prepare-order'");
    assert.ok(prepareIdx > -1, 'prepare-order route must exist');
    const prepareSlice = serverSrc.slice(prepareIdx, prepareIdx + 9500);
    assert.equal(prepareSlice.includes('createPendingOrderViaRest'), false);

    // Verify customer checkout compatibility: normal data bundle order has none of the blocked unlock fields
    const rules = fs.readFileSync('firestore.rules', 'utf8');
    assert.match(rules, /allow create: if isAdmin\(\) \|\| \(/);
    assert.match(rules, /request\.resource\.data\.status == 'pending'/);
    assert.match(rules, /request\.resource\.data\.get\('verifiedByBackend', false\) == false/);
  });

  console.log(`\nALL ${passed} PHASE 1 + PHASE 1.1 TESTS PASSED.`);
}

run().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
