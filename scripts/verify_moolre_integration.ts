import http from 'http';
import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import admin from 'firebase-admin';

process.env.DATAGHANA_DISABLE_AUTOSTART = '1';
process.env.MOOLRE_ENVIRONMENT = 'sandbox';
process.env.MOOLRE_API_USER = 'test_moolre_user';
process.env.MOOLRE_PUBLIC_KEY = 'pk_test_123';
process.env.MOOLRE_API_KEY = 'sk_test_123';
process.env.MOOLRE_ACCOUNT_NUMBER = '107909100001';
process.env.MOOLRE_SIGNING_SECRET = 'moolre_hmac_test_secret_2026';

import type {
    MoolreDbAdapter,
    MoolreDbDocRef,
    MoolreDbTransaction,
} from '../server/payments/moolre/moolreFirestore';
import {
    FencingLockError,
    MOOLRE_ADMIN_APP_NAME,
    acquireDistributedOrderLock,
    confirmMoolreOrderDocsAtomic,
    getFirebaseAdminCredentialsStatus,
    getMoolreAdminApp,
    getMoolreDbAdapter,
    getMoolreFirebaseReadiness,
    getMoolreFirestoreDatabaseId,
    initializeMoolreStagingAdminFromEnv,
    isAdminFirestoreConfigured,
    listRetryableMoolreCallbackEvents,
    releaseDistributedOrderLock,
    resetMoolreAdminAppForTests,
    setFirebaseAdminCredentialsStatus,
    setMoolreDbAdapterForTests,
    verifyMoolreStagingIdToken,
} from '../server/payments/moolre/moolreFirestore';
import { getMoolreConfig, getMoolreStagingAdminEmails, isMoolreStagingMode, normalizeClientIp } from '../server/payments/moolre/moolreConfig';
import { buildMoolreSignatureHeader } from '../server/payments/moolre/moolreSignature';
import type { MoolreHttpClient } from '../server/payments/moolre/moolreClient';

function deepClone<T>(val: T): T {
    if (val === undefined) return undefined as T;
    return JSON.parse(JSON.stringify(val));
}

function createTransactionalMockDb() {
    const store = new Map<string, Map<string, Record<string, any>>>();
    let txChain: Promise<any> = Promise.resolve();

    function getCol(name: string): Map<string, Record<string, any>> {
        let col = store.get(name);
        if (!col) {
            col = new Map();
            store.set(name, col);
        }
        return col;
    }

    function applyValue(existingVal: any, incoming: any): any {
        if (incoming && typeof incoming === 'object') {
            if (incoming.__serverTimestamp) {
                return new Date().toISOString();
            }
            if (typeof incoming.__increment === 'number') {
                const cur = typeof existingVal === 'number' && Number.isFinite(existingVal) ? existingVal : 0;
                return cur + incoming.__increment;
            }
        }
        return deepClone(incoming);
    }

    function mergeDocs(target: Record<string, any>, patch: Record<string, any>, merge: boolean): Record<string, any> {
        const out: Record<string, any> = merge ? deepClone(target) : {};
        for (const [k, v] of Object.entries(patch || {})) {
            if (v === undefined) continue;
            out[k] = applyValue(out[k], v);
        }
        return out;
    }

    const adapter: MoolreDbAdapter = {
        doc: (collectionName: string, docId: string): MoolreDbDocRef => ({
            path: `${collectionName}/${docId}`,
            collection: collectionName,
            id: docId,
        }),
        getDoc: async (collectionName: string, docId: string) => {
            const col = getCol(collectionName);
            const entry = col.get(docId);
            return {
                exists: Boolean(entry),
                id: docId,
                data: () => (entry ? deepClone(entry) : undefined),
            };
        },
        setDoc: async (collectionName: string, docId: string, data: Record<string, any>, merge = true) => {
            const col = getCol(collectionName);
            const existing = col.get(docId) || {};
            col.set(docId, mergeDocs(existing, data, merge));
        },
        queryWhereEqual: async (collectionName: string, field: string, value: any, limitCount = 25) => {
            const col = getCol(collectionName);
            const results: Array<{ id: string; data: Record<string, any> }> = [];
            for (const [id, data] of col.entries()) {
                if (data[field] === value) {
                    results.push({ id, data: deepClone(data) });
                    if (results.length >= limitCount) break;
                }
            }
            return results;
        },
        queryWhereIn: async (collectionName: string, field: string, values: any[], limitCount = 25) => {
            const col = getCol(collectionName);
            const wanted = new Set(values);
            const results: Array<{ id: string; data: Record<string, any> }> = [];
            for (const [id, data] of col.entries()) {
                if (wanted.has(data[field])) {
                    results.push({ id, data: deepClone(data) });
                    if (results.length >= limitCount) break;
                }
            }
            return results;
        },
        runTransaction: <T>(fn: (tx: MoolreDbTransaction) => Promise<T>): Promise<T> => {
            const run = txChain.then(async () => {
                // Stage writes in a cloned overlay so thrown errors abort atomically
                const overlay = new Map<string, Record<string, any>>();
                const tx: MoolreDbTransaction = {
                    get: async (ref: MoolreDbDocRef) => {
                        if (overlay.has(ref.path)) {
                            const staged = overlay.get(ref.path)!;
                            return { exists: true, id: ref.id, data: () => deepClone(staged) };
                        }
                        const col = getCol(ref.collection);
                        const existing = col.get(ref.id);
                        return {
                            exists: Boolean(existing),
                            id: ref.id,
                            data: () => (existing ? deepClone(existing) : undefined),
                        };
                    },
                    set: (ref: MoolreDbDocRef, data: Record<string, any>, options?: { merge?: boolean }) => {
                        const existing = overlay.has(ref.path)
                            ? overlay.get(ref.path)!
                            : getCol(ref.collection).get(ref.id) || {};
                        overlay.set(ref.path, mergeDocs(existing, data, options?.merge ?? false));
                    },
                    update: (ref: MoolreDbDocRef, data: Record<string, any>) => {
                        const existing = overlay.has(ref.path)
                            ? overlay.get(ref.path)!
                            : getCol(ref.collection).get(ref.id);
                        if (!existing) {
                            throw new Error(`Document ${ref.path} does not exist for tx.update`);
                        }
                        overlay.set(ref.path, mergeDocs(existing, data, true));
                    },
                };

                const result = await fn(tx);
                for (const [fullPath, value] of overlay.entries()) {
                    const slash = fullPath.indexOf('/');
                    const colName = fullPath.slice(0, slash);
                    const id = fullPath.slice(slash + 1);
                    getCol(colName).set(id, value);
                }
                return result;
            });
            txChain = run.catch(() => {});
            return run;
        },
        serverTimestamp: () => ({ __serverTimestamp: true }),
        increment: (n: number) => ({ __increment: n }),
    };

    return { store, getCol, adapter };
}

async function httpJson(
    baseUrl: string,
    method: string,
    routePath: string,
    body?: any,
    headers?: Record<string, string>
): Promise<{ status: number; json: any; raw: string }> {
    const payload =
        body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const res = await fetch(`${baseUrl}${routePath}`, {
        method,
        headers: {
            ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...(headers || {}),
        },
        ...(payload !== undefined ? { body: payload } : {}),
    });
    const raw = await res.text();
    let json: any = null;
    try {
        json = JSON.parse(raw);
    } catch {
        json = { raw };
    }
    return { status: res.status, json, raw };
}

