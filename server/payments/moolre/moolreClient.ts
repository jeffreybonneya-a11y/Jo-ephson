import axios from 'axios';
import {
    MoolreChannel,
    MoolreConfig,
    MoolreNormalizedTxStatus,
    getMoolreConfig,
    getMoolreReadiness,
} from './moolreConfig';
import { normalizeMoolreTxStatus } from './moolreSignature';

export interface MoolreHttpClient {
    post: (url: string, data?: any, config?: any) => Promise<{ status: number; data: any }>;
}

export const defaultMoolreHttpClient: MoolreHttpClient = {
    post: (url: string, data?: any, config?: any) => axios.post(url, data, config),
};

export interface MoolreCollectionRequestInput {
    channel: MoolreChannel;
    payer: string;
    amount: number;
    externalref: string;
    reference?: string;
}

export interface MoolreCollectionResult {
    ok: boolean;
    requiresOtp: boolean;
    otpVerified: boolean;
    promptSent: boolean;
    status: 'otp_required' | 'pending' | 'failed';
    code: string;
    message: string;
    transactionId?: string;
    externalref: string;
    usedIdempotencyKey: boolean;
    idempotencyKey?: string;
    httpStatus?: number;
    transientError?: boolean;
    rawResponse?: any;
}

function classifyHttpError(err: any) {
    const httpStatus = err?.response?.status;
    const errData = err?.response?.data || {};
    const code = String(errData?.code || '').trim().toUpperCase();
    const message =
        errData?.message ||
        err?.message ||
        'Failed to communicate with Moolre payment gateway';
    const transientError =
        !err?.response ||
        err?.code === 'ECONNABORTED' ||
        err?.code === 'ETIMEDOUT' ||
        err?.code === 'ECONNRESET' ||
        err?.code === 'ENOTFOUND' ||
        httpStatus === 408 ||
        httpStatus === 429 ||
        (typeof httpStatus === 'number' && httpStatus >= 500);

    return {
        httpStatus,
        errData,
        code: code || (transientError ? 'MOOLRE_GATEWAY_TRANSIENT' : 'MOOLRE_HTTP_ERROR'),
        message: String(message),
        transientError,
    };
}

function buildBasePaymentPayload(input: MoolreCollectionRequestInput, config: MoolreConfig): Record<string, any> {
    const amountNum = Number(input.amount);
    const body: Record<string, any> = {
        type: 1,
        channel: input.channel,
        currency: 'GHS',
        payer: input.payer,
        amount: amountNum.toFixed(2),
        externalref: input.externalref,
        accountnumber: config.accountNumber,
    };
    if (input.reference) {
        body.reference = String(input.reference).slice(0, 120);
    }
    return body;
}

/**
 * Step 1: Initial collection request WITHOUT Idempotency-Key header.
 * Per Moolre docs, Idempotency-Key must NOT be sent on the initial request that may return TP14.
 * Outcomes:
 * - TP14: SMS OTP required -> customer submits otpcode keeping the exact same externalref.
 * - TR099 (or status=1): Payment prompt sent immediately -> status stays pending until confirmed.
 */
