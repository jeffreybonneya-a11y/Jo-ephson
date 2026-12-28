import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';

process.env.DATAGHANA_DISABLE_AUTOSTART = '1';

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
  verifyMoolreOtpAndDispatchPrompt,
  verifyMoolreOrderPayment,
  getMoolreOrderStatus,
} from '../server/payments/moolre/moolrePaymentService';
import { setMoolreCallbackClientForTests } from '../server/payments/moolre/moolreCallbackService';
import { computeMoolreSignature } from '../server/payments/moolre/moolreSignature';
import { createMoolreRouter } from '../server/payments/moolre/moolreRouter';
import type { MoolreClientInterface, MoolreCollectPaymentRequest, MoolreApiResponse } from '../server/payments/moolre/moolreClient';

function createInMemoryDb(): { adapter: MoolreDbAdapter; store: Map<string, Record<string, any>> } {
  const store = new Map<string, Record<string, any>>();
  let idSeq = 1;

  const key = (col: string, id: string) => `${col}/${id}`;
  const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  const applyServerValues = (obj: Record<string, any>) => {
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
    async get() {
      return makeSnap(col, id);
    },
    async set(data, options) {
      const k = key(col, id);
      const clean = applyServerValues(data);
      if (options?.merge && store.has(k)) {
        store.set(k, { ...store.get(k)!, ...clean });
      } else {
        store.set(k, clean);
      }
    },
    async update(data) {
      const k = key(col, id);
      if (!store.has(k)) throw new Error(`Document not found: ${k}`);
      const existing = store.get(k)!;
      const clean: Record<string, any> = {};
      for (const [field, val] of Object.entries(data)) {
        if (val && typeof val === 'object' && val.__sentinel === 'increment') {
          clean[field] = Number(existing[field] || 0) + Number(val.delta);
        } else if (val && typeof val === 'object' && val.__sentinel === 'serverTimestamp') {
          clean[field] = new Date().toISOString();
        } else if (val && typeof val === 'object' && val.__sentinel === 'timestampFromMs') {
          clean[field] = val.ms;
        } else {
          clean[field] = clone(val);
        }
      }
      store.set(k, { ...existing, ...clean });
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
      return `${col.slice(0, 3)}_test_${String(idSeq++).padStart(4, '0')}`;
    },
    async queryByField(col, field, value, limit = 5) {
      const results: MoolreDbDocSnapshot[] = [];
      for (const [k, doc] of store.entries()) {
        if (!k.startsWith(`${col}/`)) continue;
        if (doc[field] === value) {
          const id = k.slice(col.length + 1);
          results.push(makeSnap(col, id));
          if (results.length >= limit) break;
        }
      }
      return results;
    },
    async runTransaction<T>(fn: (tx: MoolreDbTransaction) => Promise<T>): Promise<T> {
      const tx: MoolreDbTransaction = {
        get: (ref) => ref.get(),
        set: (ref, data, options) => ref.set(data, options),
        update: (ref, data) => ref.update(data),
        create: (ref, data) => ref.set(data, { merge: false }),
        delete: (ref) => ref.delete(),
      };
      return fn(tx);
    },
    serverTimestamp: () => ({ __sentinel: 'serverTimestamp' }),
    increment: (delta) => ({ __sentinel: 'increment', delta }),
    timestampFromMs: (ms) => ({ __sentinel: 'timestampFromMs', ms }),
  };

  return { adapter, store };
}

function listenEphemeral(app: express.Express): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function rawJsonRequest(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; json: any; raw: string }> {
  const payload = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: payload,
  });
  const raw = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(raw);
  } catch {
    json = null;
  }
  return { status: res.status, json, raw };
}

