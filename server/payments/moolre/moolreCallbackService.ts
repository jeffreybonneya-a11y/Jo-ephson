import express from 'express';
import { getMoolreConfig, isOfficialMoolreCallbackIp, resolveTrustedCallbackIp } from './moolreConfig';
import { parseMoolreCallbackPayload, verifyMoolreCallbackSignature } from './moolreSignature';
import {
    MoolreStorageUnavailableError,
    getMoolrePaymentAttempt,
    markMoolreCallbackEventStatus,
    recordMoolreCallbackEventBeforeProcessing,
} from './moolreFirestore';
import { MoolrePaymentService } from './moolrePaymentService';

export class MoolreCallbackService {
    constructor(private readonly paymentService: MoolrePaymentService) {}

    /**
     * Handles POST /api/payments/moolre/callback using raw unparsed Buffer body.
     *
     * Reliability & security invariants:
     * 1. When `MOOLRE_ENFORCE_CALLBACK_IP=true`, validates `resolveTrustedCallbackIp(req)` (`req.ip`
     *    derived under Express `trust proxy = 1` for Render) and never trusts arbitrary forwarded headers.
     * 2. Always enforces X-Moolre-Signature HMAC-SHA256 + replay timestamp checks.
     * 3. Durably records `moolre_callback_events/{eventId}` (`status='received'`) BEFORE confirming or returning HTTP 200.
     * 4. Synchronous confirmation waits on `order_locks/{orderId}` (<= 15s wait + Firestore tx); if lock contention or
     *    DB errors delay/fail processing past Moolre's ~20s timeout or return 500/503, the durable `'received'`/`'failed'`
     *    event remains discoverable via `listRetryableMoolreCallbackEvents()` for `reconcilePendingEvents()` and Moolre's 72h retries.
     * 5. Returns HTTP 200 idempotently for duplicate `eventId` deliveries without side-effect duplication.
     */
    async handleRawCallback(req: express.Request, res: express.Response) {
        try {
            const config = getMoolreConfig();
            const clientIp = resolveTrustedCallbackIp(req);

            if (config.enforceCallbackIp && !isOfficialMoolreCallbackIp(clientIp)) {
                console.warn(`[Moolre Callback Security Alert] Blocked non-allowlisted IP: ${clientIp || 'unknown'}`);
                return res.status(403).json({ received: false, message: 'Forbidden callback IP' });
            }

            const sigHeader = req.headers['x-moolre-signature'];
            if (!sigHeader) {
                return res.status(400).json({ received: false, message: 'Missing X-Moolre-Signature header' });
            }
            if (!config.signingSecret) {
                console.error('[Moolre Callback Error] MOOLRE_SIGNING_SECRET is not configured.');
                return res.status(503).json({ received: false, message: 'Callback signing secret not configured' });
            }

            const rawBody: Buffer | string = Buffer.isBuffer(req.body)
                ? req.body
                : Buffer.isBuffer((req as any).rawBody)
                ? (req as any).rawBody
                : typeof req.body === 'string'
                ? req.body
                : JSON.stringify(req.body || {});

            const sigCheck = verifyMoolreCallbackSignature({
                rawBody,
                signatureHeader: sigHeader,
                signingSecret: config.signingSecret,
            });
            if (!sigCheck.valid) {
                console.warn(`[Moolre Callback Security Alert] Invalid signature (${sigCheck.reason})`);
                return res.status(401).json({ received: false, message: 'Invalid callback signature' });
            }

            let payload: any;
            try {
                const rawStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
                payload = JSON.parse(rawStr);
            } catch {
                return res.status(400).json({ received: false, message: 'Invalid JSON body' });
            }

            const parsed = parseMoolreCallbackPayload(payload, req.headers as Record<string, any>);
            if (parsed.isAccountWebhook) {
                return res.status(200).json({ received: true, ignored: true, reason: 'non_collection_webhook' });
            }

            if (!parsed.externalref) {
                return res.status(400).json({ received: false, message: 'Missing data.externalref' });
            }
            if (parsed.currency !== 'GHS') {
                return res.status(400).json({ received: false, message: 'Unsupported currency' });
            }
            if (
                parsed.accountNumber &&
                config.accountNumber &&
                parsed.accountNumber !== config.accountNumber
            ) {
                return res.status(400).json({ received: false, message: 'Account number mismatch' });
            }

            // Look up durable attempt in Firestore before accepting the event
            const attempt = await getMoolrePaymentAttempt(parsed.externalref);
            if (!attempt) {
                return res.status(404).json({
                    received: false,
                    message: 'Unrecognized Moolre externalref',
                });
            }

            const eventId =
                parsed.eventId ||
                `mlr_evt_${parsed.externalref}_${parsed.transactionId || 'notx'}_${parsed.txstatus ?? 'x'}`;

            // CRITICAL: Durably persist callback event BEFORE acknowledging HTTP 200 or processing
            const { alreadyProcessed } = await recordMoolreCallbackEventBeforeProcessing({
                eventId,
                externalref: parsed.externalref,
                transactionId: parsed.transactionId,
                txstatus: parsed.txstatus,
                amount: parsed.amount,
                currency: parsed.currency,
                channel: parsed.channel,
                payer: parsed.payer,
                accountNumber: parsed.accountNumber,
            });

            if (alreadyProcessed) {
                return res.status(200).json({
                    received: true,
                    duplicate: true,
                    externalref: parsed.externalref,
                    eventId,
                });
            }

            try {
                if (parsed.txstatus === 1) {
                    const confirmRes = await this.paymentService.confirmFromGatewayData({
                        orderId: attempt.orderId,
                        externalref: parsed.externalref,
                        amountPaid: parsed.amount,
                        currency: parsed.currency,
                        transactionId: parsed.transactionId,
                        accountNumber: parsed.accountNumber,
                        channel: parsed.channel || attempt.channel,
                        payer: parsed.payer || attempt.payer,
                        paymentTimestamp: parsed.timestamp || new Date().toISOString(),
                        source: 'callback',
                        eventId,
                    });

                    if (confirmRes.ok) {
                        await markMoolreCallbackEventStatus(eventId, 'processed');
                        return res.status(200).json({
                            received: true,
                            processed: true,
                            externalref: parsed.externalref,
                            eventId,
                            paidAfterDeclined: confirmRes.paidAfterDeclined || false,
                        });
                    }

                    if (confirmRes.underpaid || confirmRes.accountMismatch) {
                        await markMoolreCallbackEventStatus(
                            eventId,
                            'processed',
                            confirmRes.error || 'Rejected due to validation mismatch'
                        );
                        return res.status(200).json({
                            received: true,
                            processed: false,
                            rejected: true,
                            reason: confirmRes.error,
                            externalref: parsed.externalref,
                        });
                    }

                    await markMoolreCallbackEventStatus(eventId, 'failed', confirmRes.error || 'Confirmation failed');
                    return res.status(confirmRes.httpStatus && confirmRes.httpStatus >= 500 ? confirmRes.httpStatus : 500).json({
                        received: true,
                        processed: false,
                        message: confirmRes.error || 'Temporary error confirming payment',
                    });
                }

                if (parsed.txstatus === 2) {
                    await this.paymentService.markAttemptFailedNonDestructive({
                        externalref: parsed.externalref,
                        reason: parsed.message || 'Moolre reported failed transaction',
                        transactionId: parsed.transactionId,
                    });
                    await markMoolreCallbackEventStatus(eventId, 'processed');
                    return res.status(200).json({
                        received: true,
                        processed: true,
                        status: 'failed',
                        externalref: parsed.externalref,
                    });
                }

                await markMoolreCallbackEventStatus(eventId, 'ignored');
                return res.status(200).json({
                    received: true,
                    ignored: true,
                    status: 'pending',
                    externalref: parsed.externalref,
                });
            } catch (procErr: any) {
                const msg = procErr?.message || 'Callback processing failure';
                await markMoolreCallbackEventStatus(eventId, 'failed', msg).catch(() => {});
                console.error('[Moolre Callback Processing Error]:', msg);
                return res.status(procErr instanceof MoolreStorageUnavailableError ? 503 : 500).json({
                    received: true,
                    processed: false,
                    message: 'Temporary error processing Moolre callback; please retry.',
                });
            }
        } catch (err: any) {
            if (err instanceof MoolreStorageUnavailableError) {
                return res.status(503).json({
                    received: false,
                    message: 'Durable storage unavailable; please retry callback.',
                });
            }
            console.error('[Moolre Callback Exception]:', err?.message || err);
            return res.status(500).json({ received: false, message: 'Internal callback error' });
        }
    }
}
