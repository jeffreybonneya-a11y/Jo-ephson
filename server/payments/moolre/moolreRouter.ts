import express from 'express';
import {
    FencingLockError,
    MoolreStorageUnavailableError,
    getLatestMoolreAttemptForOrder,
    getMoolrePaymentAttempt,
} from './moolreFirestore';
import { MoolrePaymentService } from './moolrePaymentService';
import { MoolreCallbackService } from './moolreCallbackService';

export interface MoolreRouterDeps {
    paymentService: MoolrePaymentService;
    callbackService: MoolreCallbackService;
    resolveOrderDocByReference: (reference: string) => Promise<{ docId: string; snap: any; data: any }>;
    verifyRequestUser: (req: express.Request) => Promise<{ uid: string; email: string; phoneNumber: string } | null>;
    isAdminEmail: (email?: string) => boolean;
    timingSafeCompareStrings: (a: string, b: string) => boolean;
    checkRateLimit: (bucketKey: string, maxRequests: number, windowMs: number) => { allowed: boolean; retryAfterSec: number };
    getClientIpKey: (req: express.Request) => string;
}

export function createMoolreRouter(deps: MoolreRouterDeps): express.Router {
    const router = express.Router();

    async function authorizeCaller(
        req: express.Request,
        orderData: any,
        providedToken?: string
    ): Promise<boolean> {
        const token = String(
            providedToken ||
                req.body?.orderAccessToken ||
                req.query?.token ||
                req.headers['x-order-token'] ||
                ''
        ).trim();

        if (
            token &&
            orderData?.orderAccessToken &&
            deps.timingSafeCompareStrings(token, String(orderData.orderAccessToken))
        ) {
            return true;
        }

        const authUser = await deps.verifyRequestUser(req);
        if (authUser?.email && deps.isAdminEmail(authUser.email)) {
            return true;
        }
        if (authUser?.uid && orderData?.userId && String(orderData.userId) === String(authUser.uid)) {
            return true;
        }
        return false;
    }

    router.post('/initialize', async (req, res) => {
        try {
            const ip = deps.getClientIpKey(req);
            const rate = deps.checkRateLimit(`moolre_init:${ip}`, 30, 60_000);
            if (!rate.allowed) {
                return res.status(429).json({
                    success: false,
                    error: `Too many payment attempts. Please wait ${rate.retryAfterSec}s and try again.`,
                });
            }

            const { orderId, orderAccessToken, channel, payerPhone, retryAfterTimeout } = req.body || {};
            const cleanOrderId = String(orderId || '').trim();
            if (!cleanOrderId) {
                return res.status(400).json({ success: false, error: 'Valid orderId is required.' });
            }

            const resolved = await deps.resolveOrderDocByReference(cleanOrderId);
            if (!resolved.data) {
                return res.status(404).json({
                    success: false,
                    error: 'Order not found. Please place the order first.',
                });
            }

            const authorized = await authorizeCaller(req, resolved.data, orderAccessToken);
            if (!authorized) {
                return res.status(403).json({
                    success: false,
                    error: 'Unauthorized to initiate payment for this order.',
                });
            }

            const out = await deps.paymentService.initializePayment({
                orderId: resolved.docId || cleanOrderId,
                channel,
                payerPhone,
                retryAfterTimeout: Boolean(retryAfterTimeout),
            });
            return res.status(out.statusCode).json(out.body);
        } catch (err: any) {
            if (err instanceof MoolreStorageUnavailableError) {
                return res.status(503).json({ success: false, error: err.message });
            }
            console.error('[Moolre Initialize Error]:', err?.message || err);
            return res.status(500).json({
                success: false,
                error: 'Could not initiate Moolre payment right now. Please try again.',
            });
        }
    });

    router.post('/verify-otp', async (req, res) => {
        try {
            const ip = deps.getClientIpKey(req);
            const rate = deps.checkRateLimit(`moolre_otp:${ip}`, 25, 60_000);
            if (!rate.allowed) {
                return res.status(429).json({
                    success: false,
                    error: `Too many OTP attempts. Please wait ${rate.retryAfterSec}s.`,
                });
            }

            const { orderId, orderAccessToken, externalref, otpcode } = req.body || {};
            const cleanRef = String(externalref || '').trim();
            const attempt = cleanRef ? await getMoolrePaymentAttempt(cleanRef) : null;
            const targetOrderId = String(orderId || attempt?.orderId || '').trim();

            if (!targetOrderId || !cleanRef) {
                return res.status(404).json({ success: false, error: 'Payment session not found.' });
            }

            const resolved = await deps.resolveOrderDocByReference(targetOrderId);
            if (!resolved.data) {
                return res.status(404).json({ success: false, error: 'Order record not found.' });
            }

            const authorized = await authorizeCaller(req, resolved.data, orderAccessToken);
            if (!authorized) {
                return res.status(403).json({ success: false, error: 'Unauthorized OTP verification request.' });
            }

            const out = await deps.paymentService.verifyOtpAndTriggerPrompt({
                orderId: resolved.docId || targetOrderId,
                externalref: cleanRef,
                otpcode,
            });
            return res.status(out.statusCode).json(out.body);
        } catch (err: any) {
            if (err instanceof MoolreStorageUnavailableError) {
                return res.status(503).json({ success: false, error: err.message });
            }
            console.error('[Moolre Verify OTP Error]:', err?.message || err);
            return res.status(500).json({ success: false, error: 'Failed to verify OTP with Moolre.' });
        }
    });

    async function handleVerifyOrStatus(req: express.Request, res: express.Response) {
        try {
            const ip = deps.getClientIpKey(req);
            const rate = deps.checkRateLimit(`moolre_status:${ip}`, 90, 60_000);
            if (!rate.allowed) {
                return res.status(429).json({
                    success: false,
                    error: `Too many status checks. Please retry in ${rate.retryAfterSec}s.`,
                });
            }

            const cleanRef = String(req.params?.externalref || req.body?.externalref || '').trim();
            const reqOrderId = String(req.body?.orderId || req.query?.orderId || '').trim();
            const token = String(
                req.body?.orderAccessToken || req.query?.token || req.headers['x-order-token'] || ''
            ).trim();

            if (!cleanRef && !reqOrderId) {
                return res.status(400).json({ success: false, error: 'orderId or externalref is required.' });
            }

            const attempt = cleanRef
                ? await getMoolrePaymentAttempt(cleanRef)
                : reqOrderId
                ? await getLatestMoolreAttemptForOrder(reqOrderId)
                : null;
            const lookupId = reqOrderId || attempt?.orderId || cleanRef;
            const resolved = await deps.resolveOrderDocByReference(lookupId);

            if (!resolved.data && !attempt) {
                return res.status(404).json({ success: false, error: 'Order or payment reference not found.' });
            }

            if (resolved.data) {
                const authorized = await authorizeCaller(req, resolved.data, token);
                if (!authorized) {
                    return res.status(403).json({ success: false, error: 'Unauthorized status check.' });
                }
            }

            const out = await deps.paymentService.verifyAndSyncPayment({
                orderId: resolved.docId || reqOrderId || attempt?.orderId,
                externalref: cleanRef || attempt?.externalref,
                source: 'status_check',
            });
            return res.status(out.statusCode).json(out.body);
        } catch (err: any) {
            if (err instanceof MoolreStorageUnavailableError) {
                return res.status(503).json({ success: false, error: err.message });
            }
            if (err instanceof FencingLockError) {
                return res.status(409).json({ success: false, error: err.message });
            }
            console.error('[Moolre Status/Verify Error]:', err?.message || err);
            return res.status(500).json({
                success: false,
                error: 'Temporary error checking Moolre payment status.',
            });
        }
    }

    router.post('/verify', handleVerifyOrStatus);
    router.post('/status', handleVerifyOrStatus);
    router.get('/status/:externalref', handleVerifyOrStatus);

    router.post('/orders/:orderId/resolve-review', async (req, res) => {
        try {
            const authUser = await deps.verifyRequestUser(req);
            if (!authUser) {
                return res.status(401).json({ success: false, error: 'Authentication required' });
            }
            if (!deps.isAdminEmail(authUser.email)) {
                return res.status(403).json({ success: false, error: 'Admin authorization required' });
            }

            const orderId = String(req.params.orderId || '').trim();
            if (!orderId || !/^[a-zA-Z0-9_-]{1,128}$/.test(orderId)) {
                return res.status(400).json({ success: false, error: 'Invalid orderId format' });
            }

            const action = req.body?.action;
            if (action !== 'accept_processing' && action !== 'mark_manual_refund') {
                return res.status(400).json({
                    success: false,
                    error: 'Invalid action. Expected "accept_processing" or "mark_manual_refund".',
                });
            }

            const note = typeof req.body?.note === 'string' ? req.body.note.trim() : undefined;
            const resolved = await deps.paymentService.resolveDeclinedOrderReview({
                orderId,
                action,
                adminEmail: authUser.email,
                note,
            });

            return res.json({
                success: true,
                orderId,
                action: resolved.action,
                order: resolved.order,
            });
        } catch (err: any) {
            if (err instanceof MoolreStorageUnavailableError) {
                return res.status(503).json({ success: false, error: err.message });
            }
            if (err instanceof FencingLockError) {
                return res.status(409).json({ success: false, error: err.message });
            }
            const status = Number(err?.httpStatus || 500);
            console.error('[Moolre Resolve Review Error]:', err?.message || err);
            return res.status(status >= 400 && status < 600 ? status : 500).json({
                success: false,
                error: err?.message || 'Failed to resolve declined order payment review.',
            });
        }
    });

    return router;
}