export async function sendInitialMoolreCollection(
    input: MoolreCollectionRequestInput,
    options?: {
        config?: MoolreConfig;
        httpClient?: MoolreHttpClient;
    }
): Promise<MoolreCollectionResult> {
    const config = options?.config || getMoolreConfig();
    const httpClient = options?.httpClient || defaultMoolreHttpClient;

    const readiness = getMoolreReadiness(config);
    if (!readiness.collectionConfigured) {
        return {
            ok: false,
            requiresOtp: false,
            otpVerified: false,
            promptSent: false,
            status: 'failed',
            code: 'MOOLRE_NOT_CONFIGURED',
            message: `Moolre configuration incomplete on server (missing ${readiness.missingForCollection.join(', ')})`,
            externalref: input.externalref,
            usedIdempotencyKey: false,
            httpStatus: 503,
            transientError: true,
        };
    }

    const amountNum = Number(input.amount);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
        return {
            ok: false,
            requiresOtp: false,
            otpVerified: false,
            promptSent: false,
            status: 'failed',
            code: 'INVALID_AMOUNT',
            message: 'Payment amount must be greater than zero',
            externalref: input.externalref,
            usedIdempotencyKey: false,
            httpStatus: 400,
        };
    }

    const endpoint = `${config.baseUrl}/open/transact/payment`;
    const body = buildBasePaymentPayload(input, config);

    try {
        // Strictly omit Idempotency-Key on initial request that may return TP14
        const resp = await httpClient.post(endpoint, body, {
            headers: {
                'Content-Type': 'application/json',
                'X-API-USER': config.apiUser,
                'X-API-PUBKEY': config.publicKey,
            },
            timeout: 20000,
        });

        const resData = resp?.data || {};
        const code = String(resData.code || '').trim().toUpperCase();
        const message = String(resData.message || '').trim() || 'Moolre response received';
        const gatewayStatus = Number(resData.status);

        if (code === 'TP14') {
            return {
                ok: true,
                requiresOtp: true,
                otpVerified: false,
                promptSent: false,
                status: 'otp_required',
                code,
                message,
                externalref: input.externalref,
                usedIdempotencyKey: false,
                httpStatus: resp.status,
                rawResponse: resData,
            };
        }

        if (code === 'TR099' || gatewayStatus === 1) {
            return {
                ok: true,
                requiresOtp: false,
                otpVerified: false,
                promptSent: true,
                status: 'pending',
                code: code || 'TR099',
                message,
                transactionId: resData.data ? String(resData.data) : undefined,
                externalref: input.externalref,
                usedIdempotencyKey: false,
                httpStatus: resp.status,
                rawResponse: resData,
            };
        }

        return {
            ok: false,
            requiresOtp: false,
            otpVerified: false,
            promptSent: false,
            status: 'failed',
            code: code || 'MOOLRE_INITIATE_FAILED',
            message,
            externalref: input.externalref,
            usedIdempotencyKey: false,
            httpStatus: resp.status,
            rawResponse: resData,
        };
    } catch (err: any) {
        const classified = classifyHttpError(err);
        return {
            ok: false,
            requiresOtp: false,
            otpVerified: false,
            promptSent: false,
            status: 'failed',
            code: classified.code,
            message: classified.message,
            externalref: input.externalref,
            usedIdempotencyKey: false,
            httpStatus: classified.httpStatus,
            transientError: classified.transientError,
            rawResponse: classified.errData,
        };
    }
}

/**
 * Step 2 & Step 3: Submit OTP and trigger final prompt with Idempotency-Key === externalref.
 * Exact documented sequence:
 * 1) Submit the same request payload with `otpcode` (NO Idempotency-Key header).
 * 2) When Moolre returns `TP17`, resubmit the original request WITHOUT `otpcode`,
 *    keeping the exact same `externalref`, and ONLY on this final request include
 *    `Idempotency-Key: input.externalref`.
 * 3) Handle `TR099` as pending and await payment confirmation.
 */
