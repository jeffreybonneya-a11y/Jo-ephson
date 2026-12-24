import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

process.env.DATAGHANA_DISABLE_AUTOSTART = '1';

import {
  normalizeBundleNetwork,
  deriveBundleNetwork,
  hasConflictingBundleNetwork,
  formatBundleOrderTitle,
} from '../src/lib/bundleNetwork';
import { getOrderProductCategory, shouldShowFcDetails } from '../src/lib/orderDisplay';

async function main() {
  process.env.DATAGHANA_DISABLE_AUTOSTART = '1';
  const {
    app,
    serverFirestoreOps,
    serverPaymentMethodsOps,
    resetRateLimits,
  } = await import('../server');

  const withEphemeralServer = async (fn: (baseUrl: string) => Promise<void>) => {
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
      await fn(baseUrl);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
  let passed = 0;
  const check = async (name: string, fn: () => void | Promise<void>) => {
    await fn();
    passed++;
    console.log(`PASS [${passed}]: ${name}`);
  };

  // 1. Shared helper unit checks
  await check('normalizeBundleNetwork, deriveBundleNetwork, hasConflictingBundleNetwork, and formatBundleOrderTitle', () => {
    assert.equal(normalizeBundleNetwork('MTN'), 'MTN');
    assert.equal(normalizeBundleNetwork('Telecel'), 'Telecel');
    assert.equal(normalizeBundleNetwork('vodafone'), 'Telecel');
    assert.equal(normalizeBundleNetwork('AirtelTigo'), 'AirtelTigo');
    assert.equal(normalizeBundleNetwork('AT'), 'AirtelTigo');
    assert.equal(normalizeBundleNetwork('at (airteltigo)'), 'AirtelTigo');
    assert.equal(normalizeBundleNetwork('PC Games'), 'PC Games');

    const atBundle = { id: 'at_1gb', network: 'AirtelTigo', name: 'AirtelTigo 1GB', dataAmount: '1GB', price: 5 };
    assert.equal(deriveBundleNetwork(atBundle), 'AirtelTigo');
    assert.equal(hasConflictingBundleNetwork(atBundle, 'MTN'), true);
    assert.equal(hasConflictingBundleNetwork(atBundle, 'Telecel'), true);
    assert.equal(hasConflictingBundleNetwork(atBundle, 'AT'), false);
    assert.equal(hasConflictingBundleNetwork(atBundle, 'AirtelTigo'), false);

    assert.equal(formatBundleOrderTitle('AirtelTigo', 'AirtelTigo 1GB', '1GB'), 'AirtelTigo 1GB');
    assert.equal(formatBundleOrderTitle('AirtelTigo', '1GB', '1GB'), 'AirtelTigo 1GB');
    assert.equal(formatBundleOrderTitle('AirtelTigo', 'AT 1GB', '1GB'), 'AirtelTigo 1GB');
    assert.equal(formatBundleOrderTitle('MTN', 'MTN 5GB', '5GB'), 'MTN 5GB');
    assert.equal(formatBundleOrderTitle('Telecel', '10GB', '10GB'), 'Telecel 10GB');
    assert.equal(formatBundleOrderTitle('PC Games', 'FC 26 PC Game', 'FC 26'), 'FC 26 PC Game');
  });

  // 2. Frontend checkout UI contract: no editable dropdown and no visible Network section, internal network lock intact
  await check('CheckoutForm removes visible Network section and locks internally to selected bundle network', () => {
    const checkoutSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/CheckoutForm.tsx'), 'utf8');
    assert.ok(!checkoutSrc.includes('<Select'), 'CheckoutForm must not render an editable <Select> dropdown');
    assert.ok(!checkoutSrc.includes('<SelectItem'), 'CheckoutForm must not render editable network <SelectItem> options');
    assert.ok(!checkoutSrc.includes('lockedRecipientNetwork'), 'CheckoutForm must not render visible Network section');
    assert.ok(!checkoutSrc.includes('To choose another network, close checkout and select a different bundle.'), 'CheckoutForm must not render Network explanatory message');
    assert.ok(!checkoutSrc.includes('<Lock '), 'CheckoutForm must not render Lock icon');
    assert.ok(checkoutSrc.includes('lockedNetwork'), 'CheckoutForm must lock state and submissions to bundle network');
    assert.ok(checkoutSrc.includes('recipientNetwork: orderNetwork'), 'CheckoutForm must submit locked bundle network');

    const bundleListSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/BundleList.tsx'), 'utf8');
    assert.ok(bundleListSrc.includes('onSelectBundle({'), 'BundleList passes full bundle object including network, id, and price');
  });

  // 3. Backend /api/orders/create tests (mocked in-memory Firestore ops, zero live writes/payments)
  const originalGetDoc = serverFirestoreOps.getDoc;
  const originalSetDoc = serverFirestoreOps.setDoc;
  const originalListCollection = serverFirestoreOps.listCollection;
  const originalPaymentSafe = serverPaymentMethodsOps.getSettingsSafe;

  const mockBundles: Record<string, Record<string, any>> = {
    mtn_5gb: {
      id: 'mtn_5gb',
      network: 'MTN',
      category: 'MTN',
      name: 'MTN 5GB',
      dataAmount: '5GB',
      price: 24,
      wholesalePrice: 22,
      active: true,
    },
    telecel_10gb: {
      id: 'telecel_10gb',
      network: 'Telecel',
      category: 'Telecel',
      name: 'Telecel 10GB',
      dataAmount: '10GB',
      price: 38,
      wholesalePrice: 37,
      active: true,
    },
    at_1gb: {
      id: 'at_1gb',
      network: 'AirtelTigo',
      category: 'AirtelTigo',
      name: 'AirtelTigo 1GB',
      dataAmount: '1GB',
      price: 5,
      wholesalePrice: 3,
      active: true,
    },
  };

  const mockAgents: Record<string, Record<string, any>> = {
    agent_royal_1: {
      id: 'agent_royal_1',
      agent_name: 'Royal Test Agent',
      prices: {
        mtn_5gb: 25.5,
        telecel_10gb: 40,
        at_1gb: 6,
      },
    },
  };

  const persistedOrders: Array<{ col: string; id: string; data: any }> = [];

  serverPaymentMethodsOps.getSettingsSafe = async () => ({
    paystack: true,
    moolre: true,
    updatedAt: null,
    updatedBy: null,
  });

  serverFirestoreOps.getDoc = async (col: string, id: string) => {
    if (col === 'bundles' && mockBundles[id]) {
      return { exists: true, id, data: () => ({ ...mockBundles[id] }) };
    }
    if ((col === 'agents' || col === 'agent_stores') && mockAgents[id]) {
      return { exists: true, id, data: () => ({ ...mockAgents[id] }) };
    }
    if (col === 'service_status') {
      return { exists: true, id, data: () => ({ serviceId: id, status: 'in_stock' }) };
    }
    if (col === 'settings' && id === 'hidden_charges') {
      return { exists: false, id, data: () => ({}) };
    }
    if (col === 'settings' && id === 'fast_delivery') {
      return {
        exists: true,
        id,
        data: () => ({ customerEnabled: true, customerFee: 1.5, agentEnabled: true, agentFee: 1.0 }),
      };
    }
    return { exists: false, id, data: () => ({}) };
  };

  serverFirestoreOps.listCollection = async (col: string) => {
    if (col === 'bundles') {
      return Object.entries(mockBundles).map(([id, data]) => ({
        exists: true,
        id,
        data: () => ({ ...data }),
      }));
    }
    return [];
  };

  serverFirestoreOps.setDoc = async (col: string, id: string, data: any) => {
    persistedOrders.push({ col, id, data });
    return true;
  };

  resetRateLimits();

  try {
    await withEphemeralServer(async (baseUrl) => {
      // Homepage purchases across MTN, Telecel, AirtelTigo
      await check('Homepage MTN, Telecel, AirtelTigo orders preserve matching network, bundle, bundleId, and price', async () => {
        const cases = [
          { bundleId: 'mtn_5gb', expectedNet: 'MTN', expectedBundle: 'MTN 5GB', expectedAmount: 24, phone: '0241234567' },
          { bundleId: 'telecel_10gb', expectedNet: 'Telecel', expectedBundle: 'Telecel 10GB', expectedAmount: 38, phone: '0201234567' },
          { bundleId: 'at_1gb', expectedNet: 'AirtelTigo', expectedBundle: 'AirtelTigo 1GB', expectedAmount: 5, phone: '0271234567' },
        ];

        for (const c of cases) {
          const res = await fetch(`${baseUrl}/api/orders/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              bundleId: c.bundleId,
              recipientPhone: c.phone,
              recipientNetwork: c.expectedNet,
              paymentMethod: 'paystack',
              fastDelivery: false,
            }),
          });
          const body = await res.json();
          assert.equal(res.status, 200, `Expected 200 for ${c.bundleId}, got ${res.status}: ${body.error}`);
          assert.equal(body.network, c.expectedNet);
          assert.equal(body.bundle, c.expectedBundle);
          assert.equal(body.amount, c.expectedAmount);
          assert.equal(body.orderDocData.bundleId, c.bundleId);
          assert.equal(body.orderDocData.network, c.expectedNet);
          assert.equal(body.orderDocData.bundle, c.expectedBundle);
          assert.equal(getOrderProductCategory(body.orderDocData), 'data');
          assert.equal(shouldShowFcDetails(body.orderDocData), false);
        }
      });

      // Conflicting network is rejected and never creates mismatched MTN + AirtelTigo 1GB order
      await check('Backend rejects conflicting recipientNetwork from checkout (e.g. AirtelTigo bundle + MTN network)', async () => {
        const res = await fetch(`${baseUrl}/api/orders/create`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bundleId: 'at_1gb',
            recipientPhone: '0271234567',
            recipientNetwork: 'MTN',
            paymentMethod: 'paystack',
            fastDelivery: true,
          }),
        });
        const body = await res.json();
        assert.equal(res.status, 400);
        assert.equal(body.success, false);
        assert.equal(body.code, 'NETWORK_MISMATCH');
      });

      // Omitting recipientNetwork derives network cleanly from bundle record & rejects non-MTN fastDelivery
      await check('Backend derives network from bundle record when recipientNetwork is omitted and enforces MTN-only fastDelivery', async () => {
        const atRes = await fetch(`${baseUrl}/api/orders/create`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bundleId: 'at_1gb',
            recipientPhone: '0271234567',
            paymentMethod: 'paystack',
            fastDelivery: true,
          }),
        });
        const atBody = await atRes.json();
        assert.equal(atRes.status, 200);
        assert.equal(atBody.network, 'AirtelTigo');
        assert.equal(atBody.bundle, 'AirtelTigo 1GB');
        assert.equal(atBody.orderDocData.fastDelivery, false);
        assert.equal(atBody.orderDocData.fastDeliveryFee, 0);
        assert.equal(atBody.amount, 5);

        const mtnRes = await fetch(`${baseUrl}/api/orders/create`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bundleId: 'mtn_5gb',
            recipientPhone: '0241234567',
            paymentMethod: 'paystack',
            fastDelivery: true,
          }),
        });
        const mtnBody = await mtnRes.json();
        assert.equal(mtnRes.status, 200);
        assert.equal(mtnBody.network, 'MTN');
        assert.equal(mtnBody.bundle, 'MTN 5GB');
        assert.equal(mtnBody.orderDocData.fastDelivery, true);
        assert.equal(mtnBody.orderDocData.fastDeliveryFee, 1.5);
        assert.equal(mtnBody.amount, 25.5);
      });

      // Agent Store purchases across MTN, Telecel, AirtelTigo preserve commission & network lock
      await check('Agent Store MTN, Telecel, AirtelTigo orders lock network and preserve agent prices & commissions', async () => {
        const agentCases = [
          { bundleId: 'mtn_5gb', expectedNet: 'MTN', expectedBundle: 'MTN 5GB', wholesale: 22, agentPrice: 25.5, profit: 3.5, phone: '0249998887' },
          { bundleId: 'telecel_10gb', expectedNet: 'Telecel', expectedBundle: 'Telecel 10GB', wholesale: 37, agentPrice: 40, profit: 3, phone: '0209998887' },
          { bundleId: 'at_1gb', expectedNet: 'AirtelTigo', expectedBundle: 'AirtelTigo 1GB', wholesale: 3, agentPrice: 6, profit: 3, phone: '0279998887' },
        ];

        for (const c of agentCases) {
          const res = await fetch(`${baseUrl}/api/orders/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              bundleId: c.bundleId,
              recipientPhone: c.phone,
              recipientNetwork: c.expectedNet,
              paymentMethod: 'paystack',
              fastDelivery: false,
              agentId: 'agent_royal_1',
            }),
          });
          const body = await res.json();
          assert.equal(res.status, 200, `Expected 200 for agent ${c.bundleId}, got ${res.status}: ${body.error}`);
          assert.equal(body.network, c.expectedNet);
          assert.equal(body.bundle, c.expectedBundle);
          assert.equal(body.amount, c.agentPrice);
          assert.equal(body.orderDocData.isAgentOrder, true);
          assert.equal(body.orderDocData.wholesalePrice, c.wholesale);
          assert.equal(body.orderDocData.agentPrice, c.agentPrice);
          assert.equal(body.orderDocData.profit, c.profit);
          assert.equal(body.agentOrderDocData.customer_details.network, c.expectedNet);
          assert.equal(body.agentOrderDocData.profit, c.profit);
        }

        // Agent Store conflicting network must also be rejected
        const mismatchRes = await fetch(`${baseUrl}/api/orders/create`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bundleId: 'at_1gb',
            recipientPhone: '0279998887',
            recipientNetwork: 'MTN',
            paymentMethod: 'paystack',
            agentId: 'agent_royal_1',
          }),
        });
        assert.equal(mismatchRes.status, 400);
      });

      // Non-data regression check: PC Games remains unaffected
      await check('Non-data PC Games order creation remains unaffected', async () => {
        const res = await fetch(`${baseUrl}/api/orders/create`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bundleId: 'fc_26_pc_game',
            recipientPhone: '0541234567',
            recipientNetwork: 'PC Games',
            serviceType: 'pc_games',
            paymentMethod: 'paystack',
          }),
        });
        const body = await res.json();
        assert.equal(res.status, 200);
        assert.equal(body.network, 'PC Games');
        assert.equal(body.bundle, 'FC 26 PC Game');
        assert.equal(body.amount, 50);
        assert.equal(getOrderProductCategory(body.orderDocData), 'pc_game');
      });
    });
  } finally {
    serverFirestoreOps.getDoc = originalGetDoc;
    serverFirestoreOps.setDoc = originalSetDoc;
    serverFirestoreOps.listCollection = originalListCollection;
    serverPaymentMethodsOps.getSettingsSafe = originalPaymentSafe;
  }

  console.log(`\nALL ${passed} CHECKOUT NETWORK LOCK CHECKS PASSED.`);
  process.exit(0);
}

main().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