async function main() {
  const envBackup = {
    MOOLRE_API_USER: process.env.MOOLRE_API_USER,
    MOOLRE_API_PUBKEY: process.env.MOOLRE_API_PUBKEY,
    MOOLRE_ACCOUNT_NUMBER: process.env.MOOLRE_ACCOUNT_NUMBER,
    MOOLRE_SIGNING_SECRET: process.env.MOOLRE_SIGNING_SECRET,
    MOOLRE_ENFORCE_CALLBACK_IP: process.env.MOOLRE_ENFORCE_CALLBACK_IP,
    FIREBASE_SERVICE_ACCOUNT: process.env.FIREBASE_SERVICE_ACCOUNT,
  };

  let passed = 0;
  const check = (name: string, fn: () => Promise<void> | void) =>
    Promise.resolve()
      .then(fn)
      .then(() => {
        passed++;
        console.log(`PASS [${passed}] ${name}`);
      });

  const { app, formatExactFirestoreTimestamp, parseExactFirestoreTimestamp, serverAdminOrderOps } = await import('../server');
  const { server: realServer, baseUrl: realBaseUrl } = await listenEphemeral(app);

  const mockApp = express();
  mockApp.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );
  mockApp.use(
    '/api/payments/moolre',
    createMoolreRouter({
      verifyRequestUser: async (req) => {
        const fakeUid = req.headers['x-test-uid'];
        if (!fakeUid) return null;
        return {
          uid: String(fakeUid),
          email: 'tester@example.com',
          phoneNumber: '0241234567',
        };
      },
      checkRateLimit: () => ({ allowed: true, retryAfterSec: 0 }),
      getClientIpKey: () => '127.0.0.1',
      adminEmails: ['admin@kingjdeals.site'],
    })
  );
  const { server: mockServer, baseUrl: mockBaseUrl } = await listenEphemeral(mockApp);

  try {
    // Clear env vars to test unconfigured fail-closed behavior on real mounted server.ts app
    delete process.env.MOOLRE_API_USER;
    delete process.env.MOOLRE_API_PUBKEY;
    delete process.env.MOOLRE_ACCOUNT_NUMBER;
    delete process.env.MOOLRE_SIGNING_SECRET;
    delete process.env.FIREBASE_SERVICE_ACCOUNT;
    setMoolreDbAdapterForTests(null);

    await check('Real server /api/payments/moolre/config returns non-secret readiness', async () => {
      const r = await rawJsonRequest(realBaseUrl, 'GET', '/api/payments/moolre/config');
      assert.equal(r.status, 200);
      assert.equal(r.json?.success, true);
      assert.equal(r.json?.enabled, false);
      assert.equal(r.json?.configured, false);
      assert.equal(r.json?.currency, 'GHS');
      assert.ok(Array.isArray(r.json?.channels) && r.json.channels.length === 3);
      assert.ok(!/apiUser|apiPubKey|signingSecret|accountNumber/i.test(r.raw));
    });

    await check('Missing Moolre env vars fail closed with HTTP 503', async () => {
      const r = await rawJsonRequest(realBaseUrl, 'POST', '/api/payments/moolre/initialize', {
        productType: 'data',
        payerPhone: '0241234567',
        bundleId: 'mtn_1gb',
      });
      assert.equal(r.status, 503);
      assert.equal(r.json?.code, 'MOOLRE_NOT_CONFIGURED');
    });

    // Now set synthetic non-real Moolre credentials (still NO FIREBASE_SERVICE_ACCOUNT)
    process.env.MOOLRE_API_USER = 'test_user_only';
    process.env.MOOLRE_API_PUBKEY = 'test_pubkey_only';
    process.env.MOOLRE_ACCOUNT_NUMBER = '0000000000000';
    process.env.MOOLRE_SIGNING_SECRET = 'test_signing_secret_value_1234567890';
    process.env.MOOLRE_ENFORCE_CALLBACK_IP = 'false';

    await check('Missing FIREBASE_SERVICE_ACCOUNT fails closed with HTTP 503 (no temp-file fallback)', async () => {
      const r = await rawJsonRequest(realBaseUrl, 'POST', '/api/payments/moolre/initialize', {
        productType: 'data',
        payerPhone: '0241234567',
        recipientPhone: '0241234567',
        recipientNetwork: 'MTN',
        bundleId: 'mtn_1gb',
      });
      assert.equal(r.status, 503);
      assert.equal(r.json?.code, 'MOOLRE_STORAGE_UNAVAILABLE');
    });

    await check('Existing Paystack routes remain registered and untouched', async () => {
      const pk = await rawJsonRequest(realBaseUrl, 'GET', '/api/paystack-public-key');
      assert.equal(pk.status, 200);
      const hook = await rawJsonRequest(realBaseUrl, 'POST', '/api/paystack-webhook', { event: 'test' });
      // Must reach Paystack webhook handler (401/403/400/200), never 404
      assert.notEqual(hook.status, 404);
      const createOrder = await rawJsonRequest(realBaseUrl, 'POST', '/api/orders/create', {});
      assert.notEqual(createOrder.status, 404);
    });

    // Seed in-memory Firestore adapter for full end-to-end Moolre logic verification
    const { adapter, store } = createInMemoryDb();
    setMoolreDbAdapterForTests(adapter);

    store.set('service_status/mtn', { inStock: true, isOutOfStock: false });
    store.set('service_status/telecel', { inStock: false, isOutOfStock: true });
    store.set('service_status/game_coins', { inStock: true });
    store.set('bundles/mtn_1gb', {
      name: '1GB MTN Non-Expiry',
      network: 'MTN',
      price: 6.5,
      wholesalePrice: 5.0,
      active: true,
    });
    store.set('settings/hidden_charges', {
      retailMTNCharge: 0.5,
      wholesaleMTNCharge: 0.2,
      retailResultsCheckerCharge: 1.0,
      wholesaleResultsCheckerCharge: 0.5,
    });
    store.set('settings/fast_delivery', { customerEnabled: false, agentEnabled: false, customerFee: 1.5, agentFee: 1.0 });
    store.set('settings/results_checker', { inStock: true, pricePerChecker: 25, wholesalePrice: 19 });
    store.set('booking_codes/bc_001', {
      title: 'Weekend Sure Odds',
      bookmaker: 'SportyBet',
      odds: 12.5,
      price: 15,
      code: 'SECRET-CODE-9999',
      active: true,
    });
    store.set('efootballProducts/ef_100', {
      name: '100 eFootball Coins',
      coinAmount: 100,
      price: 20,
      active: true,
      inStock: true,
    });
    store.set('settings/airtime', { enabled: true, serviceCharge: 1.0 });
    store.set('settings/agent_store', { price: 50 });
    store.set('users/user_1', { isAgent: false, email: 'tester@example.com' });
    store.set('agents/agent_1', {
      name: 'Royal Agent',
      prices: { mtn_1gb: 7.0, results_checker: 21 },
    });

    const collectCalls: MoolreCollectPaymentRequest[] = [];
    const statusMap = new Map<string, number>();
    const amountMap = new Map<string, string>();
    let collectMode: 'tp14_then_tp17_then_tr099' | 'timeout_after_tp17' | 'tr099_direct' = 'tp14_then_tp17_then_tr099';

    const fakeClient: MoolreClientInterface = {
      async collectPayment(payload): Promise<MoolreApiResponse> {
        collectCalls.push(payload);
        amountMap.set(payload.externalref, payload.amount);
        if (collectMode === 'tr099_direct') {
          return { status: 1, code: 'TR099', message: 'USSD prompt sent.' };
        }
        if (payload.otpcode) {
          return { status: 1, code: 'TP17', message: 'OTP verified.' };
        }
        if (payload.idempotencyKey && !payload.idempotencyKey.endsWith('_init')) {
          if (collectMode === 'timeout_after_tp17') {
            const { MoolreTimeoutError } = await import('../server/payments/moolre/moolreClient');
            throw new MoolreTimeoutError();
          }
          return { status: 1, code: 'TR099', message: 'Payment prompt sent.' };
        }
        return { status: 1, code: 'TP14', message: 'Please enter SMS OTP.' };
      },
      async checkStatus({ id }) {
        const txstatus = statusMap.get(id) ?? 0;
        return {
          status: 1,
          code: 'P01',
          data: {
            txstatus,
            externalref: id,
            transactionid: `TX_${id.slice(-8)}`,
            amount: amountMap.get(id) ?? '7.00',
            currency: 'GHS',
          },
        };
      },
    };
    setMoolreClientForTests(fakeClient);
    setMoolreCallbackClientForTests(fakeClient);

    await check('Out-of-stock service blocks Moolre order creation (400)', async () => {
      await assert.rejects(
        () =>
          initializeMoolrePayment({
            productType: 'data',
            payerPhone: '0201234567',
            recipientPhone: '0201234567',
            recipientNetwork: 'TELECEL',
            bundleId: 'mtn_1gb',
            authUser: { uid: 'user_1', email: 'tester@example.com', phoneNumber: '0201234567' },
          }),
        (err: any) => err?.statusCode === 400 && err?.code === 'SERVICE_OUT_OF_STOCK'
      );
    });

    let dataOrderId = '';
    let dataExternalRef = '';
    let dataOrderToken = '';

    await check('Authoritative pricing & TP14 -> OTP -> TP17 -> Idempotency-Key -> TR099 flow stays pending', async () => {
      collectMode = 'tp14_then_tp17_then_tr099';
      collectCalls.length = 0;

      const initRes = await initializeMoolrePayment({
        productType: 'data',
        payerPhone: '0241234567',
        recipientPhone: '0241234567',
        recipientNetwork: 'MTN',
        bundleId: 'mtn_1gb',
        fastDelivery: true, // disabled in settings -> must not charge fastDelivery fee
        authUser: { uid: 'user_1', email: 'tester@example.com', phoneNumber: '0241234567' },
      });

      assert.equal(initRes.success, true);
      assert.equal(initRes.stage, 'otp_required');
      assert.equal(initRes.amount, 7.8); // 6.5 base + 1.30 flat Moolre Payment Charge (fast delivery disabled)
      assert.equal(initRes.paymentStatus, 'pending');
      assert.ok(initRes.orderId && initRes.externalref && initRes.orderAccessToken);

      dataOrderId = initRes.orderId;
      dataExternalRef = initRes.externalref;
      dataOrderToken = initRes.orderAccessToken!;

      const otpRes = await verifyMoolreOtpAndDispatchPrompt({
        orderId: dataOrderId,
        otpcode: '123456',
        orderAccessToken: dataOrderToken,
        authUser: { uid: 'user_1', email: 'tester@example.com' },
      });

      assert.equal(otpRes.success, true);
      assert.equal(otpRes.stage, 'awaiting_pin');
      assert.equal(otpRes.paymentStatus, 'pending');
      assert.equal(collectCalls.length, 3);
      assert.equal(collectCalls[1].otpcode, '123456');
      assert.ok(collectCalls[2].idempotencyKey && collectCalls[2].idempotencyKey.length > 0);
    });

    await check('Verify endpoint marks paid ONLY after txstatus=1 without auto-delivering or awarding profit', async () => {
      statusMap.set(dataExternalRef, 1);
      const v = await verifyMoolreOrderPayment({
        orderId: dataOrderId,
        orderAccessToken: dataOrderToken,
        authUser: { uid: 'user_1', email: 'tester@example.com' },
        adminEmails: ['admin@kingjdeals.site'],
      });
      assert.equal(v.paymentStatus, 'success');
      assert.equal(v.fulfillmentStatus, 'AWAITING_FULFILLMENT');

      const stored = store.get(`orders/${dataOrderId}`);
      assert.equal(stored?.paymentMethod, 'Moolre');
      assert.equal(stored?.payment_provider, 'moolre');
      assert.equal(stored?.status, 'paid');
      assert.equal(stored?.fulfillmentStatus, 'AWAITING_FULFILLMENT');
      assert.equal(stored?.profit_credited, undefined);
      assert.notEqual(stored?.status, 'delivered');
    });

    await check('Post-TP17 timeout checks /open/transact/status instead of blind failure or double charge', async () => {
      collectMode = 'timeout_after_tp17';
      collectCalls.length = 0;

      const initRes = await initializeMoolrePayment({
        productType: 'data',
        payerPhone: '0241234567',
        recipientPhone: '0241234567',
        recipientNetwork: 'MTN',
        bundleId: 'mtn_1gb',
        authUser: { uid: 'user_1', email: 'tester@example.com', phoneNumber: '0241234567' },
      });
      statusMap.set(initRes.externalref, 0);

      const otpRes = await verifyMoolreOtpAndDispatchPrompt({
        orderId: initRes.orderId,
        otpcode: '654321',
        orderAccessToken: initRes.orderAccessToken,
        authUser: { uid: 'user_1', email: 'tester@example.com' },
      });
      assert.equal(otpRes.paymentStatus, 'pending');
      assert.equal(otpRes.stage, 'awaiting_pin');
    });

    await check('All product types compute server-side totals & hide booking code before payment', async () => {
      collectMode = 'tr099_direct';

      const rc = await initializeMoolrePayment({
        productType: 'results_checker',
        payerPhone: '0241234567',
        examType: 'WASSCE',
        quantity: 2,
        authUser: { uid: 'user_1', email: 'tester@example.com', phoneNumber: '0241234567' },
      });
      assert.equal(rc.amount, 51.3); // (25 * 2) + 1.30 flat Moolre Payment Charge

      const bc = await initializeMoolrePayment({
        productType: 'booking_code',
        payerPhone: '0241234567',
        bookingCodeId: 'bc_001',
        authUser: { uid: 'user_1', email: 'tester@example.com', phoneNumber: '0241234567' },
      });
      assert.equal(bc.amount, 16.3); // 15 + 1.30 flat Moolre Payment Charge
      assert.equal(bc.bookingCode, undefined);
      assert.ok(!JSON.stringify(bc).includes('SECRET-CODE-9999'));
      assert.ok(!JSON.stringify(store.get(`orders/${bc.orderId}`)).includes('SECRET-CODE-9999'));

      statusMap.set(bc.externalref, 1);
      const bcPaid = await verifyMoolreOrderPayment({
        orderId: bc.orderId,
        orderAccessToken: bc.orderAccessToken,
        authUser: { uid: 'user_1', email: 'tester@example.com' },
        adminEmails: [],
      });
      assert.equal(bcPaid.paymentStatus, 'success');
      assert.equal(bcPaid.bookingCode?.code, 'SECRET-CODE-9999');

      const ef = await initializeMoolrePayment({
        productType: 'efootball',
        payerPhone: '0241234567',
        efootballProductId: 'ef_100',
        platform: 'Mobile',
        accountIdentifier: 'konami_player_1',
        authUser: { uid: 'user_1', email: 'tester@example.com', phoneNumber: '0241234567' },
      });
      assert.equal(ef.amount, 21.3); // 20 + 1.30 flat Moolre Payment Charge
      assert.ok(store.has(`efootballOrders/${ef.orderId}`));

      const air = await initializeMoolrePayment({
        productType: 'airtime',
        payerPhone: '0241234567',
        recipientPhone: '0241234567',
        airtimeAmount: 10,
        authUser: { uid: 'user_1', email: 'tester@example.com', phoneNumber: '0241234567' },
      });
      assert.equal(air.amount, 11.3); // 10 + 1.30 flat Moolre Payment Charge (replaces service fee)

      const unlock = await initializeMoolrePayment({
        productType: 'agent_unlock',
        payerPhone: '0241234567',
        authUser: { uid: 'user_1', email: 'tester@example.com', phoneNumber: '0241234567' },
      });
      assert.equal(unlock.amount, 51.3); // 50 + 1.30 flat Moolre Payment Charge
    });

    await check('Callback enforces HMAC signature, replay timestamp, IP allowlist, deduplication, and batch hooks', async () => {
      // Create fresh pending order
      collectMode = 'tr099_direct';
      const ord = await initializeMoolrePayment({
        productType: 'data',
        payerPhone: '0241234567',
        recipientPhone: '0241234567',
        recipientNetwork: 'MTN',
        bundleId: 'mtn_1gb',
        authUser: { uid: 'user_1', email: 'tester@example.com', phoneNumber: '0241234567' },
      });

      const payload = JSON.stringify({
        event_id: 'evt_batch_001',
        event: 'transaction.batch',
        data: {
          hooks: [
            {
              externalref: ord.externalref,
              txstatus: 1,
              transactionid: 'MOO_BATCH_TX_1',
              amount: '7.80',
            },
          ],
        },
      });

      // Missing signature -> 401
      const noSig = await rawJsonRequest(mockBaseUrl, 'POST', '/api/payments/moolre/callback', payload);
      assert.equal(noSig.status, 401);

      // Bad signature -> 401
      const badSig = await rawJsonRequest(mockBaseUrl, 'POST', '/api/payments/moolre/callback', payload, {
        'X-Moolre-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`,
      });
      assert.equal(badSig.status, 401);

      // Expired timestamp -> 401
      const oldTs = Math.floor(Date.now() / 1000) - 600;
      const oldSig = computeMoolreSignature(oldTs, payload, process.env.MOOLRE_SIGNING_SECRET!);
      const expired = await rawJsonRequest(mockBaseUrl, 'POST', '/api/payments/moolre/callback', payload, {
        'X-Moolre-Signature': `t=${oldTs},v1=${oldSig}`,
      });
      assert.equal(expired.status, 401);

      // Optional IP allowlist blocks non-allowlisted IP
      process.env.MOOLRE_ENFORCE_CALLBACK_IP = 'true';
      const nowTs = Math.floor(Date.now() / 1000);
      const validSig = computeMoolreSignature(nowTs, payload, process.env.MOOLRE_SIGNING_SECRET!);
      const blockedIp = await rawJsonRequest(mockBaseUrl, 'POST', '/api/payments/moolre/callback', payload, {
        'X-Moolre-Signature': `t=${nowTs},v1=${validSig}`,
        'X-Forwarded-For': '203.0.113.10',
      });
      assert.equal(blockedIp.status, 403);
      process.env.MOOLRE_ENFORCE_CALLBACK_IP = 'false';

      // Valid signed callback + cross-check txstatus=1 confirms paid
      statusMap.set(ord.externalref, 1);
      const okCb = await rawJsonRequest(mockBaseUrl, 'POST', '/api/payments/moolre/callback', payload, {
        'X-Moolre-Signature': `t=${nowTs},v1=${validSig}`,
      });
      assert.equal(okCb.status, 200);
      assert.equal(okCb.json?.results?.[0]?.result, 'paid');
      assert.equal(store.get(`orders/${ord.orderId}`)?.paymentStatus, 'success');

      // Duplicate event_id is safely deduplicated
      const dupCb = await rawJsonRequest(mockBaseUrl, 'POST', '/api/payments/moolre/callback', payload, {
        'X-Moolre-Signature': `t=${nowTs},v1=${validSig}`,
      });
      assert.equal(dupCb.status, 200);
      assert.equal(dupCb.json?.duplicate, true);
    });

    await check('Declined order paid later sets paymentReviewRequired without overwriting declined status', async () => {
      collectMode = 'tr099_direct';
      const ord = await initializeMoolrePayment({
        productType: 'data',
        payerPhone: '0241234567',
        recipientPhone: '0241234567',
        recipientNetwork: 'MTN',
        bundleId: 'mtn_1gb',
        authUser: { uid: 'user_1', email: 'tester@example.com', phoneNumber: '0241234567' },
      });
      const existing = store.get(`orders/${ord.orderId}`)!;
      store.set(`orders/${ord.orderId}`, { ...existing, status: 'declined', fulfillmentStatus: 'declined' });

      statusMap.set(ord.externalref, 1);
      await verifyMoolreOrderPayment({
        orderId: ord.orderId,
        orderAccessToken: ord.orderAccessToken,
        authUser: { uid: 'user_1', email: 'tester@example.com' },
        adminEmails: [],
      });
      const after = store.get(`orders/${ord.orderId}`)!;
      assert.equal(after.status, 'declined');
      assert.equal(after.paymentStatus, 'success');
      assert.equal(after.paymentReviewRequired, true);
      assert.equal(after.paymentReviewReason, 'paid_after_declined');
    });

    await check('Failed txstatus=2 marks pending order failed without overwriting already-paid orders', async () => {
      collectMode = 'tr099_direct';
      const ord = await initializeMoolrePayment({
        productType: 'data',
        payerPhone: '0241234567',
        recipientPhone: '0241234567',
        recipientNetwork: 'MTN',
        bundleId: 'mtn_1gb',
        authUser: { uid: 'user_1', email: 'tester@example.com', phoneNumber: '0241234567' },
      });
      statusMap.set(ord.externalref, 2);
      const failRes = await verifyMoolreOrderPayment({
        orderId: ord.orderId,
        orderAccessToken: ord.orderAccessToken,
        authUser: { uid: 'user_1', email: 'tester@example.com' },
        adminEmails: [],
      });
      assert.equal(failRes.paymentStatus, 'failed');

      // Already-paid order must never downgrade to failed
      statusMap.set(dataExternalRef, 2);
      const safeRes = await verifyMoolreOrderPayment({
        orderId: dataOrderId,
        orderAccessToken: dataOrderToken,
        authUser: { uid: 'user_1', email: 'tester@example.com' },
        adminEmails: [],
      });
      assert.equal(safeRes.paymentStatus, 'success');
      assert.equal(store.get(`orders/${dataOrderId}`)?.paymentStatus, 'success');
    });

    await check('Order status endpoint requires valid ownership token or owner auth', async () => {
      await assert.rejects(
        () =>
          getMoolreOrderStatus({
            orderId: dataOrderId,
            orderAccessToken: 'wrong-token',
            authUser: { uid: 'other_user', email: 'other@example.com' },
            adminEmails: [],
          }),
        (err: any) => err?.statusCode === 403
      );

      const okStatus = await getMoolreOrderStatus({
        orderId: dataOrderId,
        orderAccessToken: dataOrderToken,
        authUser: null,
        adminEmails: [],
      });
      assert.equal(okStatus.paymentStatus, 'success');
      assert.equal(okStatus.orderId, dataOrderId);
    });

    await check('Exact nanosecond updateTime round-trips without rounding above stored version', async () => {
      const { Timestamp } = await import('firebase-admin/firestore');
      const samples = [
        new Timestamp(1766217600, 123600000),
        new Timestamp(1766217600, 999999999),
        new Timestamp(1766217600, 100),
        new Timestamp(1766217600, 500000),
        new Timestamp(1766217600, 0),
      ];
      for (const orig of samples) {
        const formatted = formatExactFirestoreTimestamp(orig);
        const parsed = parseExactFirestoreTimestamp(formatted, Timestamp);
        assert.ok(parsed, `Failed to parse ${formatted}`);
        assert.equal(parsed.seconds, orig.seconds, `seconds mismatch for ${formatted}`);
        assert.equal(parsed.nanoseconds, orig.nanoseconds, `nanoseconds mismatch for ${formatted}`);
      }
      assert.equal(typeof serverAdminOrderOps.commitAtomic, 'function');
    });

    await check('Admin accept (processing) and delete are never overwritten or resurrected by Moolre', async () => {
      collectMode = 'tr099_direct';
      const ord = await initializeMoolrePayment({
        productType: 'data',
        payerPhone: '0241234567',
        recipientPhone: '0241234567',
        recipientNetwork: 'MTN',
        bundleId: 'mtn_1gb',
        authUser: { uid: 'user_1', email: 'tester@example.com', phoneNumber: '0241234567' },
      });

      // Simulate admin accepting order -> processing while payment confirms
      const pendingDoc = store.get(`orders/${ord.orderId}`)!;
      store.set(`orders/${ord.orderId}`, {
        ...pendingDoc,
        status: 'processing',
        fulfillmentStatus: 'PROCESSING',
        adminStatus: 'PROCESSING',
      });
      statusMap.set(ord.externalref, 1);
      await verifyMoolreOrderPayment({
        orderId: ord.orderId,
        orderAccessToken: ord.orderAccessToken,
        authUser: { uid: 'user_1', email: 'tester@example.com' },
        adminEmails: [],
      });
      const afterAcceptPay = store.get(`orders/${ord.orderId}`)!;
      assert.equal(afterAcceptPay.status, 'processing');
      assert.equal(afterAcceptPay.fulfillmentStatus, 'PROCESSING');
      assert.equal(afterAcceptPay.paymentStatus, 'success');

      // Simulate admin deleting order -> subsequent Moolre verify/callback must NOT recreate it
      store.delete(`orders/${ord.orderId}`);
      await assert.rejects(
        () =>
          verifyMoolreOrderPayment({
            orderId: ord.orderId,
            orderAccessToken: ord.orderAccessToken,
            authUser: { uid: 'user_1', email: 'tester@example.com' },
            adminEmails: [],
          }),
        (err: any) => err?.statusCode === 404 && err?.code === 'ORDER_NOT_FOUND'
      );
      assert.equal(store.has(`orders/${ord.orderId}`), false);
    });

    await check('Moolre order callback uses exact same orders collection and returns order_not_found after delete', async () => {
      const missingRef = 'MOO_DELETED_00000001';
      const payload = JSON.stringify({
        event_id: 'evt_deleted_001',
        event: 'transaction.completed',
        data: { externalref: missingRef, txstatus: 1, transactionid: 'TX_DEL_1', amount: '7.80' },
      });
      const nowTs = Math.floor(Date.now() / 1000);
      const validSig = computeMoolreSignature(nowTs, payload, process.env.MOOLRE_SIGNING_SECRET!);
      const r = await rawJsonRequest(mockBaseUrl, 'POST', '/api/payments/moolre/callback', payload, {
        'X-Moolre-Signature': `t=${nowTs},v1=${validSig}`,
      });
      assert.equal(r.status, 200);
      assert.equal(r.json?.results?.[0]?.result, 'order_not_found');
    });

    // Clean check that crypto randomness works cleanly
    assert.ok(crypto.randomBytes(4).length === 4);

    console.log(`\nALL ${passed} MOOLRE PRODUCTION VERIFICATION CHECKS PASSED.`);
  } finally {
    setMoolreDbAdapterForTests(null);
    setMoolreClientForTests(null);
    setMoolreCallbackClientForTests(null);
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await closeServer(realServer);
    await closeServer(mockServer);
  }
}

main().catch((err) => {
  console.error('VERIFICATION FAILED:', err);
  process.exit(1);
});
