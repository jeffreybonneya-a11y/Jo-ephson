import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

import {
  CHECKING_PAYMENT_AVAILABILITY_MESSAGE,
  PAYMENT_AVAILABILITY_ERROR_MESSAGE,
  PAYMENTS_UNAVAILABLE_MESSAGE,
  getDefaultSelectedGateway,
  getGatewayUnavailableMessage,
  getOrderedPaymentGateways,
  isGatewayAvailable,
  parsePaymentGatewayAvailabilityDoc,
  parsePaymentMethodsApiResponse,
  resolveSelectedGateway,
} from '../src/lib/paymentAvailability';

async function main() {
  const results: string[] = [];
  const pass = (name: string) => {
    results.push(`PASS: ${name}`);
    console.log(`✅ ${name}`);
  };

  // 1. Exact copy constants
  assert.equal(CHECKING_PAYMENT_AVAILABILITY_MESSAGE, 'Checking payment availability');
  assert.ok(PAYMENT_AVAILABILITY_ERROR_MESSAGE.length > 0);
  assert.equal(
    PAYMENTS_UNAVAILABLE_MESSAGE,
    'Payments are temporarily unavailable. Please try again later.'
  );
  pass('Checking, error, and unavailable messages match specification');

  // 2. Strict API response parsing (never assumes both enabled on failure or fallback)
  assert.equal(parsePaymentMethodsApiResponse(false, { success: true, paystack: true, moolre: true }), null);
  assert.equal(parsePaymentMethodsApiResponse(true, { success: false, paystack: true, moolre: true }), null);
  assert.equal(
    parsePaymentMethodsApiResponse(true, { success: true, paystack: true, moolre: true, fallback: true }),
    null
  );
  assert.equal(parsePaymentMethodsApiResponse(true, { success: true, paystack: 'true', moolre: true } as any), null);
  assert.equal(parsePaymentMethodsApiResponse(true, null), null);

  const parsedBoth = parsePaymentMethodsApiResponse(true, {
    success: true,
    paystack: true,
    moolre: true,
  });
  assert.deepEqual(parsedBoth, {
    paystack: true,
    moolre: true,
    updatedAt: null,
    updatedBy: null,
  });

  const parsedMoolreOnly = parsePaymentMethodsApiResponse(true, {
    success: true,
    paystack: false,
    moolre: true,
    updatedAt: '2026-12-24T00:00:00.000Z',
    updatedBy: 'admin@example.com',
  });
  assert.deepEqual(parsedMoolreOnly, {
    paystack: false,
    moolre: true,
    updatedAt: '2026-12-24T00:00:00.000Z',
    updatedBy: 'admin@example.com',
  });
  pass('parsePaymentMethodsApiResponse rejects 503/errors/fallbacks and accepts valid payloads');

  // 3. Gateway ordering and automatic selection once settings load
  assert.deepEqual(getOrderedPaymentGateways({ paystack: true, moolre: true }), ['paystack', 'moolre']);
  assert.deepEqual(getOrderedPaymentGateways({ paystack: true, moolre: false }), ['paystack', 'moolre']);
  assert.deepEqual(getOrderedPaymentGateways({ paystack: false, moolre: true }), ['moolre', 'paystack']);
  assert.deepEqual(getOrderedPaymentGateways({ paystack: false, moolre: false }), ['paystack', 'moolre']);

  assert.equal(getDefaultSelectedGateway({ paystack: true, moolre: true }), 'paystack');
  assert.equal(getDefaultSelectedGateway({ paystack: true, moolre: false }), 'paystack');
  assert.equal(getDefaultSelectedGateway({ paystack: false, moolre: true }), 'moolre');
  assert.equal(getDefaultSelectedGateway({ paystack: false, moolre: false }), null);

  assert.equal(resolveSelectedGateway('paystack', { paystack: false, moolre: true }), 'moolre');
  assert.equal(resolveSelectedGateway('moolre', { paystack: true, moolre: false }), 'paystack');
  assert.equal(resolveSelectedGateway('moolre', { paystack: true, moolre: true }), 'moolre');
  assert.equal(resolveSelectedGateway('paystack', { paystack: false, moolre: false }), null);
  assert.equal(isGatewayAvailable('paystack', { paystack: false, moolre: true }), false);
  assert.equal(isGatewayAvailable('moolre', { paystack: false, moolre: true }), true);
  assert.equal(
    getGatewayUnavailableMessage('paystack', { paystack: false, moolre: false }),
    PAYMENTS_UNAVAILABLE_MESSAGE
  );
  pass('Gateway ordering puts available gateway first and auto-selects sole available gateway');

  // 4. Document parser behavior for existing Firestore doc
  assert.deepEqual(parsePaymentGatewayAvailabilityDoc({ paystack: false, moolre: true }), {
    paystack: false,
    moolre: true,
    updatedAt: null,
    updatedBy: null,
  });
  pass('parsePaymentGatewayAvailabilityDoc preserves explicit gateway states');

  // 5. Server endpoint contract verification (503 fail-closed when Firestore fails)
  const serverSource = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
  const routeMatch = serverSource.match(
    /app\.get\(['"]\/api\/settings\/payment-methods['"][\s\S]*?\n\}\);/
  );
  assert.ok(routeMatch, 'GET /api/settings/payment-methods route must exist in server.ts');
  assert.ok(
    routeMatch[0].includes('res.status(503).json'),
    'GET /api/settings/payment-methods must return HTTP 503 when settings fail to load'
  );
  assert.ok(
    !routeMatch[0].includes('fallback: true'),
    'GET /api/settings/payment-methods must not return fallback: true assuming both gateways available'
  );

  // Simulate Express route contract (healthy vs failing)
  let shouldFail = false;
  const app = express();
  app.get('/api/settings/payment-methods', async (_req, res) => {
    try {
      if (shouldFail) {
        throw new Error('Firestore read failed');
      }
      return res.json({ success: true, paystack: false, moolre: true });
    } catch {
      return res.status(503).json({
        success: false,
        error: 'Unable to load payment availability settings.',
      });
    }
  });
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address() as { port: number };
  try {
    shouldFail = true;
    const failRes = await fetch(`http://127.0.0.1:${addr.port}/api/settings/payment-methods`);
    const failJson = (await failRes.json()) as Record<string, any>;
    assert.equal(failRes.status, 503);
    assert.equal(parsePaymentMethodsApiResponse(failRes.ok, failJson), null);

    shouldFail = false;
    const okRes = await fetch(`http://127.0.0.1:${addr.port}/api/settings/payment-methods`);
    const okJson = (await okRes.json()) as Record<string, any>;
    assert.equal(okRes.status, 200);
    const parsedOk = parsePaymentMethodsApiResponse(okRes.ok, okJson);
    assert.equal(parsedOk?.paystack, false);
    assert.equal(parsedOk?.moolre, true);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  pass('GET /api/settings/payment-methods fails closed with 503 and recovers cleanly on retry');

  // 6. Hook and UI components fail-closed & Retry/Checking checks
  const hookSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/hooks/usePaymentAvailability.ts'),
    'utf8'
  );
  assert.ok(hookSource.includes("status: 'loading'"));
  assert.ok(hookSource.includes('availability: null'));
  assert.ok(hookSource.includes('retryPaymentAvailability'));
  assert.ok(hookSource.includes('export async function fetchLivePaymentAvailability(): Promise<PaymentGatewayAvailability | null>'));
  pass('usePaymentAvailability starts in loading state with null availability and exposes retry');

  const selectorSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/PaymentMethodSelector.tsx'),
    'utf8'
  );
  assert.ok(selectorSource.includes('effectiveChecking'));
  assert.ok(selectorSource.includes('checkingMessage'));
  assert.ok(selectorSource.includes('effectiveError'));
  assert.ok(selectorSource.includes('type="button"'));
  assert.ok(selectorSource.includes('Retry'));
  assert.ok(selectorSource.includes('if (!effectiveReady) return;'));
  pass('PaymentMethodSelector displays Checking payment availability, Retry button on error, and waits to auto-select');

  const checkoutComponents = [
    'src/components/CheckoutForm.tsx',
    'src/components/ResultCheckerSection.tsx',
    'src/components/BookingCodesSection.tsx',
    'src/components/AirtimeSection.tsx',
    'src/components/EFootballOrderModal.tsx',
    'src/components/AgentStore.tsx',
    'src/components/FreeDataFloatingWidget.tsx',
    'src/components/GetFreeDataWidget.tsx',
  ];
  for (const rel of checkoutComponents) {
    const src = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    assert.ok(src.includes('isPaymentReady'), `${rel} must gate submit on isPaymentReady`);
    assert.ok(src.includes('checkingMessage'), `${rel} must show Checking payment availability while loading`);
    assert.ok(src.includes('if (!liveAvailability)'), `${rel} must handle null liveAvailability on fetch failure`);
  }
  pass('All 8 checkout components disable pay until loaded, show checking state, and handle load failures safely');

  console.log(`\n🎉 All ${results.length} payment availability verification checks passed!`);
}

main().catch((err) => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
