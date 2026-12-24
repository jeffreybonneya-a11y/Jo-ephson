import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

process.env.DATAGHANA_DISABLE_AUTOSTART = '1';

import {
  getOrderProductCategory,
  shouldShowFcDetails,
  getPcGameDisplay,
} from '../src/lib/orderDisplay';
import { isFcOrCoinsOrder } from '../src/lib/orderDeduplication';
import { getPcGameCatalogItem, isPcGameIdentifier } from '../src/lib/pcGamesCatalog';
import {
  setMoolreDbAdapterForTests,
  type MoolreDbAdapter,
  type MoolreDbDocRef,
  type MoolreDbDocSnapshot,
  type MoolreDbTransaction,
} from '../server/payments/moolre/moolreFirestore';
import {
  setMoolreClientForTests,
  initializeMoolrePayment,
  verifyMoolreOrderPayment,
} from '../server/payments/moolre/moolrePaymentService';
import type { MoolreClientInterface } from '../server/payments/moolre/moolreClient';

function createMockDb(): { adapter: MoolreDbAdapter; store: Map<string, Record<string, any>> } {
  const store = new Map<string, Record<string, any>>();
  let idSeq = 1;
  const key = (col: string, id: string) => `${col}/${id}`;
  const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const applySentinels = (obj: Record<string, any>) => {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === 'object' && v.__sentinel === 'serverTimestamp') {
        out[k] = new Date().toISOString();
      } else if (v && typeof v === 'object' && v.__sentinel === 'increment') {
        out[k] = v.delta;
      } else if (v && typeof v === 'object' && v.__sentinel === 'timestampFromMs') {
        out[k] = v.ms;
      } else {
        out[k] = clone(v);
      }
    }
    return out;
  };
  const makeSnap = (col: string, id: string): MoolreDbDocSnapshot => {
    const existing = store.get(key(col, id));
    return {
      id,
      exists: Boolean(existing),
      data: () => (existing ? clone(existing) : undefined),
    };
  };
  const makeRef = (col: string, id: string): MoolreDbDocRef => ({
    id,
    get: async () => makeSnap(col, id),
    set: async (data, opts) => {
      const k = key(col, id);
      const clean = applySentinels(data);
      store.set(k, opts?.merge && store.has(k) ? { ...store.get(k)!, ...clean } : clean);
    },
    update: async (data) => {
      const k = key(col, id);
      const existing = store.get(k);
      if (!existing) throw new Error(`Missing doc: ${k}`);
      store.set(k, { ...existing, ...applySentinels(data) });
    },
    delete: async () => {
      store.delete(key(col, id));
    },
  });

  const adapter: MoolreDbAdapter = {
    doc: (col, id) => makeRef(col, id),
    generateId: (col) => `${col.slice(0, 3)}_pcg_${String(idSeq++).padStart(4, '0')}`,
    async queryByField(col, field, value, limit = 50) {
      const results: MoolreDbDocSnapshot[] = [];
      for (const [k, doc] of store.entries()) {
        if (!k.startsWith(`${col}/`)) continue;
        if (doc[field] === value) {
          results.push(makeSnap(col, k.slice(col.length + 1)));
          if (results.length >= limit) break;
        }
      }
      return results;
    },
    async runTransaction<T>(fn: (tx: MoolreDbTransaction) => Promise<T>): Promise<T> {
      const tx: MoolreDbTransaction = {
        get: (r) => r.get(),
        set: (r, d, o) => r.set(d, o),
        update: (r, d) => r.update(d),
        create: (r, d) => r.set(d, { merge: false }),
        delete: (r) => r.delete(),
      };
      return fn(tx);
    },
    serverTimestamp: () => ({ __sentinel: 'serverTimestamp' }),
    increment: (delta) => ({ __sentinel: 'increment', delta }),
    timestampFromMs: (ms) => ({ __sentinel: 'timestampFromMs', ms }),
  };
  return { adapter, store };
}