export async function submitMoolreOtpAndTriggerPrompt(
    input: MoolreCollectionRequestInput & { otpcode: string },
    options?: {
        config?: MoolreConfig;
        httpClient?: MoolreHttpClient;
    }
): Promise<MoolreCollectionResult> {
    const config = options?.config || getMoolreConfig();
    const httpClient = options?.httpClient || defaultMoolreHttpClient;

    const readiness = getMoolreReadiness(config);
    if (!readiness.collectionConfigured) {
        return {
            ok: false,
            requiresOtp: false,
            otpVerified: false,
            promptSent: false,
            status: 'failed',
            code: 'MOOLRE_NOT_CONFIGURED',
            message: `Moolre configuration incomplete on server (missing ${readiness.missingForCollection.join(', ')})`,
            externalref: input.externalref,
            usedIdempotencyKey: false,
            httpStatus: 503,
            transientError: true,
        };
    }

    const endpoint = `${config.baseUrl}/open/transact/payment`;
    const baseBody = buildBasePaymentPayload(input, config);
    const otpBody = {
        ...baseBody,
        otpcode: String(input.otpcode || '').trim(),
    };

    try {
        // Step 2: Submit with otpcode, strictly WITHOUT Idempotency-Key
        const otpResp = await httpClient.post(endpoint, otpBody, {
            headers: {
                'Content-Type': 'application/json',
                'X-API-USER': config.apiUser,
                'X-API-PUBKEY': config.publicKey,
            },
            timeout: 20000,
        });

        const otpData = otpResp?.data || {};
        const otpCode = String(otpData.code || '').trim().toUpperCase();
        const otpMessage = String(otpData.message || '').trim() || 'Moolre OTP response received';

        if (otpCode === 'TP14') {
            return {
                ok: true,
                requiresOtp: true,
                otpVerified: false,
                promptSent: false,
                status: 'otp_required',
                code: otpCode,
                message: otpMessage,
                externalref: input.externalref,
                usedIdempotencyKey: false,
                httpStatus: otpResp.status,
                rawResponse: otpData,
            };
        }

        if (otpCode !== 'TP17') {
            return {
                ok: false,
                requiresOtp: true,
                otpVerified: false,
                promptSent: false,
                status: 'failed',
                code: otpCode || 'MOOLRE_OTP_FAILED',
                message: otpMessage,
                externalref: input.externalref,
                usedIdempotencyKey: false,
                httpStatus: otpResp.status,
                rawResponse: otpData,
            };
        }
    } catch (err: any) {
        const classified = classifyHttpError(err);
        return {
            ok: false,
            requiresOtp: true,
            otpVerified: false,
            promptSent: false,
            status: 'failed',
            code: classified.code,
            message: classified.message,
            externalref: input.externalref,
            usedIdempotencyKey: false,
            httpStatus: classified.httpStatus,
            transientError: classified.transientError,
            rawResponse: classified.errData,
        };
    }

    // Step 3: OTP verified (TP17) -> Resubmit original request WITHOUT otpcode and WITH Idempotency-Key === externalref
    return sendFinalMoolrePromptWithIdempotencyKey(input, { config, httpClient });
}

/**
 * Sends (or safely retries) the final payment-prompt request without `otpcode`,
 * setting `Idempotency-Key` equal to the existing `externalref`.
 */
export async function sendFinalMoolrePromptWithIdempotencyKey(
    input: MoolreCollectionRequestInput,
    options?: {
        config?: MoolreConfig;
        httpClient?: MoolreHttpClient;
    }
): Promise<MoolreCollectionResult> {
    const config = options?.config || getMoolreConfig();
    const httpClient = options?.httpClient || defaultMoolreHttpClient;
    const endpoint = `${config.baseUrl}/open/transact/payment`;
    const body = buildBasePaymentPayload(input, config);
    const idempotencyKey = input.externalref;

    try {
        const resp = await httpClient.post(endpoint, body, {
            headers: {
                'Content-Type': 'application/json',
                'X-API-USER': config.apiUser,
                'X-API-PUBKEY': config.publicKey,
                'Idempotency-Key': idempotencyKey,
            },
            timeout: 20000,
        });

        const resData = resp?.data || {};
        const code = String(resData.code || '').trim().toUpperCase();
        const message = String(resData.message || '').trim() || 'Payment prompt initiated';
        const gatewayStatus = Number(resData.status);

        if (code === 'TR099' || gatewayStatus === 1) {
            return {
                ok: true,
                requiresOtp: false,
                otpVerified: true,
                promptSent: true,
                status: 'pending',
                code: code || 'TR099',
                message,
                transactionId: resData.data ? String(resData.data) : undefined,
                externalref: input.externalref,
                usedIdempotencyKey: true,
                idempotencyKey,
                httpStatus: resp.status,
                rawResponse: resData,
            };
        }

        if (code === 'TP14') {
            return {
                ok: true,
                requiresOtp: true,
                otpVerified: false,
                promptSent: false,
                status: 'otp_required',
                code,
                message,
                externalref: input.externalref,
                usedIdempotencyKey: true,
                idempotencyKey,
                httpStatus: resp.status,
                rawResponse: resData,
            };
        }

        return {
            ok: false,
            requiresOtp: false,
            otpVerified: true,
            promptSent: false,
            status: 'failed',
            code: code || 'MOOLRE_PROMPT_FAILED',
            message,
            externalref: input.externalref,
            usedIdempotencyKey: true,
            idempotencyKey,
            httpStatus: resp.status,
            rawResponse: resData,
        };
    } catch (err: any) {
        const classified = classifyHttpError(err);
        return {
            ok: false,
            requiresOtp: false,
            otpVerified: true,
            promptSent: false,
            status: 'failed',
            code: classified.code,
            message: classified.message,
            externalref: input.externalref,
            usedIdempotencyKey: true,
            idempotencyKey,
            httpStatus: classified.httpStatus,
            transientError: classified.transientError,
            rawResponse: classified.errData,
        };
    }
}

