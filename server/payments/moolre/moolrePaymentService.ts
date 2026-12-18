import crypto from 'crypto';
import {
    MoolreChannel,
    MoolreConfig,
    getMoolreConfig,
    normalizeMoolreChannel,
    normalizeMoolrePayerPhone,
} from './moolreConfig';
import {
    MoolreHttpClient,
    checkMoolrePaymentStatus,
    defaultMoolreHttpClient,
    sendFinalMoolrePromptWithIdempotencyKey,
    sendInitialMoolreCollection,
    submitMoolreOtpAndTriggerPrompt,
} from './moolreClient';
import {
    ACTIVE_FULFILLMENT_STATUSES,
    FencingLockError,
    MoolrePaymentAttemptRecord,
    MoolrePermanentBusinessError,
    MoolreStorageUnavailableError,
    OrderLockLease,
    PROTECTED_PAYMENT_STATUSES,
    canRunMoolreBookingCodeStepAtomic,
    canRunMoolreReferralStepAtomic,
    confirmMoolreOrderDocsAtomic,
    getLatestMoolreAttemptForOrder,
    getMoolrePaymentAttempt,
    getMoolreTransactionRecord,
    listRetryableMoolreCallbackEvents,
    listRetryableMoolreTransactionsForSideEffects,
    markMoolreBookingCodeHandledAtomic,
    markMoolreBookingCodeNeedsRetryBestEffort,
    markMoolreCallbackEventStatus,
    markMoolreReferralHandledAtomic,
    markMoolreReferralNeedsRetryBestEffort,
    resolveMoolreDeclinedReviewAtomic,
    saveMoolrePaymentAttempt,
    updateMoolrePaymentAttempt,
} from './moolreFirestore';

export interface MoolreServiceDeps {
    getConfig?: () => MoolreConfig;
    httpClient?: MoolreHttpClient;
    resolveOrderDocByReference: (reference: string) => Promise<{ docId: string; snap: any; data: any }>;
    withOrderUpdateLock: <T>(
        orderId: string,
        fn: (lease: OrderLockLease) => Promise<T>,
        options?: { operation?: string }
    ) => Promise<T>;
    recordVerifiedPayment: (orderId: string, verifiedUpdate: Record<string, any>) => void;
    recordAdminOrderStatusInLedger: (orderId: string, statusFields: Record<string, any>) => void;
    syncPendingMoolreOrderMeta: (
        orderId: string,
        meta: {
            externalref: string;
            paymentMethod: string;
            channel: MoolreChannel;
            payer: string;
        }
    ) => Promise<void>;
    creditReferralIfEligible: (orderId: string, orderData: any) => Promise<void>;
    fulfillBookingCodePurchase: (params: {
        orderId: string;
        orderData: any;
        externalref: string;
        paymentMethod: string;
        amountPaid: number;
    }) => Promise<void>;
    isServiceStocked: (network: string) => Promise<boolean>;
    timingSafeCompareStrings: (a: string, b: string) => boolean;
}

export class MoolrePaymentService {
    constructor(private readonly deps: MoolreServiceDeps) {}

    private getConfig(): MoolreConfig {
        return this.deps.getConfig ? this.deps.getConfig() : getMoolreConfig();
    }

    private getHttpClient(): MoolreHttpClient {
        return this.deps.httpClient || defaultMoolreHttpClient;
    }

