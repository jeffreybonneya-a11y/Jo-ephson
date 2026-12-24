import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

process.env.DATAGHANA_DISABLE_AUTOSTART = '1';

import {
  MOOLRE_PAYMENT_CHARGE,
  MOOLRE_PAYMENT_CHARGE_LABEL,
  getPaymentChargeForMethod,
  roundMoney,
} from '../src/lib/paymentFees';
import {
  setMoolreDbAdapterForTests,
  type MoolreDbAdapter,
  type MoolreDbDocRef,
  type MoolreDbDocSnapshot,
  type MoolreDbTransaction,
} from '../server/payments/moolre/moolreFirestore';
import {
  initializeMoolrePayment,
  setMoolreClientForTests,
} from '../server/payments/moolre/moolrePaymentService';
import type { MoolreClientInterface, MoolreCollectPaymentRequest } from '../server/payments/moolre/moolreClient';

function createInMemoryDb(): { adapter: MoolreDbAdapter; store: Map<string, Record<string, any>> } {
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
    return { id, exists: Boolean(existing), data: () => (existing ? clone(existing) : undefined) };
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
    generateId: (col) => `${col.slice(0, 3)}_fc_${String(idSeq++).padStart(4, '0')}`,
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

  const { adapter, store } = createInMemoryDb();
  const collectCalls: MoolreCollectPaymentRequest[] = [];
  const mockClient: MoolreClientInterface = {
    async collectPayment(req) {
      collectCalls.push(req);
      return { status: 1, code: 'TR099', message: 'Prompt sent', data: { externalref: req.externalref } };
    },
    async checkStatus(params) {
      return { status: 1, code: 'TS01', message: 'ok', data: { txstatus: 0, externalref: params.id, amount: '0.00', currency: 'GHS' } };
    },
  };

  setMoolreDbAdapterForTests(adapter);
  setMoolreClientForTests(mockClient);

  // Seed realistic production-like pricing and hidden charges
  store.set('settings/hidden_charges', {
    retailMTNCharge: 0.8,
    wholesaleMTNCharge: 0.4,
    retailTelecelCharge: 0.7,
    wholesaleTelecelCharge: 0.35,
    retailAirtelTigoCharge: 0.6,
    wholesaleAirtelTigoCharge: 0.3,
    retailGameCharge: 1.5,
    wholesaleGameCharge: 0.75,
    retailResultsCheckerCharge: 1.0,
    wholesaleResultsCheckerCharge: 0.5,
    agentStoreCharge: 0.5,
  });
  store.set('settings/fast_delivery', {
    customerEnabled: true,
    agentEnabled: true,
    customerFee: 1.5,
    agentFee: 1.0,
  });
  store.set('settings/results_checker', { inStock: true, pricePerChecker: 25, wholesalePrice: 19 });
  store.set('settings/airtime', { enabled: true, serviceCharge: 1.0 });
  store.set('settings/agent_store', { price: 50 });
  store.set('settings/payment_methods', { paystackEnabled: true, moolreEnabled: true });
  store.set('bundles/mtn_1gb', { name: '1GB', network: 'MTN', price: 4.5, wholesalePrice: 3.8, active: true });
  store.set('bundles/telecel_5gb', { name: '5GB', network: 'Telecel', price: 20.0, wholesalePrice: 18.0, active: true });
  store.set('bundles/at_2gb', { name: '2GB', network: 'AirtelTigo', price: 8.0, wholesalePrice: 6.5, active: true });
  store.set('bundles/fc_100', { name: '100 FC Points', network: 'FC Mobile Points', price: 15.0, wholesalePrice: 13.0, active: true });
  store.set('bundles/pubg_60', { name: '60 UC', network: 'PUBG Mobile', price: 12.0, wholesalePrice: 10.0, active: true });
  store.set('bundles/premium_netflix', { name: 'Netflix 1 Month', network: 'Streaming', price: 35.0, wholesalePrice: 28.0, active: true });
  store.set('bundles/fc_26_pc_game', { name: 'FC 26 PC Game', network: 'PC Games', category: 'FC 26', price: 50.0, wholesalePrice: 40.0, active: true });
  store.set('booking_codes/bc_paid', { title: 'Weekend Odds', bookmaker: 'SportyBet', odds: 10.0, price: 15.0, code: 'SECRET-123', active: true });
  store.set('booking_codes/bc_free', { title: 'Free Odds', bookmaker: 'SportyBet', odds: 2.0, price: 0, code: 'FREE-123', active: true });
  store.set('efootballProducts/ef_500', { name: '500 eFootball Coins', coinAmount: 500, price: 40.0, active: true, inStock: true });
  store.set('users/u_cust', { email: 'cust@example.com', isAgent: false });
  store.set('agents/ag_1', {
    agent_name: 'Gold Agent',
    prices: { mtn_1gb: 5.2, telecel_5gb: 21.0, results_checker: 22.0, fc_26_pc_game: 52.0 },
  });

  try {
    // 1. Worked example: MTN 1GB Paystack (4.50 + 0.80 = 5.30) vs Moolre (4.50 + 1.30 = 5.80)
    await check('MTN 1GB Paystack keeps GHS 0.80 (5.30) while Moolre replaces with flat GHS 1.30 (5.80)', async () => {
      const pkFee = getPaymentChargeForMethod({ paymentMethod: 'paystack', gatewaySpecificCharge: 0.8 });
      assert.equal(pkFee.charge, 0.8);
      assert.equal(roundMoney(4.5 + pkFee.charge), 5.3);

      const mFee = getPaymentChargeForMethod({ paymentMethod: 'moolre', gatewaySpecificCharge: 0.8 });
      assert.equal(mFee.charge, 1.3);
      assert.equal(mFee.label, 'Moolre Payment Charge');
      assert.equal(roundMoney(4.5 + mFee.charge), 5.8);

      collectCalls.length = 0;
      const res = await initializeMoolrePayment({
        productType: 'data',
        bundleId: 'mtn_1gb',
        recipientNetwork: 'MTN',
        recipientPhone: '0241234567',
        payerPhone: '0241234567',
        moolreNetwork: 'MTN',
        fastDelivery: false,
        authUser: { uid: 'u_cust', email: 'cust@example.com', phoneNumber: '0241234567' },
      });
      assert.equal(res.amount, 5.8);
      assert.equal(collectCalls.at(-1)?.amount, '5.80');
      const doc = store.get(`orders/${res.orderId}`)!;
      assert.equal(doc.basePrice, 4.5);
      assert.equal(doc.hiddenFee, 1.3);
      assert.equal(doc.paymentCharge, 1.3);
      assert.equal(doc.paymentChargeLabel, MOOLRE_PAYMENT_CHARGE_LABEL);
      assert.equal(doc.finalPrice, 5.8);
      assert.equal(doc.amount, 5.8);
    });

    // 2. Repeated Paystack <-> Moolre switching never duplicates or corrupts charges
    await check('Repeated switching between Paystack and Moolre recalculates cleanly without stacking', () => {
      const base = 4.5;
      const paystackHidden = 0.8;
      const sequence: Array<'paystack' | 'moolre'> = ['paystack', 'moolre', 'paystack', 'moolre', 'moolre', 'paystack'];
      for (const method of sequence) {
        const fee = getPaymentChargeForMethod({ paymentMethod: method, gatewaySpecificCharge: paystackHidden });
        const total = roundMoney(base + fee.charge);
        if (method === 'moolre') {
          assert.equal(fee.charge, MOOLRE_PAYMENT_CHARGE);
          assert.equal(total, 5.8);
        } else {
          assert.equal(fee.charge, 0.8);
          assert.equal(total, 5.3);
        }
      }
    });

    // 3. Fast Delivery preserved separately alongside flat GHS 1.30 Moolre charge
    await check('Fast Delivery fee is preserved separately with Moolre flat GHS 1.30 charge', async () => {
      collectCalls.length = 0;
      const custFast = await initializeMoolrePayment({
        productType: 'data',
        bundleId: 'mtn_1gb',
        recipientNetwork: 'MTN',
        recipientPhone: '0241234567',
        payerPhone: '0241234567',
        moolreNetwork: 'MTN',
        fastDelivery: true,
        authUser: { uid: 'u_cust', email: 'cust@example.com', phoneNumber: '0241234567' },
      });
      // 4.50 base + 1.50 customer Fast Delivery + 1.30 Moolre charge = 7.30
      assert.equal(custFast.amount, 7.3);
      assert.equal(collectCalls.at(-1)?.amount, '7.30');
      const doc = store.get(`orders/${custFast.orderId}`)!;
      assert.equal(doc.fastDelivery, true);
      assert.equal(doc.fastDeliveryFee, 1.5);
      assert.equal(doc.hiddenFee, 1.3);
      assert.equal(doc.paymentCharge, 1.3);
      assert.equal(doc.amount, 7.3);
    });

    // 4. All data networks & digital services get flat GHS 1.30 replacing their gateway charges
    await check('Telecel, AirtelTigo, FC Mobile, PUBG, and Streaming all charge exact GHS 1.30 with Moolre', async () => {
      const cases = [
        { bundleId: 'telecel_5gb', network: 'Telecel', base: 20.0, expected: 21.3 },
        { bundleId: 'at_2gb', network: 'AirtelTigo', base: 8.0, expected: 9.3 },
        { bundleId: 'fc_100', network: 'FC Mobile Points', base: 15.0, expected: 16.3, fcUserId: '12345', fcUsername: 'Pro' },
        { bundleId: 'pubg_60', network: 'PUBG Mobile', base: 12.0, expected: 13.3, fcUserId: '67890', fcUsername: 'Sniper' },
        { bundleId: 'premium_netflix', network: 'Streaming', base: 35.0, expected: 36.3 },
      ];
      for (const c of cases) {
        collectCalls.length = 0;
        const res = await initializeMoolrePayment({
          productType: 'data',
          bundleId: c.bundleId,
          recipientNetwork: c.network,
          recipientPhone: '0241234567',
          payerPhone: '0241234567',
          moolreNetwork: 'MTN',
          fcUserId: c.fcUserId,
          fcUsername: c.fcUsername,
          authUser: { uid: 'u_cust', email: 'cust@example.com', phoneNumber: '0241234567' },
        });
        assert.equal(res.amount, c.expected, `${c.network} expected ${c.expected}, got ${res.amount}`);
        assert.equal(collectCalls.at(-1)?.amount, c.expected.toFixed(2));
        const doc = store.get(`orders/${res.orderId}`)!;
        assert.equal(doc.basePrice, c.base);
        assert.equal(doc.hiddenFee, 1.3);
        assert.equal(doc.paymentCharge, 1.3);
        assert.equal(doc.paymentChargeLabel, 'Moolre Payment Charge');
      }
    });

    // 5. Result checkers (WASSCE, BECE, NOVDEC) charge flat GHS 1.30 ONCE per order (not per checker)
    await check('WASSCE, BECE, and NOVDEC result checkers charge flat GHS 1.30 once per order regardless of quantity', async () => {
      for (const examType of ['WASSCE', 'BECE', 'NOVDEC'] as const) {
        collectCalls.length = 0;
        const res = await initializeMoolrePayment({
          productType: 'results_checker',
          examType,
          quantity: 3,
          recipientPhone: '0241234567',
          payerPhone: '0241234567',
          moolreNetwork: 'MTN',
          authUser: { uid: 'u_cust', email: 'cust@example.com', phoneNumber: '0241234567' },
        });
        // (25 * 3) + 1.30 = 76.30 (NOT 75 + 3.90!)
        assert.equal(res.amount, 76.3);
        assert.equal(collectCalls.at(-1)?.amount, '76.30');
        const doc = store.get(`orders/${res.orderId}`)!;
        assert.equal(doc.basePrice, 75);
        assert.equal(doc.hiddenFee, 1.3);
        assert.equal(doc.paymentCharge, 1.3);
      }
    });

    // 6. Booking codes, eFootball, PC Games, Airtime, Agent Unlock
    await check('Booking codes, eFootball, PC Games, Airtime, and Agent Unlock all apply flat GHS 1.30 without stacking', async () => {
      const bc = await initializeMoolrePayment({
        productType: 'booking_code',
        bookingCodeId: 'bc_paid',
        payerPhone: '0241234567',
        authUser: { uid: 'u_cust', email: 'cust@example.com', phoneNumber: '0241234567' },
      });
      assert.equal(bc.amount, 16.3);
      assert.equal(store.get(`booking_code_orders/${bc.orderId}`)?.amount, 16.3);
      assert.equal(store.get(`booking_code_orders/${bc.orderId}`)?.price, 15.0);

      await assert.rejects(
        () =>
          initializeMoolrePayment({
            productType: 'booking_code',
            bookingCodeId: 'bc_free',
            payerPhone: '0241234567',
            authUser: { uid: 'u_cust', email: 'cust@example.com', phoneNumber: '0241234567' },
          }),
        (err: any) => err?.code === 'INVALID_AMOUNT'
      );

      const ef = await initializeMoolrePayment({
        productType: 'efootball',
        efootballProductId: 'ef_500',
        platform: 'Mobile',
        accountIdentifier: 'player@example.com',
        payerPhone: '0241234567',
        authUser: { uid: 'u_cust', email: 'cust@example.com', phoneNumber: '0241234567' },
      });
      assert.equal(ef.amount, 41.3);
      assert.equal(store.get(`efootballOrders/${ef.orderId}`)?.amount, 41.3);

      const pc = await initializeMoolrePayment({
        productType: 'pc_game',
        bundleId: 'fc_26_pc_game',
        recipientNetwork: 'PC Games',
        recipientPhone: '0241234567',
        payerPhone: '0241234567',
        authUser: { uid: 'u_cust', email: 'cust@example.com', phoneNumber: '0241234567' },
      });
      assert.equal(pc.amount, 51.3);

      const air = await initializeMoolrePayment({
        productType: 'airtime',
        recipientPhone: '0241234567',
        airtimeAmount: 10,
        payerPhone: '0241234567',
        authUser: { uid: 'u_cust', email: 'cust@example.com', phoneNumber: '0241234567' },
      });
      // Replaces settings/airtime.serviceCharge (1.00) with flat 1.30 -> 11.30 (NOT 12.30!)
      assert.equal(air.amount, 11.3);
      assert.equal(store.get(`orders/${air.orderId}`)?.serviceFee, 1.3);

      const unlock = await initializeMoolrePayment({
        productType: 'agent_unlock',
        payerPhone: '0241234567',
        authUser: { uid: 'u_cust', email: 'cust@example.com', phoneNumber: '0241234567' },
      });
      assert.equal(unlock.amount, 51.3);
    });

    // 7. Agent Store orders replace agentStoreCharge + wholesale charge with flat 1.30 and preserve profit
    await check('Agent Store orders apply flat GHS 1.30 without stacking agentStoreCharge and preserve agent profit', async () => {
      const agData = await initializeMoolrePayment({
        productType: 'data',
        bundleId: 'mtn_1gb',
        recipientNetwork: 'MTN',
        recipientPhone: '0241234567',
        payerPhone: '0241234567',
        agentId: 'ag_1',
        fastDelivery: true,
        authUser: { uid: 'u_cust', email: 'cust@example.com', phoneNumber: '0241234567' },
      });
      // agentPrice 5.20 + agent fast delivery 1.00 + flat Moolre 1.30 = 7.50
      assert.equal(agData.amount, 7.5);
      const ord = store.get(`orders/${agData.orderId}`)!;
      const agentOrd = store.get(`agent_orders/${agData.orderId}`)!;
      assert.equal(ord.hiddenFee, 1.3);
      assert.equal(ord.profit, roundMoney(5.2 - 3.8));
      assert.equal(agentOrd.profit, roundMoney(5.2 - 3.8));
      assert.equal(agentOrd.finalPrice, 7.5);

      const agRc = await initializeMoolrePayment({
        productType: 'results_checker',
        examType: 'WASSCE',
        quantity: 2,
        recipientPhone: '0241234567',
        payerPhone: '0241234567',
        agentId: 'ag_1',
        authUser: { uid: 'u_cust', email: 'cust@example.com', phoneNumber: '0241234567' },
      });
      // (22 * 2) + 1.30 = 45.30; profit = 44 - 38 = 6.00
      assert.equal(agRc.amount, 45.3);
      assert.equal(store.get(`orders/${agRc.orderId}`)?.profit, 6.0);
      assert.equal(store.get(`agent_orders/${agRc.orderId}`)?.profit, 6.0);
      assert.equal(store.get(`agent_orders/${agRc.orderId}`)?.finalPrice, 45.3);

      const agPc = await initializeMoolrePayment({
        productType: 'pc_game',
        bundleId: 'fc_26_pc_game',
        recipientNetwork: 'PC Games',
        recipientPhone: '0241234567',
        payerPhone: '0241234567',
        agentId: 'ag_1',
        authUser: { uid: 'u_cust', email: 'cust@example.com', phoneNumber: '0241234567' },
      });
      // agentPrice 52 + 1.30 = 53.30; profit = 52 - 40 = 12.00
      assert.equal(agPc.amount, 53.3);
      assert.equal(store.get(`orders/${agPc.orderId}`)?.profit, 12.0);
    });

    // 8. Frontend components wire MOOLRE_PAYMENT_CHARGE & MOOLRE_PAYMENT_CHARGE_LABEL cleanly
    await check('All 6 frontend checkout components display Moolre Payment Charge and avoid charge stacking', () => {
      const files = [
        'src/components/CheckoutForm.tsx',
        'src/components/ResultCheckerSection.tsx',
        'src/components/BookingCodesSection.tsx',
        'src/components/EFootballOrderModal.tsx',
        'src/components/AirtimeSection.tsx',
        'src/components/AgentStore.tsx',
      ];
      for (const rel of files) {
        const src = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
        assert.ok(src.includes('MOOLRE_PAYMENT_CHARGE'), `${rel} must use MOOLRE_PAYMENT_CHARGE`);
        assert.ok(src.includes('MOOLRE_PAYMENT_CHARGE_LABEL'), `${rel} must use MOOLRE_PAYMENT_CHARGE_LABEL`);
      }

      // Server.ts also keeps Paystack branch intact and adds Moolre branch
      const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
      assert.ok(serverSrc.includes('isMoolrePaymentMethod(params.paymentMethod)'));
      assert.ok(serverSrc.includes('MOOLRE_PAYMENT_CHARGE_LABEL'));
      assert.ok(serverSrc.includes("getFirestoreDoc('settings', 'hidden_charges')"));
    });

    console.log(`\nALL ${passed} MOOLRE FLAT CHARGE VERIFICATION CHECKS PASSED.`);
  } finally {
    setMoolreDbAdapterForTests(null);
    setMoolreClientForTests(null);
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('MOOLRE FLAT CHARGE VERIFICATION FAILED:', err);
    process.exit(1);
  });