export interface MoolreStatusResult {
    ok: boolean;
    txstatus: 0 | 1 | 2 | 3 | null;
    normalizedStatus: MoolreNormalizedTxStatus;
    externalref: string;
    transactionId?: string;
    accountNumber?: string;
    amount?: number;
    currency?: string;
    payer?: string;
    channel?: string;
    timestamp?: string;
    code?: string;
    message: string;
    httpStatus?: number;
    transientError?: boolean;
    gatewayNotFound?: boolean;
    rawResponse?: any;
}

/**
 * Checks Moolre payment status (POST /open/transact/status) using idtype=1 (externalref).
 */
export async function checkMoolrePaymentStatus(
    externalref: string,
    options?: {
        config?: MoolreConfig;
        httpClient?: MoolreHttpClient;
    }
): Promise<MoolreStatusResult> {
    const config = options?.config || getMoolreConfig();
    const httpClient = options?.httpClient || defaultMoolreHttpClient;
    const readiness = getMoolreReadiness(config);

    if (!readiness.collectionConfigured) {
        return {
            ok: false,
            txstatus: null,
            normalizedStatus: 'pending',
            externalref,
            message: `Moolre configuration incomplete on server (missing ${readiness.missingForCollection.join(', ')})`,
            httpStatus: 503,
            transientError: true,
        };
    }

    const endpoint = `${config.baseUrl}/open/transact/status`;
    try {
        const resp = await httpClient.post(
            endpoint,
            {
                type: 1,
                idtype: 1,
                id: externalref,
                accountnumber: config.accountNumber,
            },
            {
                headers: {
                    'Content-Type': 'application/json',
                    'X-API-USER': config.apiUser,
                    'X-API-PUBKEY': config.publicKey,
                },
                timeout: 15000,
            }
        );

        const resData = resp?.data || {};
        const data = resData?.data || {};
        const { txstatus, normalizedStatus } = normalizeMoolreTxStatus(data?.txstatus ?? data?.status);
        const amountParsed = data?.amount != null ? Number(data.amount) : undefined;

        return {
            ok: Number(resData?.status) === 1 || txstatus !== null,
            txstatus,
            normalizedStatus,
            externalref: String(data?.externalref || externalref),
            transactionId: data?.transactionid ? String(data.transactionid) : undefined,
            accountNumber: data?.accountnumber ? String(data.accountnumber) : undefined,
            amount: Number.isFinite(amountParsed) ? amountParsed : undefined,
            currency: data?.currency ? String(data.currency).toUpperCase() : 'GHS',
            payer: data?.payer ? String(data.payer) : undefined,
            channel: data?.payernetwork || data?.channel ? String(data?.payernetwork || data?.channel) : undefined,
            timestamp: data?.ts ? String(data.ts) : undefined,
            code: resData?.code ? String(resData.code) : undefined,
            message: String(resData?.message || 'Status retrieved'),
            httpStatus: resp.status,
            gatewayNotFound: txstatus === 3,
            rawResponse: resData,
        };
    } catch (err: any) {
        const classified = classifyHttpError(err);
        const gatewayNotFound = classified.httpStatus === 400 || classified.httpStatus === 404;

        return {
            ok: false,
            txstatus: null,
            normalizedStatus: 'pending',
            externalref,
            message: classified.message,
            code: classified.code || undefined,
            httpStatus: classified.httpStatus,
            transientError: classified.transientError,
            gatewayNotFound,
            rawResponse: classified.errData,
        };
    }
}