    async initializePayment(params: {
        orderId: string;
        channel?: string;
        payerPhone?: string;
        retryAfterTimeout?: boolean;
    }): Promise<{
        statusCode: number;
        body: Record<string, any>;
    }> {
        const cleanOrderId = String(params.orderId || '').trim();
        if (!cleanOrderId || !/^[a-zA-Z0-9_-]{1,128}$/.test(cleanOrderId)) {
            return {
                statusCode: 400,
                body: { success: false, error: 'Valid orderId is required.' },
            };
        }

        const resolved = await this.deps.resolveOrderDocByReference(cleanOrderId);
        if (!resolved.data) {
            return {
                statusCode: 404,
                body: { success: false, error: 'Order not found. Please place the order first.' },
            };
        }

        const orderId = resolved.docId || cleanOrderId;
        const orderData = resolved.data;
        const currentStatus = String(orderData.status || '').toLowerCase().trim();
        const currentPayStatus = String(orderData.paymentStatus || '').toLowerCase().trim();

        // Guard: Never re-charge an already paid order
        if (PROTECTED_PAYMENT_STATUSES.has(currentPayStatus) || currentStatus === 'paid' || currentStatus === 'success') {
            return {
                statusCode: 200,
                body: {
                    success: true,
                    alreadyPaid: true,
                    verified: true,
                    status: orderData.status || 'paid',
                    paymentStatus: 'success',
                    orderId,
                    externalref: orderData.moolreExternalRef || orderData.paymentReference || orderId,
                    message: 'This order is already paid and confirmed.',
                },
            };
        }

        // Guard: Never allow payment initiation on declined, cancelled, or delivered orders
        if (
            currentStatus === 'declined' ||
            currentStatus === 'cancelled' ||
            currentStatus === 'delivered' ||
            currentStatus === 'completed'
        ) {
            return {
                statusCode: 409,
                body: {
                    success: false,
                    error: `Cannot initiate payment because order status is "${orderData.status}".`,
                },
            };
        }

        const orderNetwork = String(orderData.network || '').trim();
        if (orderNetwork) {
            const stocked = await this.deps.isServiceStocked(orderNetwork);
            if (!stocked) {
                return {
                    statusCode: 400,
                    body: {
                        success: false,
                        error: `${orderNetwork} is temporarily Out of Stock. Payment was not initiated.`,
                    },
                };
            }
        }

        const channel = normalizeMoolreChannel(params.channel || orderData.network);
        if (!channel) {
            return {
                statusCode: 400,
                body: {
                    success: false,
                    error: 'Please select a valid Mobile Money network (MTN, Telecel, or AT Money).',
                },
            };
        }

        const payer = normalizeMoolrePayerPhone(params.payerPhone || orderData.phone);
        if (!payer) {
            return {
                statusCode: 400,
                body: {
                    success: false,
                    error: 'Please enter a valid 10-digit Ghana Mobile Money number (e.g., 05XXXXXXXX).',
                },
            };
        }

        const expectedAmount = Number(orderData.finalPrice ?? orderData.amount ?? 0);
        if (!Number.isFinite(expectedAmount) || expectedAmount <= 0) {
            return {
                statusCode: 400,
                body: { success: false, error: 'Order has an invalid payable amount.' },
            };
        }

        const config = this.getConfig();
        const httpClient = this.getHttpClient();

        // Check existing durable Moolre attempt for this order to prevent accidental duplicate charges
        const existingAttempt = await getLatestMoolreAttemptForOrder(orderId);
        if (existingAttempt && existingAttempt.status === 'pending' && existingAttempt.promptSent) {
            const priorStatus = await checkMoolrePaymentStatus(existingAttempt.externalref, {
                config,
                httpClient,
            });
            if (priorStatus.txstatus === 1) {
                const confirmed = await this.confirmFromGatewayData({
                    orderId,
                    externalref: existingAttempt.externalref,
                    amountPaid: priorStatus.amount,
                    currency: priorStatus.currency || 'GHS',
                    transactionId: priorStatus.transactionId,
                    accountNumber: priorStatus.accountNumber,
                    channel: priorStatus.channel || existingAttempt.channel,
                    payer: priorStatus.payer || existingAttempt.payer,
                    paymentTimestamp: priorStatus.timestamp,
                    source: 'status_check',
                    fallbackOrderData: orderData,
                });
                if (confirmed.ok) {
                    const isDeclinedReview = Boolean(confirmed.paidAfterDeclined || confirmed.orderStatus === 'declined');
                    return {
                        statusCode: 200,
                        body: {
                            success: true,
                            alreadyPaid: true,
                            verified: true,
                            paidAfterDeclined: isDeclinedReview,
                            paymentReviewRequired: isDeclinedReview,
                            ...(isDeclinedReview ? { paymentReviewStatus: 'pending_review' } : {}),
                            orderId,
                            externalref: existingAttempt.externalref,
                            status: confirmed.orderStatus,
                            paymentStatus: 'success',
                            message: isDeclinedReview
                                ? 'Payment received on a previously declined order; flagged for admin review.'
                                : 'Payment verified successfully.',
                        },
                    };
                }
            }
            // If gateway confirmed it is still pending on phone and caller didn't explicitly request a fresh attempt
            if (priorStatus.txstatus === 0 && !params.retryAfterTimeout) {
                return {
                    statusCode: 200,
                    body: {
                        success: true,
                        requiresOtp: false,
                        promptSent: true,
                        code: 'TR099',
                        status: 'pending',
                        orderId,
                        externalref: existingAttempt.externalref,
                        amount: expectedAmount,
                        channel: existingAttempt.channel,
                        payer: existingAttempt.payer,
                        environment: config.environment,
                        message: 'Payment prompt is already pending approval on your phone.',
                    },
                };
            }
        }

        const externalref = `DGN_MLR_${orderId.slice(-10)}_${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
        const now = Date.now();
        const attemptRecord: MoolrePaymentAttemptRecord = {
            externalref,
            orderId,
            expectedAmount: Number(expectedAmount.toFixed(2)),
            currency: 'GHS',
            channel,
            payer,
            status: 'initiated',
            environment: config.environment,
            otpRequired: false,
            otpVerified: false,
            promptSent: false,
            createdAtMs: now,
            updatedAtMs: now,
        };

        // Fail closed if Firestore durable storage is unavailable BEFORE calling Moolre gateway
        await saveMoolrePaymentAttempt(attemptRecord);

        const paymentMethodLabel = `Moolre (${channel})`;
        await this.deps.syncPendingMoolreOrderMeta(orderId, {
            externalref,
            paymentMethod: paymentMethodLabel,
            channel,
            payer,
        });

        // Step 1: Send initial request strictly WITHOUT Idempotency-Key (per Moolre TP14 rule)
        const initRes = await sendInitialMoolreCollection(
            {
                channel,
                payer,
                amount: expectedAmount,
                externalref,
                reference: `DataGhanaNow #${orderId.slice(-6).toUpperCase()}`,
            },
            { config, httpClient }
        );

        if (initRes.requiresOtp) {
            await updateMoolrePaymentAttempt(externalref, {
                status: 'otp_required',
                otpRequired: true,
                otpVerified: false,
                promptSent: false,
            });
            return {
                statusCode: 200,
                body: {
                    success: true,
                    requiresOtp: true,
                    promptSent: false,
                    code: initRes.code,
                    status: 'otp_required',
                    orderId,
                    externalref,
                    amount: expectedAmount,
                    channel,
                    payer,
                    environment: config.environment,
                    message: initRes.message || 'Enter the SMS OTP code sent to your Mobile Money number.',
                },
            };
        }

        if (initRes.ok && initRes.promptSent) {
            await updateMoolrePaymentAttempt(externalref, {
                status: 'pending',
                promptSent: true,
                ...(initRes.transactionId ? { transactionId: initRes.transactionId } : {}),
            });
            return {
                statusCode: 200,
                body: {
                    success: true,
                    requiresOtp: false,
                    promptSent: true,
                    code: initRes.code,
                    status: 'pending',
                    orderId,
                    externalref,
                    amount: expectedAmount,
                    channel,
                    payer,
                    environment: config.environment,
                    message: initRes.message || 'Check your phone and enter your Mobile Money PIN to approve.',
                },
            };
        }

        // Network timeout recovery on initial request: query status before assuming failure
        if (initRes.transientError) {
            const statusCheck = await checkMoolrePaymentStatus(externalref, { config, httpClient });
            if (statusCheck.txstatus === 1) {
                const confirmed = await this.confirmFromGatewayData({
                    orderId,
                    externalref,
                    amountPaid: statusCheck.amount,
                    currency: statusCheck.currency || 'GHS',
                    transactionId: statusCheck.transactionId,
                    accountNumber: statusCheck.accountNumber,
                    channel: statusCheck.channel || channel,
                    payer: statusCheck.payer || payer,
                    paymentTimestamp: statusCheck.timestamp,
                    source: 'status_check',
                    fallbackOrderData: orderData,
                });
                if (confirmed.ok) {
                    const isDeclinedReview = Boolean(confirmed.paidAfterDeclined || confirmed.orderStatus === 'declined');
                    return {
                        statusCode: 200,
                        body: {
                            success: true,
                            verified: true,
                            alreadyPaid: true,
                            paidAfterDeclined: isDeclinedReview,
                            paymentReviewRequired: isDeclinedReview,
                            ...(isDeclinedReview ? { paymentReviewStatus: 'pending_review' } : {}),
                            orderId,
                            externalref,
                            status: confirmed.orderStatus,
                            paymentStatus: 'success',
                            message: isDeclinedReview
                                ? 'Payment received on a previously declined order; flagged for admin review.'
                                : 'Payment verified successfully.',
                        },
                    };
                }
            }
            if (statusCheck.txstatus === 0) {
                await updateMoolrePaymentAttempt(externalref, {
                    status: 'pending',
                    promptSent: true,
                    ...(statusCheck.transactionId ? { transactionId: statusCheck.transactionId } : {}),
                });
                return {
                    statusCode: 200,
                    body: {
                        success: true,
                        requiresOtp: false,
                        promptSent: true,
                        status: 'pending',
                        orderId,
                        externalref,
                        amount: expectedAmount,
                        channel,
                        payer,
                        environment: config.environment,
                        message: 'Payment prompt dispatched. Approve with your Mobile Money PIN.',
                    },
                };
            }
        }

        // Non-destructive failure: mark ONLY attempt failed, leave parent order pending for Paystack fallback
        await updateMoolrePaymentAttempt(externalref, {
            status: 'failed',
            failureReason: initRes.message || 'Moolre initiation failed',
        });

        return {
            statusCode: initRes.transientError ? 503 : 400,
            body: {
                success: false,
                code: initRes.code,
                externalref,
                orderId,
                error: initRes.message || 'Could not initiate Mobile Money payment.',
            },
        };
    }

    async verifyOtpAndTriggerPrompt(params: {
        orderId?: string;
        externalref: string;
        otpcode: string;
    }): Promise<{
        statusCode: number;
        body: Record<string, any>;
    }> {
        const cleanRef = String(params.externalref || '').trim();
        const cleanOtp = String(params.otpcode || '').trim();
        if (!cleanRef || !/^[a-zA-Z0-9]{4,10}$/.test(cleanOtp)) {
            return {
                statusCode: 400,
                body: { success: false, error: 'Valid externalref and OTP code are required.' },
            };
        }

        const attempt = await getMoolrePaymentAttempt(cleanRef);
        const targetOrderId = String(params.orderId || attempt?.orderId || '').trim();
        if (!targetOrderId) {
            return {
                statusCode: 404,
                body: { success: false, error: 'Moolre payment attempt not found.' },
            };
        }

        const resolved = await this.deps.resolveOrderDocByReference(targetOrderId);
        const orderData = resolved.data;
        if (!orderData && !attempt) {
            return {
                statusCode: 404,
                body: { success: false, error: 'Order record not found.' },
            };
        }

        const existingTx = await getMoolreTransactionRecord(cleanRef);
        if (
            existingTx?.confirmationState === 'confirmed' ||
            PROTECTED_PAYMENT_STATUSES.has(String(orderData?.paymentStatus || '').toLowerCase())
        ) {
            const currentStatusLower = String(orderData?.status || '').toLowerCase().trim();
            const currentFulfillLower = String(orderData?.fulfillmentStatus || orderData?.adminStatus || '').toLowerCase().trim();
            const isDeclinedState = currentStatusLower === 'declined' || currentFulfillLower === 'declined';
            const paidAfterDeclined = Boolean(existingTx?.paidAfterDeclined || orderData?.paidAfterDeclined || isDeclinedState);
            const existingReviewStatus = String(orderData?.paymentReviewStatus || '').trim();
            const paymentReviewStatus = existingReviewStatus || (paidAfterDeclined ? 'pending_review' : undefined);
            const paymentReviewRequired = Boolean(
                orderData?.paymentReviewRequired ?? (paidAfterDeclined && !existingReviewStatus.startsWith('resolved_'))
            );
            return {
                statusCode: 200,
                body: {
                    success: true,
                    verified: true,
                    alreadyPaid: true,
                    paidAfterDeclined,
                    paymentReviewRequired,
                    ...(paymentReviewStatus ? { paymentReviewStatus } : {}),
                    orderId: targetOrderId,
                    externalref: cleanRef,
                    status: orderData?.status || (paidAfterDeclined ? 'declined' : 'paid'),
                    paymentStatus: 'success',
                    message: paidAfterDeclined
                        ? 'Payment was received on a previously declined order and flagged for admin review.'
                        : 'Payment already confirmed.',
                },
            };
        }

        const expectedAmount = Number(attempt?.expectedAmount ?? orderData?.finalPrice ?? orderData?.amount ?? 0);
        const channel = attempt?.channel || normalizeMoolreChannel(orderData?.network) || 'MTN';
        const payer = attempt?.payer || normalizeMoolrePayerPhone(orderData?.phone);
        if (!payer || !Number.isFinite(expectedAmount) || expectedAmount <= 0) {
            return {
                statusCode: 400,
                body: { success: false, error: 'Incomplete Moolre payment session details.' },
            };
        }

        const config = this.getConfig();
        const httpClient = this.getHttpClient();
        const reqInput = {
            channel,
            payer,
            amount: expectedAmount,
            externalref: cleanRef,
            reference: `DataGhanaNow #${targetOrderId.slice(-6).toUpperCase()}`,
        };

        // If OTP was ALREADY verified earlier (TP17 succeeded, timeout happened on final prompt),
        // check status or retry final prompt using Idempotency-Key === cleanRef instead of re-sending OTP!
        let result;
        if (attempt?.otpVerified) {
            const existingStatus = await checkMoolrePaymentStatus(cleanRef, { config, httpClient });
            if (existingStatus.txstatus === 1) {
                const confirmed = await this.confirmFromGatewayData({
                    orderId: targetOrderId,
                    externalref: cleanRef,
                    amountPaid: existingStatus.amount,
                    currency: existingStatus.currency || 'GHS',
                    transactionId: existingStatus.transactionId,
                    accountNumber: existingStatus.accountNumber,
                    channel: existingStatus.channel || channel,
                    payer: existingStatus.payer || payer,
                    paymentTimestamp: existingStatus.timestamp,
                    source: 'status_check',
                    fallbackOrderData: orderData,
                });
                const isDeclinedReview = Boolean(confirmed.paidAfterDeclined || confirmed.orderStatus === 'declined');
                return {
                    statusCode: 200,
                    body: {
                        success: true,
                        verified: true,
                        alreadyPaid: true,
                        paidAfterDeclined: isDeclinedReview,
                        paymentReviewRequired: isDeclinedReview,
                        ...(isDeclinedReview ? { paymentReviewStatus: 'pending_review' } : {}),
                        orderId: targetOrderId,
                        externalref: cleanRef,
                        status: confirmed.orderStatus || (isDeclinedReview ? 'declined' : 'paid'),
                        paymentStatus: 'success',
                        message: isDeclinedReview
                            ? 'Payment was received on a previously declined order and flagged for admin review.'
                            : 'Payment already completed.',
                    },
                };
            }
            if (existingStatus.txstatus === 0) {
                return {
                    statusCode: 200,
                    body: {
                        success: true,
                        otpVerified: true,
                        promptSent: true,
                        status: 'pending',
                        code: 'TR099',
                        orderId: targetOrderId,
                        externalref: cleanRef,
                        idempotencyKey: cleanRef,
                        message: 'Mobile Money prompt already active on your phone.',
                    },
                };
            }
            result = await sendFinalMoolrePromptWithIdempotencyKey(reqInput, { config, httpClient });
        } else {
            // Exact sequence: Submit same payload + otpcode (no Idempotency-Key) -> on TP17, resubmit without otpcode WITH Idempotency-Key === externalref
            result = await submitMoolreOtpAndTriggerPrompt(
                { ...reqInput, otpcode: cleanOtp },
                { config, httpClient }
            );
        }

        // Network timeout recovery after TP17: check status of externalref; if not found, retry once with same Idempotency-Key === cleanRef
        if (!result.ok && result.otpVerified && result.transientError) {
            const statusCheck = await checkMoolrePaymentStatus(cleanRef, { config, httpClient });
            if (statusCheck.txstatus === 1) {
                const confirmed = await this.confirmFromGatewayData({
                    orderId: targetOrderId,
                    externalref: cleanRef,
                    amountPaid: statusCheck.amount,
                    currency: statusCheck.currency || 'GHS',
                    transactionId: statusCheck.transactionId,
                    accountNumber: statusCheck.accountNumber,
                    channel: statusCheck.channel || channel,
                    payer: statusCheck.payer || payer,
                    paymentTimestamp: statusCheck.timestamp,
                    source: 'status_check',
                    fallbackOrderData: orderData,
                });
                if (confirmed.ok) {
                    const isDeclinedReview = Boolean(confirmed.paidAfterDeclined || confirmed.orderStatus === 'declined');
                    return {
                        statusCode: 200,
                        body: {
                            success: true,
                            verified: true,
                            otpVerified: true,
                            paidAfterDeclined: isDeclinedReview,
                            paymentReviewRequired: isDeclinedReview,
                            ...(isDeclinedReview ? { paymentReviewStatus: 'pending_review' } : {}),
                            orderId: targetOrderId,
                            externalref: cleanRef,
                            status: confirmed.orderStatus,
                            paymentStatus: 'success',
                            message: isDeclinedReview
                                ? 'Payment was received on a previously declined order and flagged for admin review.'
                                : 'Payment verified successfully.',
                        },
                    };
                }
            } else if (statusCheck.txstatus === 0) {
                await updateMoolrePaymentAttempt(cleanRef, {
                    otpRequired: false,
                    otpVerified: true,
                    promptSent: true,
                    idempotencyKey: cleanRef,
                    status: 'pending',
                });
                return {
                    statusCode: 200,
                    body: {
                        success: true,
                        otpVerified: true,
                        promptSent: true,
                        code: 'TR099',
                        status: 'pending',
                        orderId: targetOrderId,
                        externalref: cleanRef,
                        idempotencyKey: cleanRef,
                        message: 'Phone verified! Approve the Mobile Money prompt on your phone.',
                    },
                };
            } else if (statusCheck.gatewayNotFound || statusCheck.txstatus === 3) {
                result = await sendFinalMoolrePromptWithIdempotencyKey(reqInput, { config, httpClient });
            }
        }

        if (result.ok && result.promptSent) {
            await updateMoolrePaymentAttempt(cleanRef, {
                otpRequired: false,
                otpVerified: true,
                promptSent: true,
                idempotencyKey: cleanRef,
                status: 'pending',
                ...(result.transactionId ? { transactionId: result.transactionId } : {}),
            });
            return {
                statusCode: 200,
                body: {
                    success: true,
                    otpVerified: true,
                    promptSent: true,
                    code: result.code,
                    status: 'pending',
                    orderId: targetOrderId,
                    externalref: cleanRef,
                    idempotencyKey: cleanRef,
                    message: result.message || 'OTP verified! Check your phone and enter your PIN to pay.',
                },
            };
        }

        if (result.otpVerified) {
            await updateMoolrePaymentAttempt(cleanRef, {
                otpVerified: true,
                idempotencyKey: cleanRef,
            });
        }

        return {
            statusCode: result.transientError ? 503 : 400,
            body: {
                success: false,
                code: result.code,
                otpVerified: result.otpVerified,
                requiresOtp: result.requiresOtp,
                externalref: cleanRef,
                orderId: targetOrderId,
                error: result.message || 'Invalid OTP code or verification failed.',
            },
        };
    }

    async verifyAndSyncPayment(params: {
        orderId?: string;
        externalref?: string;
        source?: 'status_check' | 'admin_sync';
    }): Promise<{
        statusCode: number;
        body: Record<string, any>;
    }> {
        const cleanRef = String(params.externalref || '').trim();
        let cleanOrderId = String(params.orderId || '').trim();
        const attempt = cleanRef
            ? await getMoolrePaymentAttempt(cleanRef)
            : cleanOrderId
            ? await getLatestMoolreAttemptForOrder(cleanOrderId)
            : null;

        if (!cleanOrderId && attempt?.orderId) {
            cleanOrderId = attempt.orderId;
        }

        const resolved = cleanOrderId
            ? await this.deps.resolveOrderDocByReference(cleanOrderId)
            : cleanRef
            ? await this.deps.resolveOrderDocByReference(cleanRef)
            : { docId: '', snap: null, data: null };

        const targetOrderId = resolved.docId || cleanOrderId;
        const orderData = resolved.data;
        const activeRef =
            cleanRef ||
            attempt?.externalref ||
            String(orderData?.moolreExternalRef || orderData?.externalReference || orderData?.paymentReference || '').trim();

        if (!activeRef) {
            return {
                statusCode: 400,
                body: { success: false, error: 'No Moolre payment reference found for this order.' },
            };
        }

        // Fast-path: already durably confirmed in Firestore
        const existingTx = await getMoolreTransactionRecord(activeRef);
        if (
            existingTx?.confirmationState === 'confirmed' ||
            (orderData && PROTECTED_PAYMENT_STATUSES.has(String(orderData.paymentStatus || '').toLowerCase()) && orderData.moolreConfirmed)
        ) {
            return {
                statusCode: 200,
                body: {
                    success: true,
                    verified: true,
                    paidAfterDeclined: Boolean(existingTx?.paidAfterDeclined || orderData?.paidAfterDeclined),
                    paymentReviewRequired: Boolean(orderData?.paymentReviewRequired),
                    status: orderData?.status || 'paid',
                    paymentStatus: 'success',
                    orderId: targetOrderId,
                    externalref: activeRef,
                    paymentMethod: orderData?.paymentMethod || `Moolre (${attempt?.channel || 'MoMo'})`,
                    amountPaid: Number(orderData?.amountPaid ?? existingTx?.amountPaid ?? attempt?.expectedAmount ?? 0),
                    txstatus: 1,
                    message:
                        orderData?.paidAfterDeclined || existingTx?.paidAfterDeclined
                            ? 'Payment received on a previously declined order; flagged for admin review.'
                            : 'Payment verified successfully.',
                },
            };
        }

        const config = this.getConfig();
        const httpClient = this.getHttpClient();
        const gatewayStatus = await checkMoolrePaymentStatus(activeRef, { config, httpClient });

        if (gatewayStatus.txstatus === 1) {
            const confirmRes = await this.confirmFromGatewayData({
                orderId: targetOrderId,
                externalref: activeRef,
                amountPaid: gatewayStatus.amount,
                currency: gatewayStatus.currency || 'GHS',
                transactionId: gatewayStatus.transactionId,
                accountNumber: gatewayStatus.accountNumber,
                channel: gatewayStatus.channel || attempt?.channel,
                payer: gatewayStatus.payer || attempt?.payer,
                paymentTimestamp: gatewayStatus.timestamp,
                source: params.source || 'status_check',
                fallbackOrderData: orderData,
            });

            if (confirmRes.underpaid) {
                return {
                    statusCode: 400,
                    body: {
                        success: false,
                        verified: false,
                        status: 'underpaid',
                        orderId: targetOrderId,
                        externalref: activeRef,
                        error: confirmRes.error || 'Amount paid is less than order total.',
                    },
                };
            }

            if (!confirmRes.ok) {
                return {
                    statusCode: confirmRes.httpStatus || 400,
                    body: {
                        success: false,
                        verified: false,
                        orderId: targetOrderId,
                        externalref: activeRef,
                        error: confirmRes.error || 'Could not confirm Moolre payment.',
                    },
                };
            }

            return {
                statusCode: 200,
                body: {
                    success: true,
                    verified: true,
                    paidAfterDeclined: confirmRes.paidAfterDeclined,
                    paymentReviewRequired: confirmRes.paidAfterDeclined,
                    status: confirmRes.orderStatus,
                    paymentStatus: 'success',
                    orderId: targetOrderId,
                    externalref: activeRef,
                    paymentMethod: confirmRes.paymentMethod,
                    amountPaid: confirmRes.amountPaid,
                    txstatus: 1,
                    message: confirmRes.paidAfterDeclined
                        ? 'Payment received, but this order was already declined by admin and is awaiting review.'
                        : 'Payment verified successfully!',
                },
            };
        }

        if (gatewayStatus.txstatus === 2) {
            // Non-destructive: update ONLY Moolre attempt record so customer can retry or switch to Paystack
            await updateMoolrePaymentAttempt(activeRef, {
                status: 'failed',
                failureReason: gatewayStatus.message || 'Mobile Money payment failed or declined.',
                ...(gatewayStatus.transactionId ? { transactionId: gatewayStatus.transactionId } : {}),
            });
            return {
                statusCode: 200,
                body: {
                    success: true,
                    verified: false,
                    status: 'failed',
                    txstatus: 2,
                    orderId: targetOrderId,
                    externalref: activeRef,
                    error: gatewayStatus.message || 'Mobile Money payment failed or was declined.',
                },
            };
        }

        return {
            statusCode: gatewayStatus.transientError ? 503 : 200,
            body: {
                success: !gatewayStatus.transientError,
                verified: false,
                status: 'pending',
                txstatus: gatewayStatus.txstatus ?? 0,
                orderId: targetOrderId,
                externalref: activeRef,
                message: gatewayStatus.transientError
                    ? 'Temporary error checking Moolre status; please retry shortly.'
                    : gatewayStatus.message || 'Awaiting Mobile Money PIN approval on phone.',
            },
        };
    }

    async confirmFromGatewayData(params: {
        orderId: string;
        externalref: string;
        amountPaid?: number | null;
        currency?: string;
        transactionId?: string;
        accountNumber?: string;
        channel?: string;
        payer?: string;
        paymentTimestamp?: string;
        source: 'callback' | 'status_check' | 'admin_sync' | 'reconcile';
        eventId?: string;
        fallbackOrderData?: Record<string, any> | null;
    }): Promise<{
        ok: boolean;
        alreadyConfirmed?: boolean;
        paidAfterDeclined?: boolean;
        underpaid?: boolean;
        accountMismatch?: boolean;
        orderStatus?: string;
        paymentStatus?: string;
        paymentMethod?: string;
        amountPaid?: number;
        httpStatus?: number;
        error?: string;
    }> {
        const config = this.getConfig();
        const currency = String(params.currency || 'GHS').trim().toUpperCase() || 'GHS';
        if (currency !== 'GHS') {
            return { ok: false, httpStatus: 400, error: `Unsupported currency: ${currency}` };
        }

        if (
            params.accountNumber &&
            config.accountNumber &&
            String(params.accountNumber).trim() !== String(config.accountNumber).trim()
        ) {
            return {
                ok: false,
                accountMismatch: true,
                httpStatus: 400,
                error: 'Moolre accountnumber mismatch.',
            };
        }

        const attempt = await getMoolrePaymentAttempt(params.externalref);
        const resolved = await this.deps.resolveOrderDocByReference(params.orderId || attempt?.orderId || '');
        const targetId = resolved.docId || attempt?.orderId || params.orderId;
        const baseOrderData = resolved.data || params.fallbackOrderData || null;

        if (!targetId || (!baseOrderData && !attempt)) {
            return { ok: false, httpStatus: 404, error: `Unrecognized order/reference: ${params.externalref}` };
        }

        const expectedAmount = Number(
            attempt?.expectedAmount ?? baseOrderData?.finalPrice ?? baseOrderData?.amount ?? 0
        );
        const amountPaid =
            params.amountPaid != null && Number.isFinite(Number(params.amountPaid))
                ? Number(params.amountPaid)
                : expectedAmount;

        if (expectedAmount > 0 && Math.round(amountPaid * 100) < Math.round(expectedAmount * 100) - 1) {
            await updateMoolrePaymentAttempt(params.externalref, {
                status: 'underpaid',
                amountPaid,
                failureReason: `Underpayment: paid ${amountPaid} GHS, expected ${expectedAmount} GHS`,
            });
            return {
                ok: false,
                underpaid: true,
                httpStatus: 400,
                error: `Amount paid (${amountPaid} GHS) is below expected order amount (${expectedAmount} GHS).`,
            };
        }

        const channelLabel = normalizeMoolreChannel(params.channel || attempt?.channel) || attempt?.channel || 'MoMo';
        const resolvedPaymentMethod = `Moolre (${channelLabel})`;
        const paymentTimestamp = params.paymentTimestamp || new Date().toISOString();

        // Execute inside distributed fenced order lock (`withOrderUpdateLock` -> `order_locks/{targetId}`)
        return this.deps.withOrderUpdateLock(
            targetId,
            async (lease) => {
                lease.assertValid();
                const txResult = await confirmMoolreOrderDocsAtomic({
                    orderId: targetId,
                    externalref: params.externalref,
                    transactionId: params.transactionId,
                    amountPaid,
                    expectedAmount,
                    currency: 'GHS',
                    channel: channelLabel,
                    payer: params.payer || attempt?.payer || baseOrderData?.phone || '',
                    paymentMethodLabel: resolvedPaymentMethod,
                    paymentTimestamp,
                    source: params.source,
                    eventId: params.eventId,
                    fallbackOrderData: baseOrderData,
                    lease,
                });

                // Keep in-memory verified payment cache synchronized (non-authoritative)
                this.deps.recordVerifiedPayment(targetId, {
                    orderId: targetId,
                    status: txResult.orderStatus,
                    paymentStatus: 'success',
                    payment_provider: 'moolre',
                    paymentMethod: txResult.paymentMethod,
                    paymentReference: params.externalref,
                    externalReference: params.externalref,
                    moolreExternalRef: params.externalref,
                    ...(params.transactionId ? { moolreTransactionId: params.transactionId } : {}),
                    amountPaid: txResult.amountPaid,
                    paymentTimestamp,
                    verifiedByBackend: true,
                    moolreConfirmed: true,
                    ...(txResult.paidAfterDeclined
                        ? {
                              paidAfterDeclined: true,
                              paymentReviewRequired: true,
                              paymentReviewStatus: 'pending_review',
                              paymentReviewReason: 'paid_after_declined',
                          }
                        : {}),
                });

                // Run referral and booking code fulfillment ONLY once and ONLY if order was NOT declined.
                // Mark handled ONLY AFTER the operation succeeds (or permanently skips on a business rule);
                // rethrow retryable infrastructure failures so callbacks & reconciliation can retry them safely.
                if (!txResult.paidAfterDeclined && txResult.orderData) {
                    if (txResult.orderData.referredBy && txResult.orderData.userId) {
                        lease.assertValid();
                        const shouldRunReferral = await canRunMoolreReferralStepAtomic(
                            targetId,
                            params.externalref,
                            lease
                        );
                        if (shouldRunReferral) {
                            try {
                                await this.deps.creditReferralIfEligible(targetId, txResult.orderData);
                                lease.assertValid();
                                await markMoolreReferralHandledAtomic(targetId, params.externalref, lease);
                            } catch (refErr: any) {
                                if (refErr instanceof MoolrePermanentBusinessError) {
                                    console.warn(
                                        `[Moolre Referral] Permanent business skip for ${targetId}:`,
                                        refErr.message
                                    );
                                    lease.assertValid();
                                    await markMoolreReferralHandledAtomic(targetId, params.externalref, lease);
                                } else {
                                    await markMoolreReferralNeedsRetryBestEffort(
                                        params.externalref,
                                        refErr?.message || 'Retryable referral failure'
                                    );
                                    throw refErr;
                                }
                            }
                        }
                    }

                    if (txResult.orderData.serviceType === 'booking_code' || txResult.orderData.bookingCodeId) {
                        lease.assertValid();
                        const shouldRunBc = await canRunMoolreBookingCodeStepAtomic(
                            targetId,
                            params.externalref,
                            lease
                        );
                        if (shouldRunBc) {
                            try {
                                await this.deps.fulfillBookingCodePurchase({
                                    orderId: targetId,
                                    orderData: txResult.orderData,
                                    externalref: params.externalref,
                                    paymentMethod: resolvedPaymentMethod,
                                    amountPaid: txResult.amountPaid,
                                });
                                lease.assertValid();
                                await markMoolreBookingCodeHandledAtomic(targetId, params.externalref, lease);
                            } catch (bcErr: any) {
                                if (bcErr instanceof MoolrePermanentBusinessError) {
                                    console.warn(
                                        `[Moolre Booking Code] Permanent business skip for ${targetId}:`,
                                        bcErr.message
                                    );
                                    lease.assertValid();
                                    await markMoolreBookingCodeHandledAtomic(targetId, params.externalref, lease);
                                } else {
                                    await markMoolreBookingCodeNeedsRetryBestEffort(
                                        params.externalref,
                                        bcErr?.message || 'Retryable booking-code failure'
                                    );
                                    throw bcErr;
                                }
                            }
                        }
                    }
                }

                return {
                    ok: true,
                    alreadyConfirmed: txResult.outcome === 'already_confirmed',
                    paidAfterDeclined: txResult.paidAfterDeclined,
                    orderStatus: txResult.orderStatus,
                    paymentStatus: 'success',
                    paymentMethod: txResult.paymentMethod,
                    amountPaid: txResult.amountPaid,
                };
            },
            { operation: 'moolre_confirm' }
        );
    }

    async markAttemptFailedNonDestructive(params: {
        externalref: string;
        reason: string;
        transactionId?: string;
    }) {
        const attempt = await getMoolrePaymentAttempt(params.externalref);
        if (!attempt) return;
        if (attempt.status === 'success') return;
        await updateMoolrePaymentAttempt(params.externalref, {
            status: 'failed',
            failureReason: params.reason,
            ...(params.transactionId ? { transactionId: params.transactionId } : {}),
        });
    }

    async resolveDeclinedOrderReview(params: {
        orderId: string;
        action: 'accept_processing' | 'mark_manual_refund';
        adminEmail: string;
        note?: string;
    }) {
        return this.deps.withOrderUpdateLock(
            params.orderId,
            async (lease) => {
                const res = await resolveMoolreDeclinedReviewAtomic({
                    orderId: params.orderId,
                    action: params.action,
                    adminEmail: params.adminEmail,
                    note: params.note,
                    lease,
                });
                this.deps.recordAdminOrderStatusInLedger(params.orderId, {
                    status: res.order.status,
                    ...(res.order.fulfillmentStatus ? { fulfillmentStatus: res.order.fulfillmentStatus } : {}),
                    ...(res.order.adminStatus ? { adminStatus: res.order.adminStatus } : {}),
                    ...(res.order.fulfillmentUpdatedAtMs != null
                        ? { fulfillmentUpdatedAtMs: res.order.fulfillmentUpdatedAtMs }
                        : {}),
                    paymentReviewRequired: false,
                    paymentReviewStatus: res.order.paymentReviewStatus,
                });
                return res;
            },
            { operation: 'moolre_resolve_review' }
        );
    }

    async reconcilePendingEvents(): Promise<{ processed: number; failed: number }> {
        let processed = 0;
        let failed = 0;
        const reconciledRefs = new Set<string>();
        const events = await listRetryableMoolreCallbackEvents(25);
        for (const evt of events) {
            try {
                if (evt.txstatus === 1 && evt.externalref) {
                    reconciledRefs.add(evt.externalref);
                    const attempt = await getMoolrePaymentAttempt(evt.externalref);
                    if (!attempt) {
                        await markMoolreCallbackEventStatus(evt.eventId, 'failed', 'Attempt record not found during reconcile');
                        failed++;
                        continue;
                    }
                    const res = await this.confirmFromGatewayData({
                        orderId: attempt.orderId,
                        externalref: evt.externalref,
                        amountPaid: evt.amount,
                        currency: evt.currency || 'GHS',
                        transactionId: evt.transactionId,
                        accountNumber: evt.accountNumber,
                        channel: evt.channel,
                        payer: evt.payer,
                        source: 'reconcile',
                        eventId: evt.eventId,
                    });
                    if (res.ok || res.underpaid || res.accountMismatch) {
                        await markMoolreCallbackEventStatus(evt.eventId, 'processed');
                        processed++;
                    } else {
                        await markMoolreCallbackEventStatus(evt.eventId, 'failed', res.error || 'Confirm rejected');
                        failed++;
                    }
                } else if (evt.txstatus === 2 && evt.externalref) {
                    await this.markAttemptFailedNonDestructive({
                        externalref: evt.externalref,
                        reason: 'Moolre reported failed payment during reconciliation',
                        transactionId: evt.transactionId,
                    });
                    await markMoolreCallbackEventStatus(evt.eventId, 'processed');
                    processed++;
                } else {
                    await markMoolreCallbackEventStatus(evt.eventId, 'ignored');
                    processed++;
                }
            } catch (err: any) {
                if (err instanceof MoolreStorageUnavailableError) {
                    throw err;
                }
                await markMoolreCallbackEventStatus(evt.eventId, 'failed', err?.message || 'Reconcile exception').catch(
                    () => {}
                );
                failed++;
            }
        }

        const pendingSideEffectTxs = await listRetryableMoolreTransactionsForSideEffects(25);
        for (const txRow of pendingSideEffectTxs) {
            const ext = String(txRow.externalref || '').trim();
            const orderId = String(txRow.orderId || '').trim();
            if (!ext || !orderId || reconciledRefs.has(ext)) continue;
            try {
                const res = await this.confirmFromGatewayData({
                    orderId,
                    externalref: ext,
                    amountPaid: txRow.amountPaid,
                    currency: txRow.currency || 'GHS',
                    transactionId: txRow.transactionId,
                    channel: txRow.channel,
                    payer: txRow.payer,
                    source: 'reconcile',
                    eventId: txRow.eventId || undefined,
                });
                if (res.ok) {
                    processed++;
                } else {
                    failed++;
                }
            } catch (err: any) {
                if (err instanceof MoolreStorageUnavailableError) {
                    throw err;
                }
                failed++;
            }
        }

        return { processed, failed };
    }
}

export function isTransientOrLockError(err: any): boolean {
    return (
        err instanceof MoolreStorageUnavailableError ||
        err instanceof FencingLockError ||
        Number(err?.httpStatus || 0) >= 500
    );
}
