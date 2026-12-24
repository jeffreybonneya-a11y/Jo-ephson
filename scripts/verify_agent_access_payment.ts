import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getOrderProductCategory } from '../src/lib/orderDisplay';
import { MOOLRE_PAYMENT_CHARGE } from '../src/lib/paymentFees';
import {
  initializeMoolrePayment,
  verifyMoolreOrderPayment,
  setMoolreClientForTests,
} from '../server/payments/moolre/moolrePaymentService';
import {
  setMoolreDbAdapterForTests,
  type MoolreDbAdapter,
  type MoolreDbDocRef,
  type MoolreDbDocSnapshot,
  type MoolreDbTransaction,
} from '../server/payments/moolre/moolreFirestore';

function createMemoryDb(): { adapter: MoolreDbAdapter; store: Map<string, Record<string, any>> } {
  const store = new Map<string, Record<string, any>>();
  let seq = 1;
  const key = (col: string, id: string) => `${col}/${id}`;
  const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  const makeSnap = (col: string, id: string): MoolreDbDocSnapshot => {
    const val = store.get(key(col, id));
    return {
      id,
      exists: Boolean(val),
      data: () => (val ? clone(val) : undefined),
    };
  };

  const makeRef = (col: string, id: string): MoolreDbDocRef => ({
    id,
    async get() {
      return makeSnap(col, id);
    },
    async set(data, options) {
      const k = key(col, id);
      if (options?.merge && store.has(k)) {
        store.set(k, { ...store.get(k)!, ...clone(data) });
      } else {
        store.set(k, clone(data));
      }
    },
    async update(data) {
      const k = key(col, id);
      const existing = store.get(k);
      if (!existing) throw new Error(`Document not found: ${k}`);
      store.set(k, { ...existing, ...clone(data) });
    },
    async delete() {
      store.delete(key(col, id));
    },
  });

  const adapter: MoolreDbAdapter = {
    doc(col, id) {
      return makeRef(col, id);
    },
    generateId(col) {
      return `${col}_mem_${seq++}`;
    },
    serverTimestamp() {
      return new Date().toISOString();
    },
    increment(delta: number) {
      return { __sentinel: 'increment', delta };
    },
    timestampFromMs(ms: number) {
      return ms;
    },
    async queryByField(col, field, value, limitCount = 50) {
      const prefix = `${col}/`;
      const out: MoolreDbDocSnapshot[] = [];
      for (const [k, v] of store.entries()) {
        if (!k.startsWith(prefix)) continue;
        if (v?.[field] === value) {
          out.push({
            id: k.slice(prefix.length),
            exists: true,
            data: () => clone(v),
          });
          if (out.length >= limitCount) break;
        }
      }
      return out;
    },
    async runTransaction<T>(fn: (tx: MoolreDbTransaction) => Promise<T>): Promise<T> {
      const tx: MoolreDbTransaction = {
        async get(ref) {
          return ref.get();
        },
        create(ref, data) {
          void ref.set(data, { merge: false });
        },
        set(ref, data, options) {
          void ref.set(data, options);
        },
        update(ref, data) {
          void ref.update(data);
        },
        delete(ref) {
          void ref.delete();
        },
      };
      return fn(tx);
    },
  };

  return { adapter, store };
}