async function run() {
  let passed = 0;
  const check = async (name: string, fn: () => void | Promise<void>) => {
    await fn();
    passed++;
    console.log(`PASS [${passed}]: ${name}`);
  };

  const { adapter, store } = createMockDb();
  let nextTxStatus = 0;
  let lastPaidAmount = '51.30';

  const mockClient: MoolreClientInterface = {
    async collectPayment(req) {
      lastPaidAmount = req.amount;
      return { status: 1, code: 'TR099', message: 'Prompt sent', data: { externalref: req.externalref } };
    },
    async checkStatus(params) {
      return {
        status: 1,
        code: 'TS01',
        message: 'ok',
        data: {
          txstatus: nextTxStatus,
          amount: lastPaidAmount,
          currency: 'GHS',
          externalref: params.id,
          transactionid: 'TX_MOCK_PC_001',
        },
      };
    },
  };

  setMoolreDbAdapterForTests(adapter);
  setMoolreClientForTests(mockClient);

  try {
    // 1. CheckoutForm does not auto-submit PC Games to Paystack
    await check('CheckoutForm removes PC Games auto-submit & redirect takeover', () => {
      const src = fs.readFileSync(path.join(process.cwd(), 'src/components/CheckoutForm.tsx'), 'utf8');
      assert.ok(!src.includes('bundle?.network === "PC Games" &&\n      !isServiceUnavailable'), 'Auto-submit useEffect must be removed');
      assert.ok(!src.includes('bundle.network === "PC Games" && isSubmitting'), 'PC Games redirect takeover must be removed');
      assert.ok(src.includes("productType: isPcGame ? 'pc_game' : 'data'"), 'Moolre must receive pc_game productType');
      assert.ok(src.includes('Product Category'), 'PC Games should render locked Product Category instead of telecom dropdown');
      assert.ok(src.includes('awaiting admin delivery'), 'PC Games success text must reflect manual admin delivery');
    });

    // 2. Shared classifier treats PC Games as pc_game only
    await check('PC Games classify strictly as pc_game and never show FC Details', () => {
      const order = {
        id: 'ord_pc_1',
        network: 'PC Games',
        category: 'FC 26',
        serviceType: 'pc_games',
        bundle: 'FC 26 PC Game',
        bundleId: 'fc_26_pc_game',
        phone: '0541234567',
        amount: 50,
        fcUserId: 'STALE',
        fcUsername: 'STALE',
      };
      assert.equal(isPcGameIdentifier({ recipientNetwork: 'PC Games', bundleId: 'fc_26_pc_game' }), true);
      assert.equal(getOrderProductCategory(order), 'pc_game');
      assert.equal(shouldShowFcDetails(order), false);
      assert.equal(isFcOrCoinsOrder(order), false);
      const pc = getPcGameDisplay(order);
      assert.equal(pc.gameName, 'FC 26 PC Game');
      assert.equal(pc.category, 'FC 26');
    });

    // 3. Moolre resolves fc_26_pc_game from catalog when Firestore bundles doc is absent
    await check('Moolre resolves fc_26_pc_game authoritatively via productType pc_game', async () => {
      const res = await initializeMoolrePayment({
        productType: 'pc_game',
        bundleId: 'fc_26_pc_game',
        recipientNetwork: 'PC Games',
        recipientPhone: '0541234567',
        payerPhone: '0541234567',
        moolreNetwork: 'MTN',
        fcUserId: 'SHOULD_IGNORE',
        fcUsername: 'SHOULD_IGNORE',
        authUser: null,
      });
      assert.equal(res.success, true);
      assert.equal(res.amount, 51.3);
      assert.equal(res.status, 'pending');
      assert.equal(res.fulfillmentStatus, 'AWAITING_FULFILLMENT');

      const doc = store.get(`orders/${res.orderId}`);
      assert.ok(doc);
      assert.equal(doc.network, 'PC Games');
      assert.equal(doc.serviceType, 'pc_games');
      assert.equal(doc.bundle, 'FC 26 PC Game');
      assert.equal(doc.phone, '0541234567');
      assert.equal(doc.basePrice, 50);
      assert.equal(doc.hiddenFee, 1.3);
      assert.equal(doc.paymentCharge, 1.3);
      assert.equal(doc.paymentChargeLabel, 'Moolre Payment Charge');
      assert.equal(doc.amount, 51.3);
      assert.equal(doc.fastDelivery, false);
      assert.equal(doc.fcUserId, undefined);
      assert.equal(doc.fcUsername, undefined);
    });

    // 4. Legacy productType='data' with PC Games network still works
    await check('Moolre legacy productType=data routes PC Games safely', async () => {
      const res = await initializeMoolrePayment({
        productType: 'data',
        bundleId: 'fc_26_pc_game',
        recipientNetwork: 'PC Games',
        recipientPhone: '0541234567',
        payerPhone: '0541234567',
        moolreNetwork: 'MTN',
        authUser: null,
      });
      assert.equal(res.success, true);
      assert.equal(res.amount, 51.3);
      const doc = store.get(`orders/${res.orderId}`);
      assert.equal(doc?.serviceType, 'pc_games');
      assert.equal(doc?.network, 'PC Games');
    });

    // 5. Payment verification marks paid ONLY and does NOT auto-deliver PC Games
    await check('Moolre payment confirmation keeps PC Game awaiting manual admin delivery', async () => {
      const init = await initializeMoolrePayment({
        productType: 'pc_game',
        bundleId: 'fc_26_pc_game',
        recipientNetwork: 'PC Games',
        recipientPhone: '0541234567',
        payerPhone: '0541234567',
        moolreNetwork: 'MTN',
        authUser: null,
      });
      nextTxStatus = 1;
      const verified = await verifyMoolreOrderPayment({
        orderId: init.orderId,
        orderAccessToken: init.orderAccessToken,
      });
      assert.equal(verified.paymentStatus, 'success');
      assert.equal(verified.status, 'paid');
      assert.notEqual(verified.status, 'delivered');
      assert.equal(verified.fulfillmentStatus, 'AWAITING_FULFILLMENT');
      nextTxStatus = 0;
    });

    // 6. Firestore bundles doc overrides catalog price authoritatively
    await check('Firestore bundles price overrides built-in catalog price', async () => {
      await adapter.doc('bundles', 'fc_26_pc_game').set({
        name: 'FC 26 PC Game',
        dataAmount: 'FC 26 PC Game',
        network: 'PC Games',
        category: 'FC 26',
        price: 65,
        active: true,
      });
      const res = await initializeMoolrePayment({
        productType: 'pc_game',
        bundleId: 'fc_26_pc_game',
        recipientNetwork: 'PC Games',
        recipientPhone: '0541234567',
        payerPhone: '0541234567',
        moolreNetwork: 'MTN',
        authUser: null,
      });
      assert.equal(res.amount, 66.3);
    });

    // 7. Unavailable PC Game (active: false) is rejected
    await check('Unavailable PC Game in Firestore is rejected', async () => {
      await adapter.doc('bundles', 'fc_26_pc_game').set({
        name: 'FC 26 PC Game',
        network: 'PC Games',
        price: 65,
        active: false,
      });
      await assert.rejects(
        () =>
          initializeMoolrePayment({
            productType: 'pc_game',
            bundleId: 'fc_26_pc_game',
            recipientNetwork: 'PC Games',
            recipientPhone: '0541234567',
            payerPhone: '0541234567',
            moolreNetwork: 'MTN',
            authUser: null,
          }),
        (err: any) => err?.code === 'GAME_UNAVAILABLE'
      );
      await adapter.doc('bundles', 'fc_26_pc_game').delete();
    });

    // 8. Out-of-stock pc_games service blocks purchase
    await check('Out-of-stock service_status/pc_games blocks purchase', async () => {
      await adapter.doc('service_status', 'pc_games').set({ inStock: false, status: 'out_of_stock' });
      await assert.rejects(
        () =>
          initializeMoolrePayment({
            productType: 'pc_game',
            bundleId: 'fc_26_pc_game',
            recipientNetwork: 'PC Games',
            recipientPhone: '0541234567',
            payerPhone: '0541234567',
            moolreNetwork: 'MTN',
            authUser: null,
          }),
        (err: any) => err?.code === 'SERVICE_OUT_OF_STOCK'
      );
      await adapter.doc('service_status', 'pc_games').delete();
    });

    // 9. Unknown PC Game ID is rejected with 404 BUNDLE_NOT_FOUND
    await check('Unknown PC Game ID fails closed with 404 BUNDLE_NOT_FOUND', async () => {
      assert.equal(getPcGameCatalogItem('fake_game_999'), null);
      await assert.rejects(
        () =>
          initializeMoolrePayment({
            productType: 'pc_game',
            bundleId: 'fake_game_999',
            recipientNetwork: 'PC Games',
            recipientPhone: '0541234567',
            payerPhone: '0541234567',
            moolreNetwork: 'MTN',
            authUser: null,
          }),
        (err: any) => err?.statusCode === 404 && err?.code === 'BUNDLE_NOT_FOUND'
      );
    });

    // 10. Invalid recipient phone is rejected
    await check('Missing/invalid recipient phone is rejected for PC Games', async () => {
      await assert.rejects(
        () =>
          initializeMoolrePayment({
            productType: 'pc_game',
            bundleId: 'fc_26_pc_game',
            recipientNetwork: 'PC Games',
            recipientPhone: '12345',
            payerPhone: '0541234567',
            moolreNetwork: 'MTN',
            authUser: null,
          }),
        (err: any) => err?.code === 'INVALID_RECIPIENT_PHONE'
      );
    });

    console.log(`\nALL ${passed} PC GAMES VERIFICATION CHECKS PASSED.`);
  } finally {
    setMoolreDbAdapterForTests(null);
    setMoolreClientForTests(null);
  }
}

run().catch((err) => {
  console.error('PC GAMES VERIFICATION FAILED:', err);
  process.exit(1);
});
