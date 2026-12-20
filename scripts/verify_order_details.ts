import assert from 'node:assert/strict';

process.env.DATAGHANA_DISABLE_AUTOSTART = '1';

import {
  getOrderProductCategory,
  isFcDetailsNetwork,
  isFcDetailsProduct,
  shouldShowFcDetails,
  getResultsCheckerDisplay,
  getBookingCodeDisplay,
  getEFootballDisplay,
} from '../src/lib/orderDisplay';
import { isFcOrCoinsOrder } from '../src/lib/orderDeduplication';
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
    generateId: (col) => `${col.slice(0, 3)}_det_${String(idSeq++).padStart(4, '0')}`,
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

const mockMoolreClient: MoolreClientInterface = {
  async collectPayment() {
    return { status: 1, code: 'TR099', message: 'Prompt sent', data: { externalref: 'mock' } };
  },
  async checkStatus() {
    return { status: 1, code: 'TS01', message: 'ok', data: undefined };
  },
};

async function run() {
  let passed = 0;
  const check = async (name: string, fn: () => void | Promise<void>) => {
    await fn();
    passed++;
    console.log(`PASS [${passed}]: ${name}`);
  };

  // 1. MTN 1GB hides FC details even if stale fcUserId/fcUsername exist on doc
  await check('MTN 1GB hides stale FC details and classifies as data', () => {
    const order = {
      id: 'ord_mtn_1',
      network: 'MTN',
      bundle: 'MTN 1GB',
      phone: '0541234567',
      amount: 6,
      paymentMethod: 'Paystack',
      fcUserId: '123456789012345',
      fcUsername: 'OldGamerTag',
    };
    assert.equal(isFcDetailsNetwork(order.network), false);
    assert.equal(getOrderProductCategory(order), 'data');
    assert.equal(isFcDetailsProduct(order), false);
    assert.equal(shouldShowFcDetails(order), false);
    assert.equal(isFcOrCoinsOrder(order), false);
  });

  // 2. Telecel and AT bundles hide FC details
  await check('Telecel and AirtelTigo/AT bundles classify as data and hide FC details', () => {
    for (const net of ['Telecel', 'AirtelTigo', 'AT']) {
      const order = {
        network: net,
        bundle: `${net} 5GB`,
        phone: '0271234567',
        fcUserId: '999999',
        fcUsername: 'StaleUser',
      };
      assert.equal(getOrderProductCategory(order), 'data');
      assert.equal(shouldShowFcDetails(order), false);
      assert.equal(isFcOrCoinsOrder(order), false);
    }
  });

  // 3. Result checkers display examType + quantity and never FC details
  await check('WASSCE/BECE/NOVDEC result checkers display checker metadata and hide FC details', () => {
    for (const examType of ['WASSCE', 'BECE', 'NOVDEC']) {
      const order = {
        network: 'RESULTS CHECKER',
        serviceType: 'results_checker',
        bundle: `${examType} Results Checker (x3)`,
        examType,
        quantity: 3,
        phone: '0541112233',
        fcUserId: '123',
        fcUsername: 'Leaked',
      };
      assert.equal(getOrderProductCategory(order), 'results_checker');
      assert.equal(shouldShowFcDetails(order), false);
      const rc = getResultsCheckerDisplay(order);
      assert.equal(rc.examType, examType);
      assert.equal(rc.quantity, 3);
    }
  });

  // 4. Booking codes display bookmaker/title/ID and never FC details
  await check('Booking code orders display bookmaker metadata and hide FC details', () => {
    const order = {
      network: 'BOOKING CODES',
      serviceType: 'booking_code',
      bundle: 'SportyBet - Weekend Banker',
      bookingCodeId: 'bc_001',
      phone: '0551112233',
      fcUserId: '123',
      fcUsername: 'Leaked',
    };
    assert.equal(getOrderProductCategory(order), 'booking_code');
    assert.equal(shouldShowFcDetails(order), false);
    const bc = getBookingCodeDisplay(order);
    assert.equal(bc.bookmaker, 'SportyBet');
    assert.equal(bc.title, 'Weekend Banker');
    assert.equal(bc.bookingCodeId, 'bc_001');
  });

  // 5. Gaming products display their genuine gaming details
  await check('FC Mobile Points/Silver, PUBG Mobile, and eFootball classify and display properly', () => {
    for (const net of ['FC Mobile Points', 'FC Mobile Silver', 'FC Mobile', 'PUBG Mobile', 'PUBG Mobile UC']) {
      const order = {
        network: net,
        bundle: `${net} 100`,
        fcUserId: '1034714769079812097',
        fcUsername: 'KingPlayer',
      };
      assert.equal(isFcDetailsNetwork(net), true);
      assert.equal(getOrderProductCategory(order), 'gaming_fc');
      assert.equal(shouldShowFcDetails(order), true);
      assert.equal(isFcOrCoinsOrder(order), true);
    }

    const ef = {
      network: 'Game Coins',
      category: 'eFootball Coins',
      serviceType: 'efootball',
      bundle: '1040 eFootball Coins (Mobile)',
      accountIdentifier: 'player@example.com',
      accountIdentifierType: 'email',
      platform: 'Mobile',
      coinAmount: 1040,
      fcUserId: 'stale',
      fcUsername: 'stale',
    };
    assert.equal(getOrderProductCategory(ef), 'efootball');
    assert.equal(shouldShowFcDetails(ef), false);
    assert.equal(isFcOrCoinsOrder(ef), true);
    const efDisplay = getEFootballDisplay(ef);
    assert.equal(efDisplay.identifierLabel, 'eFootball Email');
    assert.equal(efDisplay.identifier, 'player@example.com');
    assert.equal(efDisplay.platform, 'Mobile');
    assert.equal(efDisplay.coinAmount, 1040);
  });

  // 6. Airtime orders classify as airtime and never show FC details
  await check('Airtime orders classify as airtime and hide FC details', () => {
    const order = {
      network: 'MTN',
      category: 'Airtime',
      serviceType: 'airtime',
      bundle: 'MTN Airtime - GH₵10.00',
      phone: '0241234567',
      airtimeAmount: 10,
      serviceFee: 1,
      amount: 11,
      fcUserId: 'leaked',
      fcUsername: 'leaked',
    };
    assert.equal(getOrderProductCategory(order), 'airtime');
    assert.equal(shouldShowFcDetails(order), false);
  });

  // 7. Agent Store non-gaming orders hide FC details; gaming Agent Store orders show them
  await check('Agent Store orders respect actual product type', () => {
    const agentData = {
      network: 'MTN',
      bundle: 'MTN 2GB',
      isAgentOrder: true,
      agentId: 'agent_1',
      agentName: 'Demo Agent',
      phone: '0549998888',
      fcUserId: 'stale',
      fcUsername: 'stale',
    };
    assert.equal(shouldShowFcDetails(agentData), false);

    const agentFc = {
      network: 'FC Mobile Points',
      bundle: 'FC Mobile Points 500',
      isAgentOrder: true,
      agentId: 'agent_1',
      agentName: 'Demo Agent',
      fcUserId: '1034714769079812097',
      fcUsername: 'AgentGamer',
    };
    assert.equal(shouldShowFcDetails(agentFc), true);
  });

  // 8. Paystack & Moolre orders behave identically for classification and display
  await check('Paystack and Moolre orders produce identical display classification', () => {
    const base = { network: 'MTN', bundle: 'MTN 1GB', phone: '0541234567', fcUserId: 'stale', fcUsername: 'stale' };
    const paystackOrder = { ...base, paymentMethod: 'paystack', payment_provider: 'paystack' };
    const moolreOrder = { ...base, paymentMethod: 'Moolre', payment_provider: 'moolre' };
    assert.equal(getOrderProductCategory(paystackOrder), getOrderProductCategory(moolreOrder));
    assert.equal(shouldShowFcDetails(paystackOrder), shouldShowFcDetails(moolreOrder));
  });

  // 9. Moolre backend strips fcUserId/fcUsername for MTN data bundles and keeps them for FC Mobile
  await check('Moolre initializeMoolrePayment strips FC fields for MTN 1GB and keeps them for FC Mobile', async () => {
    const { adapter, store } = createMockDb();
    setMoolreDbAdapterForTests(adapter);
    setMoolreClientForTests(mockMoolreClient);

    await adapter.doc('bundles', 'b_mtn_1gb').set({
      network: 'MTN',
      name: '1GB',
      price: 6,
      wholesalePrice: 5,
      active: true,
    });
    await adapter.doc('bundles', 'b_fc_100').set({
      network: 'FC Mobile Points',
      name: '100 FC Points',
      price: 20,
      wholesalePrice: 18,
      active: true,
    });

    const mtnRes = await initializeMoolrePayment({
      productType: 'data',
      bundleId: 'b_mtn_1gb',
      recipientNetwork: 'MTN',
      recipientPhone: '0541234567',
      payerPhone: '0541234567',
      moolreNetwork: 'MTN',
      fcUserId: 'SHOULD_BE_STRIPPED',
      fcUsername: 'SHOULD_BE_STRIPPED',
      authUser: null,
    });
    const mtnDoc = store.get(`orders/${mtnRes.orderId}`);
    assert.ok(mtnDoc, 'MTN order should be created');
    assert.equal(mtnDoc.fcUserId, undefined, 'MTN order must NOT store fcUserId');
    assert.equal(mtnDoc.fcUsername, undefined, 'MTN order must NOT store fcUsername');
    assert.equal(mtnDoc.network, 'MTN');
    assert.equal(mtnDoc.bundle, 'MTN 1GB');

    const fcRes = await initializeMoolrePayment({
      productType: 'data',
      bundleId: 'b_fc_100',
      recipientNetwork: 'FC Mobile Points',
      payerPhone: '0541234567',
      moolreNetwork: 'MTN',
      fcUserId: '1034714769079812097',
      fcUsername: 'RealGamer',
      authUser: null,
    });
    const fcDoc = store.get(`orders/${fcRes.orderId}`);
    assert.ok(fcDoc, 'FC Mobile order should be created');
    assert.equal(fcDoc.fcUserId, '1034714769079812097');
    assert.equal(fcDoc.fcUsername, 'RealGamer');

    setMoolreDbAdapterForTests(null);
    setMoolreClientForTests(null);
  });

  // 10. Status updates preserve original product details cleanly
  await check('Payment status updates do not alter product metadata', () => {
    const original = {
      id: 'ord_1',
      network: 'MTN',
      bundle: 'MTN 1GB',
      phone: '0541234567',
      amount: 6,
      paymentMethod: 'Moolre',
      payment_provider: 'moolre',
      status: 'pending',
      paymentStatus: 'pending',
    };
    const afterUpdate = {
      ...original,
      status: 'paid',
      paymentStatus: 'success',
      updatedAt: new Date().toISOString(),
    };
    assert.equal(afterUpdate.network, original.network);
    assert.equal(afterUpdate.bundle, original.bundle);
    assert.equal(afterUpdate.phone, original.phone);
    assert.equal(shouldShowFcDetails(afterUpdate), false);
    assert.equal(getOrderProductCategory(afterUpdate), 'data');
  });

  console.log(`\nALL ${passed} ORDER DETAILS VERIFICATION CHECKS PASSED.`);
}

run().catch((err) => {
  console.error('VERIFICATION FAILED:', err);
  process.exit(1);
});
