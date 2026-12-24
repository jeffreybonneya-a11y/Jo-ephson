import express from 'express';
import {
  SUPPORTED_MOOLRE_CHANNELS,
  isMoolreFullyConfigured,
  isMoolreApiConfigured,
  isMoolreCallbackConfigured,
  MoolreError,
  MoolreConfigError,
  MoolreStorageUnavailableError,
} from './moolreConfig';
import { isMoolreAdminFirestoreConfigured } from './moolreFirestore';
import {
  initializeMoolrePayment,
  verifyMoolreOtpAndDispatchPrompt,
  verifyMoolreOrderPayment,
  getMoolreOrderStatus,
  type MoolreProductType,
} from './moolrePaymentService';
import { handleMoolreCallback } from './moolreCallbackService';

export interface MoolreRouterDeps {
  verifyRequestUser: (req: express.Request) => Promise<{ uid: string; email: string; phoneNumber: string } | null>;
  checkRateLimit: (key: string, maxRequests: number, windowMs: number) => { allowed: boolean; retryAfterSec: number };
  getClientIpKey: (req: express.Request) => string;
  adminEmails: string[];
}

const VALID_PRODUCT_TYPES = new Set<MoolreProductType>([
  'data',
  'pc_game',
  'results_checker',
  'booking_code',
  'efootball',
  'airtime',
  'agent_unlock',
]);

function handleRouteError(res: express.Response, err: any) {
  if (err instanceof MoolreStorageUnavailableError || err instanceof MoolreConfigError) {
    console.error(`[Moolre ${err.code}]:`, err.message);
    return res.status(err.statusCode).json({
      success: false,
      error: 'Moolre Mobile Money is temporarily unavailable. Please use Paystack to complete your order.',
      code: err.code,
      retryable: err.retryable,
    });
  }
  if (err instanceof MoolreError) {
    return res.status(err.statusCode).json({
      success: false,
      error: err.message,
      code: err.code,
      retryable: err.retryable,
    });
  }
  console.error('[Moolre Route Error]:', err?.message || err);
  return res.status(500).json({
    success: false,
    error: 'An unexpected error occurred while processing your Moolre payment.',
  });
}