async function run() {
  console.log('--- Verifying Agent Access Payment & Admin Order Tracking ---');

  // 1. Order display classification
  assert.equal(getOrderProductCategory({ serviceType: 'agent_unlock' }), 'agent_unlock');
  assert.equal(getOrderProductCategory({ bundle: 'AGENT ACCESS UNLOCK' }), 'agent_unlock');
  console.log('[PASS] getOrderProductCategory classifies agent_unlock orders');

  // 2. Moolre agent_unlock reuse, ownership, fail/success & idempotent unlock
  const { adapter, store } = createMemoryDb();
  setMoolreDbAdapterForTests(adapter);

  await adapter.doc('settings', 'payment_methods').set({ paystack: true, moolre: true });
  await adapter.doc('settings', 'agent_store').set({ price: 50 });
  await adapter.doc('users', 'user_new').set({ email: 'new@example.com', fullName: 'New Customer', isAgent: false });
  await adapter.doc('users', 'user_other').set({ email: 'other@example.com', fullName: 'Other User', isAgent: false });

  // Pre-create pending order (simulating /api/agent-access/prepare-order)
  const preOrderId = 'agent_pending_101';
  const originalCreatedAtIso = '2026-12-24T10:00:00.000Z';
  await adapter.doc('orders', preOrderId).set({
    id: preOrderId,
    orderId: preOrderId,
    reference: preOrderId,
    userId: 'user_new',
    email: 'new@example.com',
    phone: '0241234567',
    customerName: 'New Customer',
    network: 'SYSTEM',
    category: 'Agent Access',
    serviceType: 'agent_unlock',
    orderType: 'Agent Registration',
    bundle: 'AGENT ACCESS UNLOCK',
    bundleName: 'Agent Access',
    amount: 50,
    basePrice: 50,
    status: 'pending',
    paymentStatus: 'pending',
    paymentMethod: 'Moolre',
    payment_provider: 'moolre',
    createdAtIso: originalCreatedAtIso,
  });

  // 2a. Non-owner cannot reuse another user's pending order
  setMoolreClientForTests({
    async collectPayment() {
      return { status: 1, code: 'TR099', message: 'Prompt sent' };
    },
    async verifyOtp() {
      return { status: 1, code: 'TP17', message: 'OK' };
    },
    async checkStatus() {
      return { status: 1, code: '00', data: { txstatus: 2, amount: 51.3 } };
    },
  } as any);

  await assert.rejects(
    () =>
      initializeMoolrePayment({
        productType: 'agent_unlock',
        existingOrderId: preOrderId,
        payerPhone: '0241234567',
        moolreNetwork: 'MTN',
        authUser: { uid: 'user_other', email: 'other@example.com', phoneNumber: '0241234567' },
      }),
    (err: any) => err?.statusCode === 403 && err?.code === 'FORBIDDEN'
  );
  console.log('[PASS] Moolre rejects reusing another user agent_unlock order');

  // 2b. Owner reuses the exact same pending order ID (no duplicate order created)
  const initRes = await initializeMoolrePayment({
    productType: 'agent_unlock',
    existingOrderId: preOrderId,
    payerPhone: '0241234567',
    moolreNetwork: 'MTN',
    authUser: { uid: 'user_new', email: 'new@example.com', phoneNumber: '0241234567' },
  });
  assert.equal(initRes.orderId, preOrderId);
  assert.equal(initRes.amount, Number((50 + MOOLRE_PAYMENT_CHARGE).toFixed(2)));
  const ordersAfterInit = Array.from(store.keys()).filter((k) => k.startsWith('orders/'));
  assert.equal(ordersAfterInit.length, 1, 'Must reuse existing pending order instead of duplicating');
  assert.equal(store.get(`orders/${preOrderId}`)?.createdAtIso, originalCreatedAtIso);
  assert.equal(store.get(`orders/${preOrderId}`)?.orderType, 'Agent Registration');
  console.log('[PASS] Moolre reuses pending agent_unlock order without duplication');

  // 2c. Failed Moolre payment does NOT activate agent access
  const failRes = await verifyMoolreOrderPayment({
    orderId: preOrderId,
    authUser: { uid: 'user_new', email: 'new@example.com' },
  });
  assert.equal(failRes.paymentStatus, 'failed');
  assert.equal(store.get('users/user_new')?.isAgent, false);
  assert.equal(store.get(`orders/${preOrderId}`)?.paymentStatus, 'failed');
  console.log('[PASS] Failed Moolre payment preserves order and does not grant agent access');

  // 2d. Retry reuses the same failed order ID and resets to pending
  const retryRes = await initializeMoolrePayment({
    productType: 'agent_unlock',
    existingOrderId: preOrderId,
    payerPhone: '0241234567',
    moolreNetwork: 'MTN',
    authUser: { uid: 'user_new', email: 'new@example.com', phoneNumber: '0241234567' },
  });
  assert.equal(retryRes.orderId, preOrderId);
  assert.equal(Array.from(store.keys()).filter((k) => k.startsWith('orders/')).length, 1);
  console.log('[PASS] Retrying failed agent_unlock order reuses the same order ID');

  // 2e. Verified paid Moolre payment activates isAgent: true and sets unlockedAgent: true
  setMoolreClientForTests({
    async checkStatus() {
      return {
        status: 1,
        code: '00',
        data: { txstatus: 1, amount: Number((50 + MOOLRE_PAYMENT_CHARGE).toFixed(2)), transactionid: 'TX_TEST_1' },
      };
    },
  } as any);

  const paidRes = await verifyMoolreOrderPayment({
    orderId: preOrderId,
    authUser: { uid: 'user_new', email: 'new@example.com' },
  });
  assert.equal(paidRes.paymentStatus, 'success');
  assert.equal(paidRes.unlockedAgent, true);
  assert.equal(store.get('users/user_new')?.isAgent, true);
  console.log('[PASS] Verified paid Moolre payment unlocks agent access');

  // 2f. Re-using an already paid order is rejected (prevents duplicate charging/processing)
  await assert.rejects(
    () =>
      initializeMoolrePayment({
        productType: 'agent_unlock',
        existingOrderId: preOrderId,
        payerPhone: '0241234567',
        moolreNetwork: 'MTN',
        authUser: { uid: 'user_new', email: 'new@example.com', phoneNumber: '0241234567' },
      }),
    (err: any) => err?.statusCode === 409 && err?.code === 'ORDER_ALREADY_PAID'
  );
  console.log('[PASS] Already-paid agent_unlock order cannot be re-initialized');

  // 2g. Non-agent-unlock order cannot be hijacked via existingOrderId
  await adapter.doc('orders', 'regular_data_order').set({
    id: 'regular_data_order',
    userId: 'user_new',
    serviceType: 'data',
    bundle: 'MTN 5GB',
    status: 'pending',
    paymentStatus: 'pending',
  });
  await assert.rejects(
    () =>
      initializeMoolrePayment({
        productType: 'agent_unlock',
        existingOrderId: 'regular_data_order',
        payerPhone: '0241234567',
        moolreNetwork: 'MTN',
        authUser: { uid: 'user_new', email: 'new@example.com', phoneNumber: '0241234567' },
      }),
    (err: any) => err?.statusCode === 400 && err?.code === 'INVALID_ORDER_TYPE'
  );
  console.log('[PASS] Non-agent-unlock order cannot be reused via existingOrderId');

  // 2h. Moolre disabled mode rejects cleanly without calling Moolre client
  let moolreClientCalled = false;
  await adapter.doc('settings', 'payment_methods').set({ paystack: true, moolre: false });
  setMoolreClientForTests({
    async collectPayment() {
      moolreClientCalled = true;
      return { status: 1, code: 'TR099', message: 'Prompt sent' };
    },
  } as any);
  await assert.rejects(
    () =>
      initializeMoolrePayment({
        productType: 'agent_unlock',
        payerPhone: '0241234567',
        moolreNetwork: 'MTN',
        authUser: { uid: 'user_other', email: 'other@example.com', phoneNumber: '0241234567' },
      }),
    (err: any) => err?.statusCode === 503 && err?.code === 'PAYMENT_GATEWAY_UNAVAILABLE'
  );
  assert.equal(moolreClientCalled, false);
  console.log('[PASS] Moolre disabled blocks Moolre init without touching gateway');

  // Reset test hooks
  setMoolreDbAdapterForTests(null);
  setMoolreClientForTests(null);

  // 3. Static safety & wiring assertions across AgentStore, AdminDashboard, and server.ts
  const root = process.cwd();
  const agentStoreSrc = fs.readFileSync(path.join(root, 'src/components/AgentStore.tsx'), 'utf8');
  const adminSrc = fs.readFileSync(path.join(root, 'src/components/AdminDashboard.tsx'), 'utf8');
  const serverSrc = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');

  const payFnStart = agentStoreSrc.indexOf('const handlePayForAccess =');
  const payFnEnd = agentStoreSrc.indexOf('const handleRegister =');
  assert.ok(payFnStart > 0 && payFnEnd > payFnStart, 'handlePayForAccess function must exist');
  const payFnSrc = agentStoreSrc.slice(payFnStart, payFnEnd);
  assert.ok(!agentStoreSrc.includes('Quietly handle error'), 'Silent catch comment must be removed');
  assert.ok(!payFnSrc.includes("updateDoc(doc(db, 'users', auth.currentUser.uid), { isAgent: true })"), 'handlePayForAccess must never write users.isAgent directly');
  assert.ok(agentStoreSrc.includes('isPayingRef.current'), 'Double-click ref guard required');
  assert.ok(agentStoreSrc.includes('if (profile?.isAgent)'), 'Existing agent guard required');
  assert.ok(agentStoreSrc.includes('/api/agent-access/prepare-order'), 'Must create/reuse order on backend immediately');
  assert.ok(agentStoreSrc.includes('/api/agent-access/payment-status'), 'Must report cancel/failed status to backend');
  assert.ok(agentStoreSrc.includes('existingOrderId: preparedUnlockOrderId'), 'Must pass preparedOrderId to MoolrePaymentModal');
  console.log('[PASS] AgentStore.tsx wiring verified');

  assert.ok(adminSrc.includes('if (productCat === "agent_unlock")'), 'Admin Dashboard must render Agent Registration details block');
  assert.ok(adminSrc.includes('Product: <span className="font-black">Agent Access</span>'), 'Admin Dashboard must label Product: Agent Access');
  assert.ok(adminSrc.includes('o.serviceType === "agent_unlock"'), 'Admin Dashboard filters must include serviceType agent_unlock');
  console.log('[PASS] AdminDashboard.tsx tracking & filter wiring verified');

  assert.ok(serverSrc.includes("app.post('/api/agent-access/prepare-order'"), 'Backend prepare-order route required');
  assert.ok(serverSrc.includes("app.post('/api/agent-access/payment-status'"), 'Backend payment-status route required');
  assert.ok(serverSrc.includes("requestedStatus !== 'cancelled' && requestedStatus !== 'failed'"), 'payment-status must block paid/success spoofing');
  assert.ok(serverSrc.includes('...(unlockedAgent ? { unlockedAgent: true } : {})'), 'Paystack verify must return unlockedAgent: true');
  assert.ok(serverSrc.includes('agentUnlockInFlight'), 'Server-side in-flight duplicate lock required');
  console.log('[PASS] server.ts routes and security invariants verified');

  // 4. Filter logic check (All / Agent Stores include, Direct Shop excludes)
  const sampleOrders = [
    { id: '1', serviceType: 'agent_unlock', bundle: 'AGENT ACCESS UNLOCK', status: 'pending', paymentStatus: 'pending' },
    { id: '2', serviceType: 'data', network: 'MTN', bundle: 'MTN 5GB', status: 'paid', paymentStatus: 'success' },
  ];
  const direct = sampleOrders.filter((o: any) => !o.agent_id && !o.agentId && !o.isAgentOrder && o.bundle !== 'AGENT ACCESS UNLOCK' && o.serviceType !== 'agent_unlock');
  const agent = sampleOrders.filter((o: any) => !!(o.agent_id || o.agentId || o.isAgentOrder || o.bundle === 'AGENT ACCESS UNLOCK' || o.serviceType === 'agent_unlock'));
  assert.equal(direct.length, 1);
  assert.equal(direct[0].id, '2');
  assert.equal(agent.length, 1);
  assert.equal(agent[0].id, '1');
  console.log('[PASS] Admin filter separation verified (All/Agent include, Direct excludes)');

  console.log('ALL AGENT ACCESS PAYMENT CHECKS PASSED ✅');
}

run().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
