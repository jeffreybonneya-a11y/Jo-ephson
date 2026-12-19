import assert from 'assert';
import http from 'http';

function httpJson(
    baseUrl: string,
    method: string,
    path: string,
    body?: any,
    headers: Record<string, string> = {}
): Promise<{ status: number; text: string; json: any }> {
    return new Promise((resolve, reject) => {
        const data = body !== undefined ? JSON.stringify(body) : null;
        const req = http.request(
            baseUrl + path,
            {
                method,
                headers: {
                    ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
                    ...headers,
                },
            },
            (res) => {
                let buf = '';
                res.on('data', (chunk) => (buf += chunk));
                res.on('end', () => {
                    let parsed: any = null;
                    try {
                        parsed = JSON.parse(buf);
                    } catch {}
                    resolve({ status: res.statusCode || 0, text: buf, json: parsed });
                });
            }
        );
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

async function run() {
    process.env.DATAGHANA_DISABLE_AUTOSTART = '1';
    delete process.env.MOOLRE_STAGING_MODE;

    const {
        app,
        serverAuthOps,
        serverFirestoreOps,
        serverResultCheckerOps,
        gatewayHttpClient,
        localOrderLedger,
    } = await import('../server');

    const origSecretKey = process.env.PAYSTACK_SECRET_KEY;
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_mock_results_checker_000000';

    const origVerifyIdToken = serverAuthOps.verifyIdToken;
    const origGetDoc = serverFirestoreOps.getDoc;
    const origSetDoc = serverFirestoreOps.setDoc;
    const origGetUserDoc = serverResultCheckerOps.getUserDoc;
    const origCreateOrderDoc = serverResultCheckerOps.createOrderDoc;
    const origGatewayPost = gatewayHttpClient.post;

    const mockDocs = new Map<string, Record<string, any>>();
    const createdOrders = new Map<string, Record<string, any>>();
    const createdAgentOrders = new Map<string, Record<string, any>>();
    let failCreateDoc = false;
    let paystackCalls: Array<{ url: string; payload: any }> = [];

    const setMockDoc = (col: string, id: string, data: Record<string, any>) => {
        mockDocs.set(`${col}/${id}`, data);
    };

    setMockDoc('service_status', 'checkers', { status: 'in_stock' });
    setMockDoc('service_status', 'mtn', { status: 'in_stock' });
    setMockDoc('settings', 'results_checker', {
        pricePerChecker: 25,
        wholesalePrice: 19,
        inStock: true,
    });
    setMockDoc('settings', 'hidden_charges', {
        retailResultsCheckerCharge: 1.5,
        wholesaleResultsCheckerCharge: 0.5,
        agentStoreCharge: 2,
        retailMTNCharge: 0,
    });
    setMockDoc('settings', 'fast_delivery', {
        customerEnabled: false,
        customerFee: 0,
        agentEnabled: false,
        agentFee: 0,
    });
    setMockDoc('bundles', 'mtn_test_1gb', {
        name: '1GB',
        dataAmount: '1GB',
        network: 'MTN',
        price: 5,
        wholesalePrice: 4.5,
    });
    setMockDoc('agent_stores', 'agent_rc_1', {
        id: 'agent_rc_1',
        agent_name: 'Mock Agent Store',
        prices: { results_checker: 22 },
    });

    serverAuthOps.verifyIdToken = async (token?: string) => {
        if (token === 'valid_customer_token') {
            return { uid: 'uid_customer_1', email: 'student@example.com', phone_number: '0244123456' };
        }
        if (token === 'valid_agent_token') {
            return { uid: 'uid_agent_1', email: 'agent@example.com', phone_number: '0551112222' };
        }
        return null;
    };

    serverFirestoreOps.getDoc = async (col: string, id: string) => {
        const key = `${col}/${id}`;
        if (mockDocs.has(key)) {
            const d = mockDocs.get(key)!;
            return { exists: true, id, data: () => ({ ...d }) };
        }
        if (col === 'orders' && createdOrders.has(id)) {
            const d = createdOrders.get(id)!;
            return { exists: true, id, data: () => ({ ...d }) };
        }
        return { exists: false, id, data: () => ({}) };
    };

    serverFirestoreOps.setDoc = async (col: string, id: string, data: any) => {
        if (col === 'orders') {
            createdOrders.set(id, { ...data });
        }
        return true;
    };

    serverResultCheckerOps.getUserDoc = async (uid: string) => {
        if (uid === 'uid_agent_1') {
            return { exists: true, data: { email: 'agent@example.com', fullName: 'Mock Agent', isAgent: true } };
        }
        return { exists: true, data: { email: 'student@example.com', fullName: 'Test Student', isAgent: false } };
    };

    serverResultCheckerOps.createOrderDoc = async (col: string, docId: string, data: Record<string, any>, idToken: string) => {
        assert(idToken && idToken.length > 0, 'Bearer idToken must be passed for Firestore auth-bound create');
        if (failCreateDoc) return false;
        if (col === 'orders') {
            createdOrders.set(docId, { ...data });
        } else if (col === 'agent_orders') {
            createdAgentOrders.set(docId, { ...data });
        }
        return true;
    };

    gatewayHttpClient.post = (async (url: string, payload: any) => {
        paystackCalls.push({ url, payload });
        return {
            data: {
                status: true,
                data: {
                    authorization_url: `https://checkout.paystack.com/mock_${payload.reference}`,
                    reference: payload.reference,
                },
            },
        };
    }) as any;

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as any;
    const baseUrl = `http://127.0.0.1:${port}`;
    const customerHeaders = { Authorization: 'Bearer valid_customer_token' };
    const agentHeaders = { Authorization: 'Bearer valid_agent_token' };

    try {
        // 1. Unauthenticated request -> 401
        const unauth = await httpJson(baseUrl, 'POST', '/api/result-checker/orders', {
            examType: 'NOVDEC',
            quantity: 1,
            phone: '0244123456',
            paymentMethod: 'paystack',
        });
        assert.strictEqual(unauth.status, 401, `Expected 401 unauth, got ${unauth.status}`);
        console.log('PASS [1]: Unauthenticated Results Checker request rejected with 401');

        // 2. Moolre payment method stays disabled -> 503
        const moolreReq = await httpJson(baseUrl, 'POST', '/api/result-checker/orders', {
            examType: 'NOVDEC',
            quantity: 1,
            phone: '0244123456',
            paymentMethod: 'moolre',
        }, customerHeaders);
        assert.strictEqual(moolreReq.status, 503, `Expected 503 for moolre method, got ${moolreReq.status}`);
        const moolreInit = await httpJson(baseUrl, 'POST', '/api/payments/moolre/initialize', { orderId: 'ORD_X' });
        assert.strictEqual(moolreInit.status, 503, 'Production Moolre initialize must stay 503');
        console.log('PASS [2]: Moolre remains disabled (503) for Results Checker and direct endpoint');

        // 3. Input validation (examType, quantity, phone)
        const badExam = await httpJson(baseUrl, 'POST', '/api/result-checker/orders', {
            examType: 'UNKNOWN',
            quantity: 1,
            phone: '0244123456',
            paymentMethod: 'paystack',
        }, customerHeaders);
        assert.strictEqual(badExam.status, 400);
        const badQty = await httpJson(baseUrl, 'POST', '/api/result-checker/orders', {
            examType: 'WASSCE',
            quantity: 0,
            phone: '0244123456',
            paymentMethod: 'paystack',
        }, customerHeaders);
        assert.strictEqual(badQty.status, 400);
        const badPhone = await httpJson(baseUrl, 'POST', '/api/result-checker/orders', {
            examType: 'BECE',
            quantity: 1,
            phone: '1234',
            paymentMethod: 'paystack',
        }, customerHeaders);
        assert.strictEqual(badPhone.status, 400);
        console.log('PASS [3]: Invalid examType, quantity, and phone rejected with 400');

        // 4. Out-of-stock check
        setMockDoc('service_status', 'checkers', { status: 'out_of_stock' });
        const oos = await httpJson(baseUrl, 'POST', '/api/result-checker/orders', {
            examType: 'NOVDEC',
            quantity: 1,
            phone: '0244123456',
            paymentMethod: 'paystack',
        }, customerHeaders);
        assert.strictEqual(oos.status, 400);
        setMockDoc('service_status', 'checkers', { status: 'in_stock' });
        console.log('PASS [4]: Out-of-stock Results Checker rejected with 400');

        // 5. NOVDEC (qty 1), WASSCE (qty 2), BECE (qty 3) order creation + Paystack init
        const cases = [
            { examType: 'NOVDEC', quantity: 1, phone: '0244123456', expectedBase: 25, expectedHidden: 1.5, expectedTotal: 26.5 },
            { examType: 'WASSCE', quantity: 2, phone: '0541112233', expectedBase: 50, expectedHidden: 3.0, expectedTotal: 53.0 },
            { examType: 'BECE', quantity: 3, phone: '0279998877', expectedBase: 75, expectedHidden: 4.5, expectedTotal: 79.5 },
        ];

        const seenOrderIds = new Set<string>();
        for (const c of cases) {
            paystackCalls = [];
            const createRes = await httpJson(baseUrl, 'POST', '/api/result-checker/orders', {
                examType: c.examType,
                quantity: c.quantity,
                phone: c.phone,
                paymentMethod: 'paystack',
            }, customerHeaders);
            assert.strictEqual(createRes.status, 200, `${c.examType} create failed: ${createRes.text}`);
            assert.strictEqual(createRes.json?.success, true);
            assert.strictEqual(createRes.json?.persistedToFirestore, true);
            assert.strictEqual(createRes.json?.examType, c.examType);
            assert.strictEqual(createRes.json?.quantity, c.quantity);
            assert.strictEqual(createRes.json?.customerPhone, c.phone);
            assert.strictEqual(createRes.json?.basePrice, c.expectedBase);
            assert.strictEqual(createRes.json?.hiddenFee, c.expectedHidden);
            assert.strictEqual(createRes.json?.amount, c.expectedTotal);
            assert.strictEqual(createRes.json?.network, 'RESULTS CHECKER');
            assert.strictEqual(createRes.json?.bundle, `${c.examType} Results Checker (x${c.quantity})`);
            const orderId = createRes.json.orderId;
            assert(!seenOrderIds.has(orderId), 'Duplicate orderId generated!');
            seenOrderIds.add(orderId);

            const savedOrder = createdOrders.get(orderId);
            assert(savedOrder, `${c.examType} order must be saved in orders collection`);
            assert.strictEqual(savedOrder!.examType, c.examType);
            assert.strictEqual(savedOrder!.quantity, c.quantity);
            assert.strictEqual(savedOrder!.phone, c.phone);
            assert.strictEqual(savedOrder!.amount, c.expectedTotal);
            assert.strictEqual(savedOrder!.paymentMethod, 'paystack');
            assert.strictEqual(savedOrder!.payment_provider, 'paystack');
            assert.strictEqual(savedOrder!.status, 'pending');
            assert.strictEqual(savedOrder!.paymentStatus, 'pending');
            assert.strictEqual(savedOrder!.verifiedByBackend, false);
            assert.strictEqual(savedOrder!.userId, 'uid_customer_1');
            assert(savedOrder!.createdAt?.__firestoreTimestamp, 'createdAt timestamp required by firestore.rules');
            assert(localOrderLedger.has(orderId), 'Order must be recorded in localOrderLedger');

            // Verify Paystack initialize after successful order creation
            const psRes = await httpJson(baseUrl, 'POST', '/api/paystack-initialize', {
                email: createRes.json.customerEmail,
                amount: Math.round(createRes.json.amount * 100),
                reference: orderId,
                callback_url: `https://kingjdeals.site/?reference=${orderId}`,
                currency: 'GHS',
            }, customerHeaders);
            assert.strictEqual(psRes.status, 200, `${c.examType} Paystack init failed: ${psRes.text}`);
            assert.strictEqual(psRes.json?.success, true);
            assert.strictEqual(psRes.json?.authorization_url, `https://checkout.paystack.com/mock_${orderId}`);
            assert.strictEqual(paystackCalls.length, 1);
            assert.strictEqual(paystackCalls[0].payload.amount, Math.round(c.expectedTotal * 100));
            assert.strictEqual(paystackCalls[0].payload.reference, orderId);
            assert.strictEqual(paystackCalls[0].payload.currency, 'GHS');
        }
        console.log('PASS [5]: NOVDEC (x1), WASSCE (x2), and BECE (x3) orders created & Paystack initialized accurately');

        // 6. Agent store pricing + agent_orders creation
        const agentRes = await httpJson(baseUrl, 'POST', '/api/result-checker/orders', {
            examType: 'NOVDEC',
            quantity: 2,
            phone: '0551112222',
            paymentMethod: 'paystack',
            agentContextId: 'agent_rc_1',
        }, agentHeaders);
        assert.strictEqual(agentRes.status, 200, `Agent RC create failed: ${agentRes.text}`);
        assert.strictEqual(agentRes.json?.basePrice, 44); // 22 * 2
        assert.strictEqual(agentRes.json?.hiddenFee, 3); // (0.5 * 2) + 2 agentStoreCharge
        assert.strictEqual(agentRes.json?.amount, 47);
        const savedAgentOrder = createdAgentOrders.get(agentRes.json.orderId);
        assert(savedAgentOrder, 'agent_orders doc must be created for agent store RC order');
        assert.strictEqual(savedAgentOrder!.wholesale_price, 38); // 19 * 2
        assert.strictEqual(savedAgentOrder!.agent_price, 44);
        assert.strictEqual(savedAgentOrder!.profit, 6);
        assert.strictEqual(savedAgentOrder!.profit_credited, false);
        console.log('PASS [6]: Agent store Results Checker pricing & agent_orders persistence verified');

        // 7. Failed Firestore order creation returns 500 without opening Paystack
        failCreateDoc = true;
        paystackCalls = [];
        const failedRes = await httpJson(baseUrl, 'POST', '/api/result-checker/orders', {
            examType: 'NOVDEC',
            quantity: 1,
            phone: '0244123456',
            paymentMethod: 'paystack',
        }, customerHeaders);
        failCreateDoc = false;
        assert.strictEqual(failedRes.status, 500);
        assert.strictEqual(failedRes.json?.success, false);
        assert.strictEqual(failedRes.json?.error, 'Could not create Results Checker order.');
        assert.strictEqual(paystackCalls.length, 0, 'Paystack must NOT be called when order creation fails');
        console.log('PASS [7]: Failed Firestore write returns HTTP 500 and never calls Paystack');

        // 8. Staging isolation block
        process.env.MOOLRE_STAGING_MODE = 'true';
        const stgRes = await httpJson(baseUrl, 'POST', '/api/result-checker/orders', {
            examType: 'NOVDEC',
            quantity: 1,
            phone: '0244123456',
            paymentMethod: 'paystack',
        }, customerHeaders);
        delete process.env.MOOLRE_STAGING_MODE;
        assert.strictEqual(stgRes.status, 403, `Expected 403 in staging mode, got ${stgRes.status}`);
        console.log('PASS [8]: /api/result-checker/orders blocked (403) in MOOLRE_STAGING_MODE=true');

        // 9. Existing data bundle checkout (/api/orders/create) still works identically
        const bundleRes = await httpJson(baseUrl, 'POST', '/api/orders/create', {
            bundleId: 'mtn_test_1gb',
            recipientPhone: '0244123456',
            recipientNetwork: 'MTN',
            paymentMethod: 'paystack',
        }, customerHeaders);
        assert.strictEqual(bundleRes.status, 200, `Data bundle create failed: ${bundleRes.text}`);
        assert.strictEqual(bundleRes.json?.success, true);
        assert.strictEqual(bundleRes.json?.amount, 5);
        assert.strictEqual(bundleRes.json?.paymentReference, bundleRes.json?.orderId);
        console.log('PASS [9]: Existing MTN data bundle checkout (/api/orders/create) remains functional');

        console.log('\nALL 9 RESULTS CHECKER CHECKOUT VERIFICATION TESTS PASSED.');
    } finally {
        serverAuthOps.verifyIdToken = origVerifyIdToken;
        serverFirestoreOps.getDoc = origGetDoc;
        serverFirestoreOps.setDoc = origSetDoc;
        serverResultCheckerOps.getUserDoc = origGetUserDoc;
        serverResultCheckerOps.createOrderDoc = origCreateOrderDoc;
        gatewayHttpClient.post = origGatewayPost;
        if (origSecretKey === undefined) delete process.env.PAYSTACK_SECRET_KEY;
        else process.env.PAYSTACK_SECRET_KEY = origSecretKey;
        delete process.env.MOOLRE_STAGING_MODE;
        server.close();
    }
}

run().catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
});