export function createMoolreRouter(deps: MoolreRouterDeps): express.Router {
  const router = express.Router();

  // Public non-secret configuration readiness endpoint
  router.get('/config', (_req, res) => {
    const apiReady = isMoolreApiConfigured();
    const callbackReady = isMoolreCallbackConfigured();
    const dbReady = isMoolreAdminFirestoreConfigured();
    return res.status(200).json({
      success: true,
      enabled: apiReady && callbackReady && dbReady,
      configured: isMoolreFullyConfigured() && dbReady,
      channels: SUPPORTED_MOOLRE_CHANNELS,
      currency: 'GHS',
    });
  });

  // Step 1: Create authoritative pending order & initiate Moolre collection
  router.post('/initialize', async (req, res) => {
    try {
      const ipKey = deps.getClientIpKey(req);
      const rl = deps.checkRateLimit(`moolre_init:${ipKey}`, 20, 5 * 60 * 1000);
      if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        return res.status(429).json({
          success: false,
          error: 'Too many payment attempts. Please wait a moment and try again.',
        });
      }

      if (!isMoolreApiConfigured() || !isMoolreCallbackConfigured()) {
        return res.status(503).json({
          success: false,
          code: 'MOOLRE_NOT_CONFIGURED',
          error: 'Moolre Mobile Money is currently being configured. Please use Paystack to complete your order.',
        });
      }

      const body = req.body || {};
      const productType = String(body.productType || 'data').trim() as MoolreProductType;
      if (!VALID_PRODUCT_TYPES.has(productType)) {
        return res.status(400).json({
          success: false,
          error: 'Unsupported product type for Moolre checkout.',
        });
      }

      const authUser = await deps.verifyRequestUser(req);

      const result = await initializeMoolrePayment({
        productType,
        payerPhone: String(body.payerPhone || body.recipientPhone || ''),
        moolreNetwork: body.moolreNetwork ? String(body.moolreNetwork) : undefined,
        recipientPhone: body.recipientPhone ? String(body.recipientPhone) : undefined,
        recipientNetwork: body.recipientNetwork ? String(body.recipientNetwork) : undefined,
        bundleId: body.bundleId ? String(body.bundleId) : undefined,
        fastDelivery: Boolean(body.fastDelivery),
        fcUserId: body.fcUserId ? String(body.fcUserId) : undefined,
        fcUsername: body.fcUsername ? String(body.fcUsername) : undefined,
        referredBy: body.referredBy ? String(body.referredBy) : undefined,
        agentId: body.agentId ? String(body.agentId) : undefined,
        customerEmail: body.customerEmail ? String(body.customerEmail) : undefined,
        customerName: body.customerName ? String(body.customerName) : undefined,
        examType: body.examType ? String(body.examType) : undefined,
        quantity: body.quantity != null ? Number(body.quantity) : undefined,
        bookingCodeId: body.bookingCodeId ? String(body.bookingCodeId) : undefined,
        efootballProductId: body.efootballProductId ? String(body.efootballProductId) : undefined,
        platform: body.platform ? String(body.platform) : undefined,
        accountIdentifier: body.accountIdentifier ? String(body.accountIdentifier) : undefined,
        airtimeAmount: body.airtimeAmount != null ? Number(body.airtimeAmount) : undefined,
        existingOrderId: body.existingOrderId ? String(body.existingOrderId).trim() : undefined,
        authUser,
      });

      const httpStatus = result.success ? 200 : 400;
      return res.status(httpStatus).json(result);
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // Step 2: Submit SMS OTP (TP14 -> TP17 -> idempotent prompt dispatch TR099)
  router.post('/verify-otp', async (req, res) => {
    try {
      const ipKey = deps.getClientIpKey(req);
      const rl = deps.checkRateLimit(`moolre_otp:${ipKey}`, 20, 5 * 60 * 1000);
      if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        return res.status(429).json({
          success: false,
          error: 'Too many verification attempts. Please wait a moment and try again.',
        });
      }

      const body = req.body || {};
      const orderId = String(body.orderId || body.externalref || '').trim();
      const otpcode = String(body.otpcode || body.otp || '').trim();
      const orderAccessToken = body.orderAccessToken ? String(body.orderAccessToken).trim() : undefined;
      if (!orderId || !otpcode) {
        return res.status(400).json({
          success: false,
          error: 'orderId and otpcode are required.',
        });
      }

      const authUser = await deps.verifyRequestUser(req);
      const result = await verifyMoolreOtpAndDispatchPrompt({
        orderId,
        otpcode,
        orderAccessToken,
        authUser,
      });

      return res.status(result.success ? 200 : 400).json(result);
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // Step 3: Active payment verification via Moolre /open/transact/status
  router.post('/verify', async (req, res) => {
    try {
      const ipKey = deps.getClientIpKey(req);
      const rl = deps.checkRateLimit(`moolre_verify:${ipKey}`, 40, 5 * 60 * 1000);
      if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        return res.status(429).json({
          success: false,
          error: 'Too many status verification requests. Please wait briefly.',
        });
      }

      const body = req.body || {};
      const orderId = String(body.orderId || body.externalref || body.reference || '').trim();
      const orderAccessToken = body.orderAccessToken ? String(body.orderAccessToken).trim() : undefined;
      if (!orderId) {
        return res.status(400).json({ success: false, error: 'orderId or reference is required.' });
      }

      const authUser = await deps.verifyRequestUser(req);
      const result = await verifyMoolreOrderPayment({
        orderId,
        orderAccessToken,
        authUser,
        adminEmails: deps.adminEmails,
      });

      return res.status(200).json(result);
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // Step 4: Read verified order/payment status (ownership-protected)
  router.get('/status/:orderId', async (req, res) => {
    try {
      const orderId = String(req.params.orderId || '').trim();
      const orderAccessToken = String(req.query.token || req.headers['x-order-access-token'] || '').trim() || undefined;
      if (!orderId) {
        return res.status(400).json({ success: false, error: 'orderId is required.' });
      }

      const authUser = await deps.verifyRequestUser(req);
      const result = await getMoolreOrderStatus({
        orderId,
        orderAccessToken,
        authUser,
        adminEmails: deps.adminEmails,
      });

      return res.status(200).json(result);
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // Step 5: Dedicated Moolre webhook/callback endpoint (separate from Paystack webhook)
  router.post('/callback', handleMoolreCallback);

  return router;
}