async function runTests() {
    const ledgerFile = path.join(os.tmpdir(), 'dgn-order-ledger.json');
    const hadLedgerFile = fs.existsSync(ledgerFile);
    const originalLedgerBackup = hadLedgerFile ? fs.readFileSync(ledgerFile, 'utf8') : null;

    const {
        app,
        serverAuthOps,
        gatewayHttpClient,
        withOrderUpdateLock,
        localOrderLedger,
        localVerifiedPayments,
        stagingOrderLedger,
        stagingVerifiedPayments,
        STAGING_ORDER_LEDGER_FILE,
        getEffectiveAdminEmails,
        calculateAuthoritativePrice,
        isServiceStocked,
        resolveOrderDocByReference,
        recordLocalOrder,
        moolrePaymentService,
        executeFencedAdminOrderUpdate,
        initializeFirebaseAdminFromEnv,
        initializeDefaultFirebaseAdmin,
        isDefaultAdminFirestoreConfigured,
        isMoolreStagingAdminFirestoreReady,
    } = await import('../server');

    const origVerifyIdToken = serverAuthOps.verifyIdToken;
    const origHttpClient = (moolrePaymentService as any).deps.httpClient;
    const origGlobalStagingMode = process.env.MOOLRE_STAGING_MODE;
    const origGlobalStagingAdmins = process.env.MOOLRE_STAGING_ADMIN_EMAILS;

    // Tests 1–13 verify Moolre's staging workflow on the mock `moolre-staging` adapter
    process.env.MOOLRE_STAGING_MODE = 'true';
    process.env.MOOLRE_STAGING_ADMIN_EMAILS = 'jeffreybonneya@gmail.com';

    serverAuthOps.verifyIdToken = async (token: string) => {
        if (token === 'admin-token') {
            return { uid: 'admin-1', email: 'jeffreybonneya@gmail.com', phone_number: '' } as any;
        }
        if (token === 'user-token') {
            return { uid: 'user-1', email: 'buyer@example.com', phone_number: '' } as any;
        }
        throw new Error('Invalid token');
    };

    const { store, getCol, adapter } = createTransactionalMockDb();
    setMoolreDbAdapterForTests(adapter);

    const testServer = http.createServer(app);
    await new Promise<void>((resolve) => testServer.listen(0, '127.0.0.1', () => resolve()));
    const { port } = testServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${port}`;

    let passed = 0;
    const pass = (name: string) => {
        passed++;
        console.log(`  PASS [${passed}]: ${name}`);
    };

    try {
        // =========================================================================
        // TEST 1: Fail-Closed Behavior when Durable Firestore Adapter is Missing
        // =========================================================================
        setMoolreDbAdapterForTests(null);
        // Seed ledger ONLY so route resolves order before initialize calls durable storage
        recordLocalOrder('ORD_FAIL_CLOSED', {
            id: 'ORD_FAIL_CLOSED',
            userId: 'user-1',
            phone: '0241112222',
            amount: 15,
            status: 'pending',
            paymentStatus: 'pending',
            orderAccessToken: 'tok-fail-closed',
        });

        const failInit = await httpJson(baseUrl, 'POST', '/api/payments/moolre/initialize', {
            orderId: 'ORD_FAIL_CLOSED',
            orderAccessToken: 'tok-fail-closed',
            channel: 'MTN',
            payerPhone: '0241112222',
        });
        assert.strictEqual(failInit.status, 503, `Expected 503 fail-closed when Firestore unavailable, got ${failInit.status}`);

        // Confirm zero os.tmpdir() Moolre payment-state fallback files exist (isolated staging order ledger is separate)
        const stagingLedgerBasename = path.basename(STAGING_ORDER_LEDGER_FILE);
        const tmpFiles = fs.readdirSync(os.tmpdir()).filter((f) => f.includes('moolre') && f !== stagingLedgerBasename);
        assert.strictEqual(tmpFiles.length, 0, `Unexpected Moolre tmp files created: ${tmpFiles.join(', ')}`);
        pass('Fail-closed 503 when durable Firestore unavailable, zero os.tmpdir() fallback');

        localOrderLedger.clear();
        setMoolreDbAdapterForTests(adapter);

        // =========================================================================
        // TEST 2: Exact Moolre Sequence (TP14 -> OTP without Idempotency-Key -> TP17 -> Final w/ Idempotency-Key -> TR099)
        // =========================================================================
        const capturedMoolreCalls: Array<{ url: string; data: any; headers: Record<string, any> }> = [];
        let moolreStep = 0;

        const mockClient: MoolreHttpClient = {
            post: async (url: string, data?: any, config?: any) => {
                capturedMoolreCalls.push({ url, data: deepClone(data), headers: deepClone(config?.headers || {}) });
                if (url.endsWith('/open/transact/payment')) {
                    moolreStep++;
                    if (moolreStep === 1) {
                        return { status: 200, data: { status: 1, code: 'TP14', message: 'Verification OTP sent via SMS' } };
                    }
                    if (moolreStep === 2) {
                        return { status: 200, data: { status: 1, code: 'TP17', message: 'OTP verified cleanly' } };
                    }
                    if (moolreStep === 3) {
                        return {
                            status: 200,
                            data: {
                                status: 1,
                                code: 'TR099',
                                message: 'Payment prompt sent to subscriber',
                                data: { transactionid: 'MLR_TX_1001' },
                            },
                        };
                    }
                }
                if (url.endsWith('/open/transact/status')) {
                    return {
                        status: 200,
                        data: {
                            status: 1,
                            data: {
                                txstatus: 1,
                                amount: '25.00',
                                currency: 'GHS',
                                transactionid: 'MLR_TX_1001',
                                accountnumber: '107909100001',
                                externalref: data?.externalref,
                            },
                        },
                    };
                }
                throw new Error(`Unexpected Moolre URL: ${url}`);
            },
        };
        (moolrePaymentService as any).deps.httpClient = mockClient;

        const orderId1 = 'ORD_MLR_SEQ_1';
        await adapter.setDoc('orders', orderId1, {
            id: orderId1,
            userId: 'user-1',
            email: 'buyer@example.com',
            phone: '0244556677',
            network: 'MTN',
            bundle: '5GB',
            amount: 25,
            finalPrice: 25,
            status: 'pending',
            paymentStatus: 'pending',
            orderAccessToken: 'tok-seq-1',
            referredBy: 'REF_FRIEND_1',
        });
        await adapter.setDoc('users', 'REF_FRIEND_1', {
            id: 'REF_FRIEND_1',
            referralBalance: 0,
            referralEarnings: 0,
        });

        // Step A: Initialize (no Idempotency-Key!)
        const initRes = await httpJson(baseUrl, 'POST', '/api/payments/moolre/initialize', {
            orderId: orderId1,
            orderAccessToken: 'tok-seq-1',
            channel: 'MTN',
            payerPhone: '0244556677',
        });
        assert.strictEqual(initRes.status, 200);
        assert.strictEqual(initRes.json.requiresOtp, true);
        assert.strictEqual(initRes.json.code, 'TP14');
        const extRef1 = initRes.json.externalref;
        assert(extRef1.startsWith('DGN_MLR_'), 'externalref must carry Moolre prefix');

        assert.strictEqual(capturedMoolreCalls.length, 1);
        assert.strictEqual(
            capturedMoolreCalls[0].headers['Idempotency-Key'],
            undefined,
            'Initial request before TP14 MUST NOT include Idempotency-Key'
        );

        // Verify order stayed 'pending' (immediately visible to Admin, not marked paid prematurely)
        const orderAfterInit = (await adapter.getDoc('orders', orderId1)).data()!;
        assert.strictEqual(orderAfterInit.status, 'pending');
        assert.strictEqual(orderAfterInit.paymentStatus, 'pending');

        // Step B: Verify OTP -> sends otpcode (NO Idempotency-Key) -> receives TP17 -> immediately sends clean payload WITH Idempotency-Key: extRef1 -> TR099
        const otpRes = await httpJson(baseUrl, 'POST', '/api/payments/moolre/verify-otp', {
            orderId: orderId1,
            orderAccessToken: 'tok-seq-1',
            externalref: extRef1,
            otpcode: '123456',
        });
        assert.strictEqual(otpRes.status, 200);
        assert.strictEqual(otpRes.json.otpVerified, true);
        assert.strictEqual(otpRes.json.promptSent, true);
        assert.strictEqual(otpRes.json.status, 'pending');
        assert.strictEqual(otpRes.json.code, 'TR099');

        assert.strictEqual(capturedMoolreCalls.length, 3);
        // Call 2: OTP submission -> otpcode present, NO Idempotency-Key, SAME externalref
        assert.strictEqual(capturedMoolreCalls[1].data.otpcode, '123456');
        assert.strictEqual(capturedMoolreCalls[1].data.externalref, extRef1);
        assert.strictEqual(capturedMoolreCalls[1].headers['Idempotency-Key'], undefined);
        // Call 3: Post-TP17 final prompt -> NO otpcode, HAS Idempotency-Key === extRef1, SAME externalref
        assert.strictEqual(capturedMoolreCalls[2].data.otpcode, undefined);
        assert.strictEqual(capturedMoolreCalls[2].data.externalref, extRef1);
        assert.strictEqual(capturedMoolreCalls[2].headers['Idempotency-Key'], extRef1);

        pass('Exact Moolre TP14 -> OTP -> TP17 -> final Idempotency-Key sequence & headers verified');

        // =========================================================================
        // TEST 3: Post-TP17 Network Timeout Recovery via /status (no new externalref)
        // =========================================================================
        let timeoutCallCount = 0;
        (moolrePaymentService as any).deps.httpClient = {
            post: async (url: string, data?: any, config?: any) => {
                timeoutCallCount++;
                if (url.endsWith('/open/transact/payment') && data?.otpcode) {
                    return { status: 200, data: { status: 1, code: 'TP17', message: 'OTP ok' } };
                }
                if (url.endsWith('/open/transact/payment') && !data?.otpcode && timeoutCallCount === 2) {
                    const err: any = new Error('Gateway socket timeout');
                    err.code = 'ETIMEDOUT';
                    throw err;
                }
                if (url.endsWith('/open/transact/status')) {
                    return {
                        status: 200,
                        data: { status: 1, data: { txstatus: 0, externalref: data?.externalref } },
                    };
                }
                throw new Error(`Unexpected timeout test call #${timeoutCallCount}: ${url}`);
            },
        };

        const orderIdTimeout = 'ORD_MLR_TIMEOUT';
        await adapter.setDoc('orders', orderIdTimeout, {
            id: orderIdTimeout,
            userId: 'user-1',
            phone: '0244000011',
            amount: 10,
            status: 'pending',
            paymentStatus: 'pending',
            orderAccessToken: 'tok-timeout',
        });
        await adapter.setDoc('moolre_payment_attempts', 'DGN_MLR_TIMEOUT_REF1', {
            externalref: 'DGN_MLR_TIMEOUT_REF1',
            orderId: orderIdTimeout,
            expectedAmount: 10,
            currency: 'GHS',
            channel: '13',
            payer: '233244000011',
            status: 'otp_required',
            environment: 'sandbox',
            otpRequired: true,
            otpVerified: false,
            promptSent: false,
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
        });

        const timeoutOtpRes = await httpJson(baseUrl, 'POST', '/api/payments/moolre/verify-otp', {
            orderId: orderIdTimeout,
            orderAccessToken: 'tok-timeout',
            externalref: 'DGN_MLR_TIMEOUT_REF1',
            otpcode: '654321',
        });
        assert.strictEqual(timeoutOtpRes.status, 200);
        assert.strictEqual(timeoutOtpRes.json.promptSent, true);
        assert.strictEqual(timeoutOtpRes.json.externalref, 'DGN_MLR_TIMEOUT_REF1');
        assert.strictEqual(timeoutOtpRes.json.status, 'pending');
        pass('Post-TP17 timeout checks /open/transact/status on existing externalref without duplicate charge');

        // Restore standard mock client
        (moolrePaymentService as any).deps.httpClient = mockClient;

        // =========================================================================
        // TEST 4: Callback HMAC-SHA256, Durable Event Recording Before 200, Duplicate & Transient 500 Retry
        // =========================================================================
        const callbackPayloadObj = {
            event_id: 'evt_moolre_001',
            data: {
                externalref: extRef1,
                transactionid: 'MLR_TX_1001',
                txstatus: 1,
                amount: '25.00',
                currency: 'GHS',
                accountnumber: '107909100001',
                payer: '233244556677',
                payernetwork: 'MTN',
            },
        };
        const rawCbBody = JSON.stringify(callbackPayloadObj);

        // Missing header -> 400
        const cbMissingSig = await httpJson(baseUrl, 'POST', '/api/payments/moolre/callback', rawCbBody);
        assert.strictEqual(cbMissingSig.status, 400);

        // Tampered header -> 401
        const cbBadSig = await httpJson(baseUrl, 'POST', '/api/payments/moolre/callback', rawCbBody, {
            'X-Moolre-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'a'.repeat(64)}`,
        });
        assert.strictEqual(cbBadSig.status, 401);

        // Expired timestamp -> 401
        const oldTs = Math.floor(Date.now() / 1000) - 999;
        const cbExpiredSig = await httpJson(baseUrl, 'POST', '/api/payments/moolre/callback', rawCbBody, {
            'X-Moolre-Signature': buildMoolreSignatureHeader(rawCbBody, process.env.MOOLRE_SIGNING_SECRET!, oldTs),
        });
        assert.strictEqual(cbExpiredSig.status, 401);

        // Non-collection account webhook -> 200 ignored
        const accountWebhookRaw = JSON.stringify({ event: 'payout.completed', webhook: 1, data: { hooks: [] } });
        const cbAccountHook = await httpJson(baseUrl, 'POST', '/api/payments/moolre/callback', accountWebhookRaw, {
            'X-Moolre-Signature': buildMoolreSignatureHeader(accountWebhookRaw, process.env.MOOLRE_SIGNING_SECRET!),
        });
        assert.strictEqual(cbAccountHook.status, 200);
        assert.strictEqual(cbAccountHook.json.ignored, true);

        // Valid callback -> confirmed atomically -> Paystack-matching lifecycle separation
        await adapter.setDoc('agents', 'agent_99', {
            id: 'agent_99',
            profit_balance: 0,
        });
        await adapter.setDoc('orders', orderId1, {
            ...(await adapter.getDoc('orders', orderId1)).data()!,
            agentId: 'agent_99',
            agent_id: 'agent_99',
            isAgentOrder: true,
            agent_profit: 3.5,
            profit: 3.5,
        });
        await adapter.setDoc('agent_orders', orderId1, {
            id: orderId1,
            orderId: orderId1,
            agent_id: 'agent_99',
            agentId: 'agent_99',
            agent_profit: 3.5,
            status: 'pending',
            paymentStatus: 'pending',
        });

        const validSigHeader = buildMoolreSignatureHeader(rawCbBody, process.env.MOOLRE_SIGNING_SECRET!);
        const cbOk = await httpJson(baseUrl, 'POST', '/api/payments/moolre/callback', rawCbBody, {
            'X-Moolre-Signature': validSigHeader,
        });
        assert.strictEqual(cbOk.status, 200);
        assert.strictEqual(cbOk.json.received, true);

        // Check durable event stored BEFORE / ON processing
        const evtDoc = (await adapter.getDoc('moolre_callback_events', 'evt_moolre_001')).data()!;
        assert.strictEqual(evtDoc.status, 'processed');

        // Duplicate delivery -> returns duplicate: true idempotently
        const cbDup = await httpJson(baseUrl, 'POST', '/api/payments/moolre/callback', rawCbBody, {
            'X-Moolre-Signature': buildMoolreSignatureHeader(rawCbBody, process.env.MOOLRE_SIGNING_SECRET!),
        });
        assert.strictEqual(cbDup.status, 200);
        assert.strictEqual(cbDup.json.duplicate, true);

        // Verify Paystack-aligned lifecycle: paymentStatus === 'success', status === 'paid' (NEVER processing/delivered!)
        const confirmedOrder = (await adapter.getDoc('orders', orderId1)).data()!;
        assert.strictEqual(confirmedOrder.paymentStatus, 'success');
        assert.strictEqual(confirmedOrder.status, 'paid');
        assert.notStrictEqual(confirmedOrder.status, 'processing');
        assert.notStrictEqual(confirmedOrder.status, 'delivered');
        const agentBeforeDelivery = (await adapter.getDoc('agents', 'agent_99')).data()!;
        assert.strictEqual(agentBeforeDelivery.profit_balance, 0, 'Agent profit MUST NOT credit before Admin marks Delivered');

        pass('Callback signature checks, durable event log, duplicate idempotency & Paystack-aligned paid status verified');

        // =========================================================================
        // TEST 5: Admin Manual Accept (paid -> processing) & Deliver (processing -> delivered + 1x agent profit)
        // =========================================================================
        const acceptRes = await httpJson(
            baseUrl,
            'POST',
            `/api/admin/orders/${orderId1}/status`,
            { status: 'processing', baseFulfillmentUpdatedAtMs: 0 },
            { Authorization: 'Bearer admin-token' }
        );
        assert.strictEqual(acceptRes.status, 200);
        assert.strictEqual(acceptRes.json.order.status, 'processing');
        assert.strictEqual(acceptRes.json.order.paymentStatus, 'success');
        assert.strictEqual((await adapter.getDoc('agents', 'agent_99')).data()!.profit_balance, 0);

        const deliverRes = await httpJson(
            baseUrl,
            'POST',
            `/api/admin/orders/${orderId1}/status`,
            {
                status: 'delivered',
                baseFulfillmentUpdatedAtMs: acceptRes.json.order.fulfillmentUpdatedAtMs,
            },
            { Authorization: 'Bearer admin-token' }
        );
        assert.strictEqual(deliverRes.status, 200);
        assert.strictEqual(deliverRes.json.order.status, 'delivered');
        assert.strictEqual(deliverRes.json.order.paymentStatus, 'success');
        assert.strictEqual(deliverRes.json.profitCredited, 3.5);
        assert.strictEqual((await adapter.getDoc('agents', 'agent_99')).data()!.profit_balance, 3.5);

        // Delivering again must NOT double-credit agent profit
        const redeliverRes = await httpJson(
            baseUrl,
            'POST',
            `/api/admin/orders/${orderId1}/status`,
            {
                status: 'delivered',
                baseFulfillmentUpdatedAtMs: deliverRes.json.order.fulfillmentUpdatedAtMs,
            },
            { Authorization: 'Bearer admin-token' }
        );
        assert.strictEqual(redeliverRes.status, 200);
        assert.strictEqual(redeliverRes.json.profitCredited, 0);
        assert.strictEqual((await adapter.getDoc('agents', 'agent_99')).data()!.profit_balance, 3.5);

        pass('Manual Admin Accept -> processing & Deliver -> delivered + single agent profit credit verified');

        // =========================================================================
        // TEST 6: Distributed Lock Fencing (`order_locks/{orderId}`) across BOTH Moolre & Admin Updates
        // =========================================================================
        const lockOrderId = 'ORD_FENCE_1';
        await adapter.setDoc('orders', lockOrderId, {
            id: lockOrderId,
            phone: '0249998888',
            amount: 20,
            status: 'pending',
            paymentStatus: 'pending',
        });

        const lease1 = await acquireDistributedOrderLock(lockOrderId, 'op_one', { leaseMs: 1000 });
        assert.strictEqual(lease1.generation, 1);

        await releaseDistributedOrderLock(lockOrderId, lease1.ownerToken, lease1.generation);
        const lease2 = await acquireDistributedOrderLock(lockOrderId, 'op_two', { leaseMs: 10_000 });
        assert.strictEqual(lease2.generation, 2, 'Lock generation must increment monotonically across acquisitions');

        // Old lease1 tries to release lease2 -> must NOT clear lease2!
        await releaseDistributedOrderLock(lockOrderId, lease1.ownerToken, lease1.generation);
        const lockDocAfterWrongRelease = (await adapter.getDoc('order_locks', lockOrderId)).data()!;
        assert.strictEqual(lockDocAfterWrongRelease.ownerToken, lease2.ownerToken);

        // Stale lease1 MUST fail inside confirmMoolreOrderDocsAtomic with FencingLockError (409)
        await assert.rejects(
            () =>
                confirmMoolreOrderDocsAtomic({
                    orderId: lockOrderId,
                    externalref: 'DGN_MLR_STALE_1',
                    amountPaid: 20,
                    expectedAmount: 20,
                    currency: 'GHS',
                    channel: 'MTN',
                    payer: '233249998888',
                    paymentMethodLabel: 'Moolre (MTN)',
                    paymentTimestamp: new Date().toISOString(),
                    source: 'callback',
                    lease: {
                        orderId: lockOrderId,
                        ownerToken: lease1.ownerToken,
                        generation: lease1.generation,
                        leaseExpiresAtMs: lease1.leaseExpiresAtMs,
                        distributed: true,
                        aborted: false,
                        isExpired: () => false,
                        assertValid: () => {},
                    },
                }),
            (err: any) => err instanceof FencingLockError && err.httpStatus === 409
        );

        // Stale lease1 MUST also fail inside executeFencedAdminOrderUpdate (handleAdminUpdateOrderStatus) with FencingLockError (409)
        await assert.rejects(
            () =>
                executeFencedAdminOrderUpdate({
                    orderId: lockOrderId,
                    requestedStatus: 'processing',
                    baseFulfillmentUpdatedAtMs: 0,
                    revertAgentProfit: false,
                    adminEmail: 'jeffreybonneya@gmail.com',
                    lease: {
                        orderId: lockOrderId,
                        ownerToken: lease1.ownerToken,
                        generation: lease1.generation,
                        leaseExpiresAtMs: lease1.leaseExpiresAtMs,
                        distributed: true,
                        aborted: false,
                        isExpired: () => false,
                        assertValid: () => {},
                    },
                }),
            (err: any) => err instanceof FencingLockError && err.httpStatus === 409
        );

        await releaseDistributedOrderLock(lockOrderId, lease2.ownerToken, lease2.generation);
        pass('Distributed lock monotonic generation, safe release, and stale-owner rejection on BOTH Moolre & Admin verified');

        // =========================================================================
        // TEST 7: Paid-After-Declined Protection & Admin Review Resolution
        // =========================================================================
        const declinedOrderId = 'ORD_DECLINED_PAID_1';
        const declinedExtRef = 'DGN_MLR_DECLINED_REF_1';
        await adapter.setDoc('orders', declinedOrderId, {
            id: declinedOrderId,
            userId: 'user-1',
            phone: '0247776666',
            network: 'Telecel',
            bundle: 'AGENT ACCESS UNLOCK',
            amount: 30,
            finalPrice: 30,
            status: 'pending',
            paymentStatus: 'pending',
            referredBy: 'REF_FRIEND_1',
        });
        await adapter.setDoc('users', 'user-1', { id: 'user-1', isAgent: false });
        await adapter.setDoc('moolre_payment_attempts', declinedExtRef, {
            externalref: declinedExtRef,
            orderId: declinedOrderId,
            expectedAmount: 30,
            currency: 'GHS',
            channel: '9',
            payer: '233247776666',
            status: 'pending',
            environment: 'sandbox',
            otpRequired: false,
            otpVerified: true,
            promptSent: true,
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
        });

        // Admin declines the pending order BEFORE payment arrives
        const declineRes = await httpJson(
            baseUrl,
            'POST',
            `/api/admin/orders/${declinedOrderId}/status`,
            { status: 'declined', baseFulfillmentUpdatedAtMs: 0 },
            { Authorization: 'Bearer admin-token' }
        );
        assert.strictEqual(declineRes.status, 200);
        assert.strictEqual(declineRes.json.order.status, 'declined');

        // Late Moolre payment arrives for that declined order
        const lateCbObj = {
            event_id: 'evt_moolre_late_001',
            data: {
                externalref: declinedExtRef,
                transactionid: 'MLR_TX_LATE_99',
                txstatus: 1,
                amount: '30.00',
                currency: 'GHS',
                accountnumber: '107909100001',
                payer: '233247776666',
                payernetwork: 'Telecel',
            },
        };
        const lateCbRaw = JSON.stringify(lateCbObj);
        const lateCbRes = await httpJson(baseUrl, 'POST', '/api/payments/moolre/callback', lateCbRaw, {
            'X-Moolre-Signature': buildMoolreSignatureHeader(lateCbRaw, process.env.MOOLRE_SIGNING_SECRET!),
        });
        assert.strictEqual(lateCbRes.status, 200);

        const afterLatePayOrder = (await adapter.getDoc('orders', declinedOrderId)).data()!;
        assert.strictEqual(afterLatePayOrder.paymentStatus, 'success');
        assert.strictEqual(afterLatePayOrder.status, 'declined', 'Declined order status MUST be preserved');
        assert.strictEqual(afterLatePayOrder.paidAfterDeclined, true);
        assert.strictEqual(afterLatePayOrder.paymentReviewRequired, true);
        assert.strictEqual(afterLatePayOrder.paymentReviewStatus, 'pending_review');
        assert.strictEqual(afterLatePayOrder.paymentReviewReason, 'paid_after_declined');
        // Agent access must NOT unlock on paid_after_declined
        assert.strictEqual((await adapter.getDoc('users', 'user-1')).data()!.isAgent, false);

        // Non-admin blocked from resolving review
        const unauthResolve = await httpJson(
            baseUrl,
            'POST',
            `/api/payments/moolre/orders/${declinedOrderId}/resolve-review`,
            { action: 'accept_processing' },
            { Authorization: 'Bearer user-token' }
        );
        assert.strictEqual(unauthResolve.status, 403);

        // Admin resolves via accept_processing
        const adminResolve = await httpJson(
            baseUrl,
            'POST',
            `/api/payments/moolre/orders/${declinedOrderId}/resolve-review`,
            { action: 'accept_processing' },
            { Authorization: 'Bearer admin-token' }
        );
        assert.strictEqual(adminResolve.status, 200);
        assert.strictEqual(adminResolve.json.order.status, 'processing');
        assert.strictEqual(adminResolve.json.order.paymentReviewRequired, false);
        assert.strictEqual(adminResolve.json.order.paymentReviewStatus, 'resolved_accepted');

        // Also test mark_manual_refund on a second declined+paid order
        const declinedRefundId = 'ORD_DECLINED_REFUND_1';
        await adapter.setDoc('orders', declinedRefundId, {
            id: declinedRefundId,
            userId: 'user-1',
            phone: '0247770000',
            amount: 18,
            status: 'declined',
            fulfillmentStatus: 'DECLINED',
            paymentStatus: 'success',
            paidAfterDeclined: true,
            paymentReviewRequired: true,
            paymentReviewStatus: 'pending_review',
            paymentReviewReason: 'paid_after_declined',
        });
        const refundResolve = await httpJson(
            baseUrl,
            'POST',
            `/api/payments/moolre/orders/${declinedRefundId}/resolve-review`,
            { action: 'mark_manual_refund', note: 'Refunded manually to MoMo wallet' },
            { Authorization: 'Bearer admin-token' }
        );
        assert.strictEqual(refundResolve.status, 200);
        assert.strictEqual(refundResolve.json.order.status, 'declined');
        assert.strictEqual(refundResolve.json.order.paymentReviewRequired, false);
        assert.strictEqual(refundResolve.json.order.paymentReviewStatus, 'resolved_manual_refund');

        pass('Paid-after-declined preserves declined status, skips side effects, and supports Admin review resolution (accept_processing & mark_manual_refund)');

        // =========================================================================
        // TEST 8: Paystack Non-Interference Verification
        // =========================================================================
        const paystackLibPath = path.join(process.cwd(), 'src', 'lib', 'paystack.ts');
        const paystackLibSrc = fs.readFileSync(paystackLibPath, 'utf8');
        assert(paystackLibSrc.includes('Paystack'), 'src/lib/paystack.ts must remain intact');

        const checkoutSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'CheckoutForm.tsx'), 'utf8');
        assert(
            checkoutSrc.includes("useState<'paystack' | 'moolre'>('paystack')"),
            'Paystack must remain the default payment provider in CheckoutForm.tsx'
        );

        const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
        assert(!serverSrc.includes('/api/korapay'), 'Korapay routes must never be reintroduced');
        assert(!checkoutSrc.toLowerCase().includes('korapay'), 'Korapay option must not exist in CheckoutForm.tsx');
        assert(serverSrc.includes('/api/paystack-webhook'), 'Paystack webhook route must remain intact');
        assert(serverSrc.includes('/api/paystack-initialize'), 'Paystack initialize route must remain intact');
        assert(serverSrc.includes('/api/paystack/verify'), 'Paystack verify route must remain intact');
        assert(serverSrc.includes("'/api/payments/moolre'"), 'Moolre router must be mounted cleanly');

        pass('Paystack untouched & remains default checkout provider; zero Korapay references');

        // =========================================================================
        // TEST 9: Reverse-Proxy IP Handling (Spoofed Leftmost XFF Rejected, Render Single-Hop Trusted)
        // =========================================================================
        assert.strictEqual(
            getMoolreConfig().enforceCallbackIp,
            false,
            'MOOLRE_ENFORCE_CALLBACK_IP must remain false by default'
        );
        assert.strictEqual(
            normalizeClientIp('174.138.44.22, 198.51.100.77'),
            '',
            'normalizeClientIp must never pick the leftmost IP from a comma-separated header list'
        );

        const ipOrderId = 'ORD_IP_TRUST_1';
        const ipExtRef = 'DGN_MLR_IP_TRUST_1';
        await adapter.setDoc('orders', ipOrderId, {
            id: ipOrderId,
            userId: 'user-1',
            phone: '0245550001',
            amount: 12,
            finalPrice: 12,
            status: 'pending',
            paymentStatus: 'pending',
        });
        await adapter.setDoc('moolre_payment_attempts', ipExtRef, {
            externalref: ipExtRef,
            orderId: ipOrderId,
            expectedAmount: 12,
            currency: 'GHS',
            channel: 'MTN',
            payer: '0245550001',
            status: 'pending',
            environment: 'sandbox',
            otpRequired: false,
            otpVerified: true,
            promptSent: true,
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
        });

        const ipCbRaw = JSON.stringify({
            event_id: 'evt_moolre_ip_001',
            data: {
                externalref: ipExtRef,
                transactionid: 'MLR_TX_IP_1',
                txstatus: 1,
                amount: '12.00',
                currency: 'GHS',
                accountnumber: '107909100001',
                payer: '0245550001',
                payernetwork: 'MTN',
            },
        });
        const ipCbSig = buildMoolreSignatureHeader(ipCbRaw, process.env.MOOLRE_SIGNING_SECRET!);

        const prevEnforceIp = process.env.MOOLRE_ENFORCE_CALLBACK_IP;
        try {
            process.env.MOOLRE_ENFORCE_CALLBACK_IP = 'true';

            // Spoofed leftmost X-Forwarded-For with real attacker IP appended by Render as rightmost -> MUST 403
            const spoofedXffRes = await httpJson(baseUrl, 'POST', '/api/payments/moolre/callback', ipCbRaw, {
                'X-Moolre-Signature': ipCbSig,
                'X-Forwarded-For': '174.138.44.22, 198.51.100.77',
                'X-Real-IP': '174.138.44.22',
                'CF-Connecting-IP': '174.138.44.22',
            });
            assert.strictEqual(spoofedXffRes.status, 403, 'Spoofed leftmost X-Forwarded-For must be blocked with 403');

            // Spoofed X-Real-IP / CF-Connecting-IP alone from non-allowlisted loopback peer -> MUST 403
            const spoofedAltHeaders = await httpJson(baseUrl, 'POST', '/api/payments/moolre/callback', ipCbRaw, {
                'X-Moolre-Signature': ipCbSig,
                'X-Real-IP': '174.138.44.22',
                'CF-Connecting-IP': '174.138.44.22',
            });
            assert.strictEqual(spoofedAltHeaders.status, 403, 'Arbitrary forwarded headers must be ignored and blocked with 403');

            // Allowlisted Render single-hop rightmost IP WITHOUT valid signature -> MUST still 401
            const allowlistedBadSig = await httpJson(baseUrl, 'POST', '/api/payments/moolre/callback', ipCbRaw, {
                'X-Moolre-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'b'.repeat(64)}`,
                'X-Forwarded-For': '198.51.100.1, 174.138.44.22',
            });
            assert.strictEqual(allowlistedBadSig.status, 401, 'Valid callback IP must still fail 401 when HMAC signature is invalid');

            // Legitimate Render single-hop rightmost Moolre IP + valid HMAC signature -> MUST 200
            const validTrustedIpRes = await httpJson(baseUrl, 'POST', '/api/payments/moolre/callback', ipCbRaw, {
                'X-Moolre-Signature': ipCbSig,
                'X-Forwarded-For': '198.51.100.1, 174.138.44.22',
            });
            assert.strictEqual(validTrustedIpRes.status, 200);
            assert.strictEqual(validTrustedIpRes.json.processed, true);
        } finally {
            if (prevEnforceIp === undefined) {
                delete process.env.MOOLRE_ENFORCE_CALLBACK_IP;
            } else {
                process.env.MOOLRE_ENFORCE_CALLBACK_IP = prevEnforceIp;
            }
        }
        pass('Reverse-proxy IP handling blocks spoofed XFF/alt headers, keeps HMAC mandatory, and accepts trusted single-hop IP');

        // =========================================================================
        // TEST 10: Malformed Firebase Admin Credentials Fail Closed (503)
        // =========================================================================
        const origFirebaseSa = process.env.FIREBASE_SERVICE_ACCOUNT;
        const origCredStatus = getFirebaseAdminCredentialsStatus();
        try {
            setMoolreDbAdapterForTests(null);
            process.env.FIREBASE_SERVICE_ACCOUNT = '{malformed-json';
            const badJsonInit = initializeFirebaseAdminFromEnv('gen-lang-client-0995971216', process.env.FIREBASE_SERVICE_ACCOUNT);
            assert.strictEqual(badJsonInit.validCredentials, false);
            assert.strictEqual(isAdminFirestoreConfigured(), false, 'Malformed JSON must mark Admin Firestore unconfigured');
            await assert.rejects(
                () => getMoolreDbAdapter(),
                (err: any) => err?.httpStatus === 503 && String(err?.message || '').includes('invalid JSON')
            );

            // Valid JSON but missing required service account fields -> also fail closed
            process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify({ project_id: 'only-project' });
            const missingFieldsInit = initializeFirebaseAdminFromEnv('gen-lang-client-0995971216', process.env.FIREBASE_SERVICE_ACCOUNT);
            assert.strictEqual(missingFieldsInit.validCredentials, false);
            assert.strictEqual(isAdminFirestoreConfigured(), false);

            recordLocalOrder('ORD_BAD_SA_1', {
                id: 'ORD_BAD_SA_1',
                userId: 'user-1',
                phone: '0241112222',
                amount: 10,
                status: 'pending',
                paymentStatus: 'pending',
                orderAccessToken: 'tok-bad-sa',
            });
            const badSaHttp = await httpJson(baseUrl, 'POST', '/api/payments/moolre/initialize', {
                orderId: 'ORD_BAD_SA_1',
                orderAccessToken: 'tok-bad-sa',
                channel: 'MTN',
                payerPhone: '0241112222',
            });
            assert.strictEqual(badSaHttp.status, 503, `Expected 503 for invalid FIREBASE_SERVICE_ACCOUNT, got ${badSaHttp.status}`);
        } finally {
            if (origFirebaseSa === undefined) {
                delete process.env.FIREBASE_SERVICE_ACCOUNT;
            } else {
                process.env.FIREBASE_SERVICE_ACCOUNT = origFirebaseSa;
            }
            setFirebaseAdminCredentialsStatus(origCredStatus.initializedWithValidCredentials, origCredStatus.errorMessage);
            localOrderLedger.clear();
            setMoolreDbAdapterForTests(adapter);
        }
        pass('Malformed or incomplete FIREBASE_SERVICE_ACCOUNT fails closed (isAdminFirestoreConfigured=false, HTTP 503)');

        // =========================================================================
        // TEST 11: Paid-After-Declined Early OTP Response & CheckoutForm Guard
        // =========================================================================
        const otpDeclinedOrderId = 'ORD_OTP_DECLINED_1';
        const otpDeclinedRef = 'DGN_MLR_OTP_DEC_1';
        await adapter.setDoc('orders', otpDeclinedOrderId, {
            id: otpDeclinedOrderId,
            userId: 'user-1',
            phone: '0248881111',
            amount: 20,
            status: 'declined',
            fulfillmentStatus: 'DECLINED',
            paymentStatus: 'success',
            paidAfterDeclined: true,
            paymentReviewRequired: true,
            paymentReviewStatus: 'pending_review',
            paymentReviewReason: 'paid_after_declined',
            orderAccessToken: 'tok-otp-declined',
        });
        await adapter.setDoc('moolre_transactions', otpDeclinedRef, {
            externalref: otpDeclinedRef,
            orderId: otpDeclinedOrderId,
            confirmationState: 'confirmed',
            paidAfterDeclined: true,
        });
        await adapter.setDoc('moolre_payment_attempts', otpDeclinedRef, {
            externalref: otpDeclinedRef,
            orderId: otpDeclinedOrderId,
            expectedAmount: 20,
            currency: 'GHS',
            channel: 'MTN',
            payer: '0248881111',
            status: 'success',
            environment: 'sandbox',
            otpRequired: true,
            otpVerified: false,
            promptSent: false,
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
        });

        const otpAlreadyDeclinedRes = await httpJson(baseUrl, 'POST', '/api/payments/moolre/verify-otp', {
            orderId: otpDeclinedOrderId,
            orderAccessToken: 'tok-otp-declined',
            externalref: otpDeclinedRef,
            otpcode: '123456',
        });
        assert.strictEqual(otpAlreadyDeclinedRes.status, 200);
        assert.strictEqual(otpAlreadyDeclinedRes.json.verified, true);
        assert.strictEqual(otpAlreadyDeclinedRes.json.alreadyPaid, true);
        assert.strictEqual(otpAlreadyDeclinedRes.json.paidAfterDeclined, true);
        assert.strictEqual(otpAlreadyDeclinedRes.json.paymentReviewRequired, true);
        assert.strictEqual(otpAlreadyDeclinedRes.json.paymentReviewStatus, 'pending_review');
        assert.strictEqual(otpAlreadyDeclinedRes.json.status, 'declined');
        assert(
            String(otpAlreadyDeclinedRes.json.message || '').toLowerCase().includes('declined'),
            'Early alreadyPaid OTP response must carry declined review message'
        );
        assert(
            checkoutSrc.includes('if (otpData.verified)') &&
                checkoutSrc.includes('otpData.paidAfterDeclined || otpData.status === "declined"'),
            'CheckoutForm.tsx verify-otp flow must check paidAfterDeclined/declined before showing ordinary payment success'
        );
        pass('Paid-after-declined early OTP response returns review flags & declined status and CheckoutForm guards UI');

        // =========================================================================
        // TEST 12: Referral & Booking-Code Retry Reliability + Permanent Skips + Callback Recovery
        // =========================================================================
        const retryOrderId = 'ORD_RETRY_REF_BC_1';
        const retryExtRef = 'DGN_MLR_RETRY_REF_BC_1';
        await adapter.setDoc('users', 'REF_OWNER_RETRY', {
            id: 'REF_OWNER_RETRY',
            referralCode: 'FRIEND99',
            referralCount: 0,
        });
        await adapter.setDoc('booking_codes', 'bc_vip_retry', {
            id: 'bc_vip_retry',
            title: 'VIP Weekend Ticket',
            bookmaker: 'SportyBet',
            code: 'ABC123',
            odds: 4.5,
            price: 35,
            totalPurchases: 0,
        });
        await adapter.setDoc('orders', retryOrderId, {
            id: retryOrderId,
            userId: 'buyer_retry_1',
            email: 'buyer_retry@example.com',
            customerName: 'Retry Buyer',
            phone: '0243334444',
            network: 'MTN',
            bundle: 'VIP Weekend Ticket',
            serviceType: 'booking_code',
            bookingCodeId: 'bc_vip_retry',
            referredBy: 'FRIEND99',
            amount: 35,
            finalPrice: 35,
            status: 'pending',
            paymentStatus: 'pending',
        });
        await adapter.setDoc('moolre_payment_attempts', retryExtRef, {
            externalref: retryExtRef,
            orderId: retryOrderId,
            expectedAmount: 35,
            currency: 'GHS',
            channel: 'MTN',
            payer: '0243334444',
            status: 'pending',
            environment: 'sandbox',
            otpRequired: false,
            otpVerified: true,
            promptSent: true,
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
        });

        // Inject 1 transient failure in queryWhereEqual('users', 'referralCode', ...)
        let injectReferralTransientError = true;
        const origQueryWhereEqual = adapter.queryWhereEqual;
        adapter.queryWhereEqual = async (collectionName, field, value, limitCount) => {
            if (injectReferralTransientError && collectionName === 'users' && field === 'referralCode') {
                injectReferralTransientError = false;
                const err: any = new Error('Simulated Firestore DEADLINE_EXCEEDED during referral lookup');
                err.httpStatus = 503;
                throw err;
            }
            return origQueryWhereEqual(collectionName, field, value, limitCount);
        };

        const retryCbBody = JSON.stringify({
            event_id: 'evt_moolre_retry_001',
            data: {
                externalref: retryExtRef,
                transactionid: 'MLR_TX_RETRY_1',
                txstatus: 1,
                amount: '35.00',
                currency: 'GHS',
                accountnumber: '107909100001',
                payer: '0243334444',
                payernetwork: 'MTN',
            },
        });
        const retryCbSig = buildMoolreSignatureHeader(retryCbBody, process.env.MOOLRE_SIGNING_SECRET!);

        try {
            const firstRetryCb = await httpJson(baseUrl, 'POST', '/api/payments/moolre/callback', retryCbBody, {
                'X-Moolre-Signature': retryCbSig,
            });
            assert.strictEqual(firstRetryCb.status, 500, 'Transient referral failure must fail callback with 500 so it stays retryable');
        } finally {
            adapter.queryWhereEqual = origQueryWhereEqual;
        }

        const failedEvtDoc = (await adapter.getDoc('moolre_callback_events', 'evt_moolre_retry_001')).data()!;
        assert.strictEqual(failedEvtDoc.status, 'failed');
        const txAfterRefFail = (await adapter.getDoc('moolre_transactions', retryExtRef)).data()!;
        assert.strictEqual(txAfterRefFail.confirmationState, 'confirmed', 'Order payment confirmation must still be durably committed');
        assert.notStrictEqual(txAfterRefFail.referralHandled, true, 'referralHandled must NOT be true after failed referral');
        assert.strictEqual(txAfterRefFail.referralNeedsRetry, true);
        assert.strictEqual((await adapter.getDoc('users', 'REF_OWNER_RETRY')).data()!.referralCount, 0);

        // Now inject 1 transient failure inside booking-code fulfillment tx too, then succeed on second reconcile
        let injectBcTransientError = true;
        const origRunTransaction = adapter.runTransaction;
        adapter.runTransaction = async <T>(fn: (tx: MoolreDbTransaction) => Promise<T>): Promise<T> => {
            return origRunTransaction(async (tx) => {
                const wrappedTx: MoolreDbTransaction = {
                    get: (ref) => {
                        if (injectBcTransientError && ref.collection === 'booking_codes' && ref.id === 'bc_vip_retry') {
                            injectBcTransientError = false;
                            const err: any = new Error('Simulated transient transaction conflict on booking_codes');
                            err.httpStatus = 503;
                            throw err;
                        }
                        return tx.get(ref);
                    },
                    set: (ref, data, options) => tx.set(ref, data, options),
                    update: (ref, data) => tx.update(ref, data),
                };
                return fn(wrappedTx);
            });
        };

        try {
            const midReconcile = await moolrePaymentService.reconcilePendingEvents();
            assert.strictEqual(midReconcile.failed, 1);
            // Referral succeeded on this pass and stays handled; booking code failed and remains retryable!
            assert.strictEqual((await adapter.getDoc('users', 'REF_OWNER_RETRY')).data()!.referralCount, 1);
            const txMid = (await adapter.getDoc('moolre_transactions', retryExtRef)).data()!;
            assert.strictEqual(txMid.referralHandled, true);
            assert.notStrictEqual(txMid.bookingCodeHandled, true);
            assert.strictEqual(txMid.bookingCodeNeedsRetry, true);
        } finally {
            adapter.runTransaction = origRunTransaction;
        }

        // Second reconciliation pass completes booking code WITHOUT re-crediting referral!
        const finalReconcile = await moolrePaymentService.reconcilePendingEvents();
        assert.strictEqual(finalReconcile.failed, 0);
        assert.strictEqual((await adapter.getDoc('moolre_callback_events', 'evt_moolre_retry_001')).data()!.status, 'processed');
        assert.strictEqual((await adapter.getDoc('users', 'REF_OWNER_RETRY')).data()!.referralCount, 1, 'Referral count must remain 1 (no duplicate)');
        assert.strictEqual((await adapter.getDoc('booking_codes', 'bc_vip_retry')).data()!.totalPurchases, 1, 'Booking code purchase count must remain 1');
        assert.strictEqual((await adapter.getDoc('booking_code_purchases', retryOrderId)).exists, true);
        assert.strictEqual((await adapter.getDoc('orders', retryOrderId)).data()!.bookingCodeRevealed, true);

        const txDone = (await adapter.getDoc('moolre_transactions', retryExtRef)).data()!;
        assert.strictEqual(txDone.referralHandled, true);
        assert.strictEqual(txDone.referralNeedsRetry, false);
        assert.strictEqual(txDone.bookingCodeHandled, true);
        assert.strictEqual(txDone.bookingCodeNeedsRetry, false);

        // Duplicate callback replay after recovery -> 200 { duplicate: true } and zero double increment
        const dupAfterRecover = await httpJson(baseUrl, 'POST', '/api/payments/moolre/callback', retryCbBody, {
            'X-Moolre-Signature': buildMoolreSignatureHeader(retryCbBody, process.env.MOOLRE_SIGNING_SECRET!),
        });
        assert.strictEqual(dupAfterRecover.status, 200);
        assert.strictEqual(dupAfterRecover.json.duplicate, true);
        assert.strictEqual((await adapter.getDoc('users', 'REF_OWNER_RETRY')).data()!.referralCount, 1);
        assert.strictEqual((await adapter.getDoc('booking_codes', 'bc_vip_retry')).data()!.totalPurchases, 1);

        // Permanent business-rule skip (non-existent referralCode + missing booking_codes doc) marks handled cleanly on first pass
        const permOrderId = 'ORD_PERM_SKIP_1';
        const permExtRef = 'DGN_MLR_PERM_SKIP_1';
        await adapter.setDoc('orders', permOrderId, {
            id: permOrderId,
            userId: 'buyer_perm_1',
            phone: '0249990001',
            network: 'MTN',
            bundle: 'Missing Code Bundle',
            serviceType: 'booking_code',
            bookingCodeId: 'bc_does_not_exist',
            referredBy: 'NO_SUCH_CODE',
            amount: 10,
            finalPrice: 10,
            status: 'pending',
            paymentStatus: 'pending',
        });
        await adapter.setDoc('moolre_payment_attempts', permExtRef, {
            externalref: permExtRef,
            orderId: permOrderId,
            expectedAmount: 10,
            currency: 'GHS',
            channel: 'MTN',
            payer: '0249990001',
            status: 'pending',
            environment: 'sandbox',
            otpRequired: false,
            otpVerified: true,
            promptSent: true,
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
        });
        const permConfirm = await moolrePaymentService.confirmFromGatewayData({
            orderId: permOrderId,
            externalref: permExtRef,
            amountPaid: 10,
            currency: 'GHS',
            accountNumber: '107909100001',
            source: 'callback',
        });
        assert.strictEqual(permConfirm.ok, true);
        const permTx = (await adapter.getDoc('moolre_transactions', permExtRef)).data()!;
        assert.strictEqual(permTx.referralHandled, true, 'Permanent referral business-rule skip must complete without retry');
        assert.strictEqual(permTx.bookingCodeHandled, true, 'Permanent booking-code business-rule skip must complete without retry');

        // Unprocessed 'received' callback event (e.g. interrupted before 200) remains discoverable & recovers cleanly
        const stuckOrderId = 'ORD_STUCK_RECEIVED_1';
        const stuckExtRef = 'DGN_MLR_STUCK_RECEIVED_1';
        await adapter.setDoc('orders', stuckOrderId, {
            id: stuckOrderId,
            userId: 'user-1',
            phone: '0242223334',
            amount: 15,
            status: 'pending',
            paymentStatus: 'pending',
        });
        await adapter.setDoc('moolre_payment_attempts', stuckExtRef, {
            externalref: stuckExtRef,
            orderId: stuckOrderId,
            expectedAmount: 15,
            currency: 'GHS',
            channel: 'MTN',
            payer: '0242223334',
            status: 'pending',
            environment: 'sandbox',
            otpRequired: false,
            otpVerified: true,
            promptSent: true,
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
        });
        await adapter.setDoc('moolre_callback_events', 'evt_stuck_received_001', {
            eventId: 'evt_stuck_received_001',
            externalref: stuckExtRef,
            transactionId: 'MLR_TX_STUCK_1',
            txstatus: 1,
            amount: 15,
            currency: 'GHS',
            channel: 'MTN',
            payer: '0242223334',
            accountNumber: '107909100001',
            status: 'received',
            attempts: 1,
            receivedAtMs: Date.now(),
            updatedAtMs: Date.now(),
        });
        const discovered = await listRetryableMoolreCallbackEvents(25);
        assert(discovered.some((e) => e.eventId === 'evt_stuck_received_001'), 'Interrupted received event must be discoverable');
        const stuckReconcile = await moolrePaymentService.reconcilePendingEvents();
        assert(stuckReconcile.processed >= 1);
        assert.strictEqual((await adapter.getDoc('orders', stuckOrderId)).data()!.status, 'paid');
        assert.strictEqual((await adapter.getDoc('moolre_callback_events', 'evt_stuck_received_001')).data()!.status, 'processed');

        pass('Referral & booking-code retries recover cleanly, distinguish permanent skips, and recover interrupted callback events without duplicates');

        // =========================================================================
        // TEST 13: Strict Moolre Staging Firebase Isolation (Named App, Separate DB ID, Zero Production Fallback)
        // =========================================================================
        const origSaEnv = process.env.FIREBASE_SERVICE_ACCOUNT;
        const origMoolreDbEnv = process.env.MOOLRE_FIREBASE_DATABASE_ID;
        const origFbDbEnv = process.env.FIREBASE_DATABASE_ID;
        const origViteFbDbEnv = process.env.VITE_FIREBASE_DATABASE_ID;
        const prodProjectId = 'gen-lang-client-0995971216';
        const stagingProjectId = 'dgn-moolre-staging-isolated-test';
        const prodDbId = 'ai-studio-a987bde9-8b24-4701-9f29-ec4c734ab001';
        const { privateKey: ephemeralTestPrivateKey } = crypto.generateKeyPairSync('rsa', {
            modulusLength: 2048,
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
            publicKeyEncoding: { type: 'spki', format: 'pem' },
        });
        const makeSyntheticServiceAccount = (projectId: string) =>
            JSON.stringify({
                type: 'service_account',
                project_id: projectId,
                private_key_id: 'test-key-id-only',
                private_key: ephemeralTestPrivateKey,
                client_email: `test@${projectId}.iam.gserviceaccount.com`,
                token_uri: 'https://oauth2.googleapis.com/token',
            });

        let createdStagingApp: admin.app.App | null = null;
        try {
            setMoolreDbAdapterForTests(null);
            resetMoolreAdminAppForTests();

            // 13a. Dedicated database ID defaults to '(default)' and NEVER falls back to production env vars or config file
            delete process.env.MOOLRE_FIREBASE_DATABASE_ID;
            process.env.FIREBASE_DATABASE_ID = prodDbId;
            process.env.VITE_FIREBASE_DATABASE_ID = prodDbId;
            assert.strictEqual(
                getMoolreFirestoreDatabaseId(process.env),
                '(default)',
                'Unset MOOLRE_FIREBASE_DATABASE_ID must default to (default), never FIREBASE_DATABASE_ID / VITE_FIREBASE_DATABASE_ID / live DB ID'
            );

            // 13b. Setting MOOLRE_FIREBASE_DATABASE_ID selects it exclusively
            process.env.MOOLRE_FIREBASE_DATABASE_ID = 'moolre-staging-db';
            assert.strictEqual(getMoolreFirestoreDatabaseId(process.env), 'moolre-staging-db');

            // 13c. Missing credentials fail closed with HTTP 503
            delete process.env.FIREBASE_SERVICE_ACCOUNT;
            const missingInit = initializeMoolreStagingAdminFromEnv({
                rawServiceAccount: '',
                productionProjectId: prodProjectId,
            });
            assert.strictEqual(missingInit.validCredentials, false);
            assert.strictEqual(isAdminFirestoreConfigured(), false);
            await assert.rejects(
                () => getMoolreDbAdapter(),
                (err: any) => err?.httpStatus === 503
            );

            // 13d. Refuses initialization when staging project_id equals production project_id
            const prodCollisionSa = makeSyntheticServiceAccount(prodProjectId);
            process.env.FIREBASE_SERVICE_ACCOUNT = prodCollisionSa;
            const collisionInit = initializeMoolreStagingAdminFromEnv({
                rawServiceAccount: prodCollisionSa,
                productionProjectId: prodProjectId,
            });
            assert.strictEqual(collisionInit.validCredentials, false, 'Must refuse Moolre init when project_id matches production');
            assert.strictEqual(isAdminFirestoreConfigured(), false);
            assert.strictEqual(getMoolreAdminApp(), null);
            await assert.rejects(
                () => getMoolreDbAdapter(),
                (err: any) => err?.httpStatus === 503 && String(err?.message || '').toLowerCase().includes('production')
            );

            // 13e. Refuses attempting to name Moolre's app '[DEFAULT]'
            const defaultNameRefusal = initializeMoolreStagingAdminFromEnv({
                rawServiceAccount: makeSyntheticServiceAccount(stagingProjectId),
                productionProjectId: prodProjectId,
                appName: '[DEFAULT]',
            });
            assert.strictEqual(defaultNameRefusal.validCredentials, false);

            // 13f. Initializes dedicated named app 'moolre-staging' strictly from service account project_id
            // while keeping default production Admin app completely isolated on prodProjectId
            const stagingSa = makeSyntheticServiceAccount(stagingProjectId);
            process.env.FIREBASE_SERVICE_ACCOUNT = stagingSa;
            const defaultInit = initializeDefaultFirebaseAdmin(prodProjectId, stagingSa);
            assert.strictEqual(
                defaultInit.validProductionCredentials,
                false,
                'Default production Admin app must NOT attach staging service account credentials'
            );
            assert.strictEqual(isDefaultAdminFirestoreConfigured(), false);

            const stagingInit = initializeMoolreStagingAdminFromEnv({
                rawServiceAccount: stagingSa,
                productionProjectId: prodProjectId,
                env: process.env,
            });
            assert.strictEqual(stagingInit.validCredentials, true);
            assert.strictEqual(stagingInit.appName, MOOLRE_ADMIN_APP_NAME);
            assert.strictEqual(stagingInit.projectId, stagingProjectId);
            assert.strictEqual(stagingInit.databaseId, 'moolre-staging-db');

            createdStagingApp = getMoolreAdminApp();
            assert(createdStagingApp !== null, 'Dedicated Moolre Admin app must be initialized');
            assert.strictEqual(createdStagingApp!.name, 'moolre-staging');
            assert.notStrictEqual(createdStagingApp!.name, '[DEFAULT]');
            assert.strictEqual(createdStagingApp!.options.projectId, stagingProjectId);
            assert.strictEqual(admin.app().options.projectId, prodProjectId, 'Default Admin app must stay on production projectId');
            assert.notStrictEqual(createdStagingApp, admin.app(), 'Moolre and default Admin apps must be distinct instances');

            const readiness = getMoolreFirebaseReadiness();
            assert.strictEqual(readiness.configured, true);
            assert.strictEqual(readiness.appName, 'moolre-staging');
            assert.strictEqual(readiness.projectId, stagingProjectId);
            assert.strictEqual(readiness.databaseId, 'moolre-staging-db');

            // 13g. Swapping env service account to another project fails closed against substitution
            process.env.FIREBASE_SERVICE_ACCOUNT = makeSyntheticServiceAccount('different-rogue-project');
            assert.strictEqual(isAdminFirestoreConfigured(), false, 'Mismatched env project_id must fail closed');
            await assert.rejects(
                () => getMoolreDbAdapter(),
                (err: any) => err?.httpStatus === 503
            );

            // 13h. Verify firebase-applet-config.json and src/lib/firebase.ts remain untouched on production config
            const fbJson = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'firebase-applet-config.json'), 'utf8'));
            assert.strictEqual(fbJson.projectId, prodProjectId);
            assert.strictEqual(fbJson.firestoreDatabaseId, prodDbId);
            const moolreFirestoreSrc = fs.readFileSync(
                path.join(process.cwd(), 'server', 'payments', 'moolre', 'moolreFirestore.ts'),
                'utf8'
            );
            const moolreFirestoreCode = moolreFirestoreSrc
                .replace(/\/\*[\s\S]*?\*\//g, '')
                .replace(/^\s*\/\/.*$/gm, '');
            assert(!moolreFirestoreCode.includes('firebase-applet-config.json'), 'moolreFirestore.ts must never read firebase-applet-config.json');
            assert(!moolreFirestoreCode.includes(prodDbId), 'moolreFirestore.ts must never hardcode production database ID');
        } finally {
            if (createdStagingApp) {
                await createdStagingApp.delete().catch(() => {});
            } else {
                const leftover = admin.apps.find((a) => a?.name === MOOLRE_ADMIN_APP_NAME);
                if (leftover) await leftover.delete().catch(() => {});
            }
            resetMoolreAdminAppForTests();
            if (origSaEnv === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT;
            else process.env.FIREBASE_SERVICE_ACCOUNT = origSaEnv;
            if (origMoolreDbEnv === undefined) delete process.env.MOOLRE_FIREBASE_DATABASE_ID;
            else process.env.MOOLRE_FIREBASE_DATABASE_ID = origMoolreDbEnv;
            if (origFbDbEnv === undefined) delete process.env.FIREBASE_DATABASE_ID;
            else process.env.FIREBASE_DATABASE_ID = origFbDbEnv;
            if (origViteFbDbEnv === undefined) delete process.env.VITE_FIREBASE_DATABASE_ID;
            else process.env.VITE_FIREBASE_DATABASE_ID = origViteFbDbEnv;
            setMoolreDbAdapterForTests(adapter);
        }

        pass('Strict Moolre staging Firebase isolation verified (dedicated moolre-staging app, MOOLRE_FIREBASE_DATABASE_ID default (default), zero production fallback, collision refusal)');

        // ============================================================
        // TEST 14: Phase 4G Strict MOOLRE_STAGING_MODE Isolation
        // ============================================================
        const origStagingMode = process.env.MOOLRE_STAGING_MODE;
        const origStagingAdmins = process.env.MOOLRE_STAGING_ADMIN_EMAILS;
        const origVerifyFn = serverAuthOps.verifyIdToken;
        const hadStagingLedgerFile = fs.existsSync(STAGING_ORDER_LEDGER_FILE);
        const origStagingLedgerBackup = hadStagingLedgerFile ? fs.readFileSync(STAGING_ORDER_LEDGER_FILE, 'utf8') : null;
        const prodLedgerSnapshotCount = localOrderLedger.size;

        try {
            // 14a. Production mode baseline check (MOOLRE_STAGING_MODE unset)
            delete process.env.MOOLRE_STAGING_MODE;
            assert.strictEqual(isMoolreStagingMode(), false);
            assert(getEffectiveAdminEmails().includes('jeffreybonneya@gmail.com'), 'Production mode must keep existing admin allowlist');

            // 14b. Enable strict staging mode with staging-only admin allowlist
            process.env.MOOLRE_STAGING_MODE = 'true';
            process.env.MOOLRE_STAGING_ADMIN_EMAILS = 'staging-admin@example.test';
            assert.strictEqual(isMoolreStagingMode(), true);
            assert.deepStrictEqual(getMoolreStagingAdminEmails(), ['staging-admin@example.test']);
            assert.deepStrictEqual(getEffectiveAdminEmails(), ['staging-admin@example.test'], 'Staging mode must NOT inherit production admin emails');
            assert(!getEffectiveAdminEmails().includes('jeffreybonneya@gmail.com'));

            // Verify /api/health reports staging flags accurately
            const healthStg = await httpJson(baseUrl, 'GET', '/api/health');
            assert.strictEqual(healthStg.status, 200);
            assert.strictEqual(healthStg.json?.MOOLRE_STAGING_MODE, 'YES');
            assert.strictEqual(healthStg.json?.MOOLRE_STAGING_ADMIN_ALLOWLIST_CONFIGURED, 'YES');

            // 14c. Paystack endpoints blocked in staging mode
            for (const blockedPath of ['/api/paystack-public-key', '/api/paystack-initialize', '/api/paystack-webhook', '/api/verify-payment']) {
                const isGet = blockedPath.includes('public-key');
                const blockedRes = await httpJson(baseUrl, isGet ? 'GET' : 'POST', blockedPath, isGet ? undefined : {});
                assert.strictEqual(blockedRes.status, 403, `${blockedPath} must return 403 in MOOLRE_STAGING_MODE`);
                assert.strictEqual(blockedRes.json?.stagingMode, true);
            }

            // 14d. Seed staging-only catalog, stock, pricing, and agent data into mock staging adapter
            getCol('service_status').set('mtn', { status: 'in_stock' });
            getCol('service_status').set('telecel', { status: 'out_of_stock' });
            getCol('bundles').set('mtn_5gb_stg', {
                network: 'MTN',
                name: '5GB Staging',
                dataAmount: '5GB',
                price: 25,
                wholesalePrice: 20,
            });
            getCol('settings').set('hidden_charges', {
                retailMTNCharge: 1.5,
                wholesaleMTNCharge: 0.5,
            });
            getCol('settings').set('fast_delivery', {
                customerEnabled: true,
                customerFee: 2.0,
                agentEnabled: true,
                agentFee: 1.0,
            });
            getCol('agents').set('stg_agent_1', {
                id: 'stg_agent_1',
                agent_name: 'Staging Agent',
                profit_balance: 0,
                prices: { mtn_5gb_stg: 28 },
            });

            // Stock check uses staging DB strictly
            assert.strictEqual(await isServiceStocked('mtn'), true);
            assert.strictEqual(await isServiceStocked('telecel'), false);

            // Pricing reads staging DB strictly (retail + fast delivery + hidden charge)
            const retailPrice = await calculateAuthoritativePrice({
                bundleId: 'mtn_5gb_stg',
                recipientNetwork: 'MTN',
                isFastDelivery: true,
            });
            assert.strictEqual(retailPrice.basePrice, 25);
            assert.strictEqual(retailPrice.fastDeliveryFee, 2.0);
            assert.strictEqual(retailPrice.hiddenFee, 1.5);
            assert.strictEqual(retailPrice.finalAmount, 28.5);

            // 14e. /api/orders/create writes exclusively to staging DB & stagingOrderLedger (agent order)
            const createRes = await httpJson(baseUrl, 'POST', '/api/orders/create', {
                bundleId: 'mtn_5gb_stg',
                recipientPhone: '0241234567',
                recipientNetwork: 'MTN',
                paymentMethod: 'moolre',
                fastDelivery: false,
                agentId: 'stg_agent_1',
                customerEmail: 'stg-buyer@example.test',
                customerName: 'Staging Buyer',
            });
            assert.strictEqual(createRes.status, 200, `Expected 200 creating staging order, got ${createRes.status}: ${createRes.raw}`);
            assert.strictEqual(createRes.json?.success, true);
            assert.strictEqual(createRes.json?.persistedToFirestore, true);
            const stgOrderId = createRes.json.orderId;
            assert(String(stgOrderId).startsWith('ord_stg_'), `Staging order ID must use ord_stg_ prefix, got ${stgOrderId}`);
            assert(getCol('orders').has(stgOrderId), 'Order must exist in staging orders collection');
            assert(getCol('agent_orders').has(stgOrderId), 'Agent order must exist in staging agent_orders collection');
            assert.strictEqual(getCol('orders').get(stgOrderId)!.finalPrice, 28.5); // 28 custom + 0.5 wholesale hidden
            assert.strictEqual(getCol('orders').get(stgOrderId)!.profit, 8); // 28 - 20
            assert(stagingOrderLedger.has(stgOrderId), 'Staging order must be tracked in stagingOrderLedger');
            assert(!localOrderLedger.has(stgOrderId), 'Staging order must NEVER enter production localOrderLedger');
            assert.strictEqual(localOrderLedger.size, prodLedgerSnapshotCount, 'Production localOrderLedger size must stay unchanged');

            // 14f. Missing staging order NEVER falls back to production localOrderLedger
            localOrderLedger.set('ONLY_IN_PROD_LEDGER_1', {
                id: 'ONLY_IN_PROD_LEDGER_1',
                orderData: { id: 'ONLY_IN_PROD_LEDGER_1', status: 'pending', paymentReference: 'PROD_REF_1' },
                savedAtMs: Date.now(),
            });
            const missInStaging = await resolveOrderDocByReference('ONLY_IN_PROD_LEDGER_1');
            assert.strictEqual(missInStaging.data, null, 'Staging resolveOrderDocByReference must NEVER fall back to production localOrderLedger');
            localOrderLedger.delete('ONLY_IN_PROD_LEDGER_1');

            // 14g. Staging auth uses staging Admin app and rejects production admin email
            serverAuthOps.verifyIdToken = async (tok: string) => {
                if (tok === 'stg-admin-tok') return { uid: 'stg-admin-1', email: 'staging-admin@example.test', phone_number: '' };
                if (tok === 'prod-admin-tok') return { uid: 'prod-admin-1', email: 'jeffreybonneya@gmail.com', phone_number: '' };
                throw new Error('Invalid token');
            };
            const prodAdminOnStg = await httpJson(
                baseUrl,
                'POST',
                `/api/admin/orders/${stgOrderId}/status`,
                { status: 'processing' },
                { Authorization: 'Bearer prod-admin-tok' }
            );
            assert.strictEqual(prodAdminOnStg.status, 403, 'Production admin email must be rejected when not in MOOLRE_STAGING_ADMIN_EMAILS');

            // verifyMoolreStagingIdToken fails closed with 503 when staging app is uninitialized
            await assert.rejects(
                () => verifyMoolreStagingIdToken('any-token'),
                (err: any) => err?.httpStatus === 503
            );

            // 14h. Admin manual delivery updates staging DB only & credits agent profit ONCE (fenced + idempotent)
            const acceptRes = await httpJson(
                baseUrl,
                'POST',
                `/api/admin/orders/${stgOrderId}/status`,
                { status: 'processing' },
                { Authorization: 'Bearer stg-admin-tok' }
            );
            assert.strictEqual(acceptRes.status, 200);
            assert.strictEqual(getCol('orders').get(stgOrderId)!.status, 'processing');
            assert.strictEqual(getCol('agents').get('stg_agent_1')!.profit_balance, 0, 'Profit must NOT be credited on processing');

            const deliverRes1 = await httpJson(
                baseUrl,
                'POST',
                `/api/admin/orders/${stgOrderId}/status`,
                { status: 'delivered' },
                { Authorization: 'Bearer stg-admin-tok' }
            );
            assert.strictEqual(deliverRes1.status, 200);
            assert.strictEqual(deliverRes1.json?.profitCredited, 8);
            assert.strictEqual(getCol('orders').get(stgOrderId)!.status, 'delivered');
            assert.strictEqual(getCol('orders').get(stgOrderId)!.profit_credited, true);
            assert.strictEqual(getCol('agents').get('stg_agent_1')!.profit_balance, 8);

            // Repeat delivery is idempotent — never double-credits agent profit
            const deliverRes2 = await httpJson(
                baseUrl,
                'POST',
                `/api/admin/orders/${stgOrderId}/status`,
                { status: 'delivered' },
                { Authorization: 'Bearer stg-admin-tok' }
            );
            assert.strictEqual(deliverRes2.status, 200);
            assert.strictEqual(deliverRes2.json?.profitCredited, 0);
            assert.strictEqual(getCol('agents').get('stg_agent_1')!.profit_balance, 8, 'Agent profit must NEVER double-credit');

            // 14i. Fail closed (503) when staging DB unavailable during order creation / stock / lookup / admin delivery
            setMoolreDbAdapterForTests(null);
            const createFailClosed = await httpJson(baseUrl, 'POST', '/api/orders/create', {
                bundleId: 'mtn_5gb_stg',
                recipientPhone: '0241234567',
                recipientNetwork: 'MTN',
                paymentMethod: 'moolre',
            });
            assert.strictEqual(createFailClosed.status, 503, 'Staging /api/orders/create must fail closed with 503 when staging DB unavailable');
            await assert.rejects(
                () => resolveOrderDocByReference(stgOrderId),
                (err: any) => err?.httpStatus === 503
            );
            const adminFailClosed = await httpJson(
                baseUrl,
                'POST',
                `/api/admin/orders/${stgOrderId}/status`,
                { status: 'delivered' },
                { Authorization: 'Bearer stg-admin-tok' }
            );
            assert.strictEqual(adminFailClosed.status, 503, 'Staging admin status update must fail closed with 503 when staging DB unavailable');
            setMoolreDbAdapterForTests(adapter);

            // 14j. Production Firebase project collision refusal
            const prodCollisionKeyPair = crypto.generateKeyPairSync('rsa', {
                modulusLength: 2048,
                publicKeyEncoding: { type: 'spki', format: 'pem' },
                privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
            });
            const collisionSa = JSON.stringify({
                type: 'service_account',
                project_id: 'gen-lang-client-0995971216',
                private_key_id: 'collision-test',
                private_key: prodCollisionKeyPair.privateKey,
                client_email: 'collision@gen-lang-client-0995971216.iam.gserviceaccount.com',
                token_uri: 'https://oauth2.googleapis.com/token',
            });
            const collisionInit = initializeFirebaseAdminFromEnv('gen-lang-client-0995971216', collisionSa);
            assert.strictEqual(collisionInit.validCredentials, false, 'Production project_id collision must be refused');
        } finally {
            setMoolreDbAdapterForTests(adapter);
            serverAuthOps.verifyIdToken = origVerifyFn;
            stagingOrderLedger.clear();
            stagingVerifiedPayments.clear();
            if (origStagingMode === undefined) delete process.env.MOOLRE_STAGING_MODE;
            else process.env.MOOLRE_STAGING_MODE = origStagingMode;
            if (origStagingAdmins === undefined) delete process.env.MOOLRE_STAGING_ADMIN_EMAILS;
            else process.env.MOOLRE_STAGING_ADMIN_EMAILS = origStagingAdmins;
            if (hadStagingLedgerFile && origStagingLedgerBackup !== null) {
                fs.writeFileSync(STAGING_ORDER_LEDGER_FILE, origStagingLedgerBackup, 'utf8');
            } else if (fs.existsSync(STAGING_ORDER_LEDGER_FILE)) {
                fs.unlinkSync(STAGING_ORDER_LEDGER_FILE);
            }
        }

        pass('Phase 4G strict MOOLRE_STAGING_MODE isolation verified (staging-only order creation, pricing/stock, no fallbacks, staging auth/allowlist, idempotent agent profit, ledger isolation, Paystack blocked, 503 fail-closed)');

        // ============================================================
        // TEST 15: Phase 4G-C Cross-Environment Separation, Route Blocks,
        //          Sync-Payments Paystack Suppression & Secondary Route 503s
        // ============================================================
        const origGatewayGet = gatewayHttpClient.get;
        const origGatewayPost = gatewayHttpClient.post;
        const origVerifyFn15 = serverAuthOps.verifyIdToken;
        try {
            // 15a. Production mode (absent & false): moolre-staging must NEVER be used for locks/updates
            //      even when isAdminFirestoreConfigured() is true (staging SA present / mock adapter attached).
            setMoolreDbAdapterForTests(adapter);
            assert.strictEqual(isAdminFirestoreConfigured(), true, 'Mock staging adapter active');

            for (const modeVal of [undefined, 'false'] as const) {
                if (modeVal === undefined) delete process.env.MOOLRE_STAGING_MODE;
                else process.env.MOOLRE_STAGING_MODE = modeVal;
                delete process.env.MOOLRE_STAGING_ADMIN_EMAILS;

                assert.strictEqual(isMoolreStagingMode(), false);
                assert.strictEqual(isMoolreStagingAdminFirestoreReady(), false, `isMoolreStagingAdminFirestoreReady must be false when MOOLRE_STAGING_MODE=${String(modeVal)}`);
                assert(getEffectiveAdminEmails().includes('jeffreybonneya@gmail.com'), 'Production admin allowlist must remain intact');

                // Seed an order ONLY in staging adapter — production resolveOrderDocByReference & withOrderUpdateLock must NOT touch it
                const stagingOnlyId = `STG_ONLY_CHECK_${modeVal || 'unset'}`;
                getCol('orders').set(stagingOnlyId, {
                    id: stagingOnlyId,
                    status: 'pending',
                    paymentStatus: 'pending',
                    amount: 10,
                });
                const resolvedProd = await resolveOrderDocByReference(stagingOnlyId);
                assert.strictEqual(resolvedProd.data, null, 'Non-staging resolveOrderDocByReference must NOT read moolre-staging');

                // withOrderUpdateLock in production mode must use local lease (distributed=false) and NOT write order_locks in moolre-staging
                let leaseSeen: any = null;
                await withOrderUpdateLock(stagingOnlyId, async (lease) => {
                    leaseSeen = lease;
                }, { operation: 'admin_order_status_update' });
                assert.strictEqual(leaseSeen?.distributed, false, 'Production mode lock must NOT use moolre-staging distributed lock');
                assert.strictEqual(getCol('order_locks').has(stagingOnlyId), false, 'moolre-staging order_locks must remain untouched in production mode');

                // Paystack public-key route remains accessible in production mode (not blocked by staging guard)
                const psKeyProd = await httpJson(baseUrl, 'GET', '/api/paystack-public-key');
                assert.strictEqual(psKeyProd.status, 200, 'Paystack public key route must remain accessible in production mode');
                assert(Boolean(psKeyProd.json?.publicKey), 'Production Paystack public key must be returned');
            }

            // 15b. Strict staging mode: verify ALL identified production-facing routes return 403 staging JSON before executing handlers
            process.env.MOOLRE_STAGING_MODE = 'true';
            process.env.MOOLRE_STAGING_ADMIN_EMAILS = 'staging-admin@example.test';
            serverAuthOps.verifyIdToken = async (tok: string) => {
                if (tok === 'stg-admin-tok') return { uid: 'stg-admin-1', email: 'staging-admin@example.test', phone_number: '' };
                if (tok === 'stg-user-tok') return { uid: 'stg-user-1', email: 'stg-user@example.test', phone_number: '' };
                throw new Error('Invalid token');
            };

            const blockedMatrix: Array<{ method: 'GET' | 'POST' | 'PATCH'; path: string; body?: any }> = [
                { method: 'GET', path: '/api/paystack-public-key' },
                { method: 'POST', path: '/api/paystack-initialize', body: {} },
                { method: 'POST', path: '/api/paystack/initialize', body: {} },
                { method: 'POST', path: '/api/paystack-verify', body: {} },
                { method: 'POST', path: '/api/paystack/verify', body: {} },
                { method: 'POST', path: '/api/paystack-webhook', body: {} },
                { method: 'POST', path: '/api/verify-payment', body: {} },
                { method: 'POST', path: '/verify-payment', body: {} },
                { method: 'POST', path: '/api/booking-codes/initialize', body: {} },
                { method: 'POST', path: '/api/booking-codes/verify', body: {} },
                { method: 'POST', path: '/api/booking-codes/reveal', body: {} },
                { method: 'GET', path: '/api/agent-store/test-shop' },
                { method: 'GET', path: '/api/settings/christmas' },
                { method: 'POST', path: '/api/admin/settings/christmas', body: { christmasEnabled: true } },
                { method: 'PATCH', path: '/api/admin/settings/christmas', body: { christmasEnabled: false } },
                { method: 'GET', path: '/downloads/DATAGHANAnow.apk' },
                { method: 'GET', path: '/downloads/King-J-Deals.apk' },
                { method: 'GET', path: '/download/DATAGHANAnow.apk' },
                { method: 'GET', path: '/download/King-J-Deals.apk' },
                { method: 'GET', path: '/api/apk-status' },
                { method: 'GET', path: '/api/stream/player/ord_1' },
                { method: 'GET', path: '/api/seed-fc' },
                { method: 'GET', path: '/sw.js' },
                { method: 'GET', path: '/ads.txt' },
                { method: 'GET', path: '/robots.txt' },
                { method: 'GET', path: '/sitemap' },
                { method: 'GET', path: '/sitemap.xml' },
                { method: 'GET', path: '/api/ussd' },
                { method: 'POST', path: '/api/ussd', body: {} },
                { method: 'POST', path: '/api/airtime/orders', body: {} },
                { method: 'POST', path: '/api/free-data/claim', body: {} },
            ];

            for (const entry of blockedMatrix) {
                const blockedRes = await httpJson(
                    baseUrl,
                    entry.method,
                    entry.path,
                    entry.body,
                    { Authorization: 'Bearer stg-admin-tok' }
                );
                assert.strictEqual(
                    blockedRes.status,
                    403,
                    `Expected 403 for ${entry.method} ${entry.path} in MOOLRE_STAGING_MODE, got ${blockedRes.status}`
                );
                assert.strictEqual(blockedRes.json?.success, false);
                assert.strictEqual(blockedRes.json?.stagingMode, true);
                assert(!String(blockedRes.raw || '').includes('gen-lang-client-0995971216'), 'Blocked response must not leak production project ID');
            }

            // 15c. POST /api/admin/sync-payments must NEVER call Paystack verification in staging mode
            let paystackGatewayCalls = 0;
            gatewayHttpClient.get = async (..._args: any[]) => {
                paystackGatewayCalls++;
                throw new Error('Paystack GET must NEVER be called in MOOLRE_STAGING_MODE');
            };
            gatewayHttpClient.post = async (..._args: any[]) => {
                paystackGatewayCalls++;
                throw new Error('Paystack POST must NEVER be called in MOOLRE_STAGING_MODE');
            };

            const syncRes = await httpJson(
                baseUrl,
                'POST',
                '/api/admin/sync-payments',
                {
                    pendingOrders: [
                        {
                            id: 'ORD_PS_BLOCKED_1',
                            paymentReference: 'PS_REF_BLOCKED_1',
                            paymentMethod: 'Paystack',
                            payment_provider: 'paystack',
                            amount: 15,
                            createdAtMs: Date.now(),
                        },
                    ],
                },
                { Authorization: 'Bearer stg-admin-tok' }
            );
            assert.strictEqual(syncRes.status, 200, `Expected 200 from staging sync-payments, got ${syncRes.status}: ${syncRes.raw}`);
            assert.strictEqual(paystackGatewayCalls, 0, 'verifyPaystackReference MUST NOT be called in MOOLRE_STAGING_MODE');
            assert.deepStrictEqual(syncRes.json?.verifiedUpdates, []);

            // 15d. Required Moolre routes remain unblocked by staging guard
            const healthCheck15 = await httpJson(baseUrl, 'GET', '/api/health');
            assert.strictEqual(healthCheck15.status, 200);
            const moolreStatusRoute = await httpJson(baseUrl, 'POST', '/api/payments/moolre/status', {});
            assert.notStrictEqual(moolreStatusRoute.json?.stagingMode, true, 'Moolre status route must NOT be blocked by staging guard');
            const moolreCbRoute = await httpJson(baseUrl, 'POST', '/api/payments/moolre/callback', '{}');
            assert.notStrictEqual(moolreCbRoute.json?.stagingMode, true, 'Moolre callback route must NOT be blocked by staging guard');

            // 15e. HTTP 503 fail-closed propagation on ALL six secondary routes (+ PATCH & sync-payments)
            //      when staging Firestore storage is unavailable — NO 500 masking, NO in_stock fallback!
            setMoolreDbAdapterForTests(null);

            const secStatus = await httpJson(baseUrl, 'GET', '/api/orders/status/ord_missing_stg');
            assert.strictEqual(secStatus.status, 503, `GET /api/orders/status/:orderId must return 503, got ${secStatus.status}`);

            const secTrackGuest = await httpJson(baseUrl, 'POST', '/api/orders/track-guest', { phone: '0241234567' });
            assert.strictEqual(secTrackGuest.status, 503, `POST /api/orders/track-guest must return 503, got ${secTrackGuest.status}`);

            const secMyHistory = await httpJson(
                baseUrl,
                'GET',
                '/api/orders/my-history',
                undefined,
                { Authorization: 'Bearer stg-user-tok' }
            );
            assert.strictEqual(secMyHistory.status, 503, `GET /api/orders/my-history must return 503, got ${secMyHistory.status}`);

            const secAdminTicketsGet = await httpJson(
                baseUrl,
                'GET',
                '/api/admin/support/tickets',
                undefined,
                { Authorization: 'Bearer stg-admin-tok' }
            );
            assert.strictEqual(secAdminTicketsGet.status, 503, `GET /api/admin/support/tickets must return 503, got ${secAdminTicketsGet.status}`);

            const secAdminTicketsPatch = await httpJson(
                baseUrl,
                'PATCH',
                '/api/admin/support/tickets/tkt_stg_1',
                { status: 'resolved' },
                { Authorization: 'Bearer stg-admin-tok' }
            );
            assert.strictEqual(secAdminTicketsPatch.status, 503, `PATCH /api/admin/support/tickets/:id must return 503, got ${secAdminTicketsPatch.status}`);

            const secServiceStatusGet = await httpJson(baseUrl, 'GET', '/api/service-status');
            assert.strictEqual(secServiceStatusGet.status, 503, `GET /api/service-status must return 503 (never in_stock fallback), got ${secServiceStatusGet.status}`);
            assert(!String(secServiceStatusGet.raw || '').includes('in_stock'), 'GET /api/service-status must NEVER return in_stock fallback when staging storage fails');

            const secServiceStatusPatch = await httpJson(
                baseUrl,
                'PATCH',
                '/api/admin/service-status/mtn',
                { status: 'out_of_stock' },
                { Authorization: 'Bearer stg-admin-tok' }
            );
            assert.strictEqual(secServiceStatusPatch.status, 503, `PATCH /api/admin/service-status/:id must return 503, got ${secServiceStatusPatch.status}`);

            setMoolreDbAdapterForTests(adapter);
        } finally {
            setMoolreDbAdapterForTests(adapter);
            gatewayHttpClient.get = origGatewayGet;
            gatewayHttpClient.post = origGatewayPost;
            serverAuthOps.verifyIdToken = origVerifyFn15;
            process.env.MOOLRE_STAGING_MODE = 'true';
            process.env.MOOLRE_STAGING_ADMIN_EMAILS = 'jeffreybonneya@gmail.com';
        }

        pass('Phase 4G-C verified (prod/staging Admin separation, 31 blocked staging routes, Paystack suppressed in sync-payments, required Moolre routes open, HTTP 503 on all secondary routes with zero in_stock fallback)');

        console.log(`\nALL ${passed} MOOLRE INTEGRATION VERIFICATION TESTS PASSED.`);
    } finally {
        setMoolreDbAdapterForTests(null);
        (moolrePaymentService as any).deps.httpClient = origHttpClient;
        serverAuthOps.verifyIdToken = origVerifyIdToken;
        if (origGlobalStagingMode === undefined) delete process.env.MOOLRE_STAGING_MODE;
        else process.env.MOOLRE_STAGING_MODE = origGlobalStagingMode;
        if (origGlobalStagingAdmins === undefined) delete process.env.MOOLRE_STAGING_ADMIN_EMAILS;
        else process.env.MOOLRE_STAGING_ADMIN_EMAILS = origGlobalStagingAdmins;
        localOrderLedger.clear();
        localVerifiedPayments.clear();
        stagingOrderLedger.clear();
        stagingVerifiedPayments.clear();
        if (hadLedgerFile && originalLedgerBackup !== null) {
            fs.writeFileSync(ledgerFile, originalLedgerBackup, 'utf8');
        } else if (fs.existsSync(ledgerFile)) {
            fs.unlinkSync(ledgerFile);
        }
        if (fs.existsSync(STAGING_ORDER_LEDGER_FILE)) {
            fs.unlinkSync(STAGING_ORDER_LEDGER_FILE);
        }
        await new Promise<void>((resolve) => testServer.close(() => resolve()));
    }
}

runTests().catch((err) => {
    console.error('MOOLRE VERIFICATION FAILED:', err);
    process.exit(1);
});
