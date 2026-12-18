import crypto from 'crypto';
import { MoolreNormalizedTxStatus, sanitizeEnvString } from './moolreConfig';

export interface VerifySignatureResult {
    valid: boolean;
    reason?: string;
    timestampSec?: number;
}

/**
 * Verifies X-Moolre-Signature using exact raw request body bytes and HMAC-SHA256.
 * Header format: "t=<unix_seconds>,v1=<hex_hmac_sha256>"
 * Signed payload: `${t}.${rawBody}`
 * Enforces strict replay tolerance (default 300 seconds).
 */
export function verifyMoolreCallbackSignature(params: {
    rawBody: Buffer | string;
    signatureHeader?: string | string[];
    signingSecret: string;
    nowMs?: number;
    toleranceSeconds?: number;
}): VerifySignatureResult {
    const secret = sanitizeEnvString(params.signingSecret);
    if (!secret) {
        return { valid: false, reason: 'missing_signing_secret' };
    }

    const headerRaw = Array.isArray(params.signatureHeader)
        ? params.signatureHeader[0]
        : params.signatureHeader;
    if (!headerRaw || typeof headerRaw !== 'string') {
        return { valid: false, reason: 'missing_signature_header' };
    }

    const parts = headerRaw.split(',').map((p) => p.trim()).filter(Boolean);
    let timestampStr = '';
    let v1Hex = '';
    for (const part of parts) {
        const eqIdx = part.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = part.slice(0, eqIdx).trim();
        const val = part.slice(eqIdx + 1).trim();
        if (key === 't') timestampStr = val;
        if (key === 'v1') v1Hex = val.toLowerCase();
    }

    if (!timestampStr || !/^\d+$/.test(timestampStr)) {
        return { valid: false, reason: 'invalid_signature_timestamp' };
    }
    if (!v1Hex || !/^[0-9a-f]{64}$/.test(v1Hex)) {
        return { valid: false, reason: 'invalid_signature_digest_format' };
    }

    const timestampSec = Number(timestampStr);
    const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
    const tolerance = params.toleranceSeconds ?? 300;
    if (!Number.isFinite(timestampSec) || Math.abs(nowSec - timestampSec) > tolerance) {
        return { valid: false, reason: 'signature_timestamp_expired', timestampSec };
    }

    const rawBodyString = Buffer.isBuffer(params.rawBody)
        ? params.rawBody.toString('utf8')
        : String(params.rawBody || '');

    const signedPayload = `${timestampStr}.${rawBodyString}`;
    const expectedHex = crypto
        .createHmac('sha256', secret)
        .update(signedPayload, 'utf8')
        .digest('hex')
        .toLowerCase();

    const actualBuf = Buffer.from(v1Hex, 'hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
        return { valid: false, reason: 'signature_mismatch', timestampSec };
    }

    return { valid: true, timestampSec };
}

export function buildMoolreSignatureHeader(
    rawBody: Buffer | string,
    signingSecret: string,
    timestampSec: number = Math.floor(Date.now() / 1000)
): string {
    const rawBodyString = Buffer.isBuffer(rawBody)
        ? rawBody.toString('utf8')
        : String(rawBody || '');
    const sigHex = crypto
        .createHmac('sha256', signingSecret)
        .update(`${timestampSec}.${rawBodyString}`, 'utf8')
        .digest('hex');
    return `t=${timestampSec},v1=${sigHex}`;
}

export function normalizeMoolreTxStatus(rawTxStatus: unknown): {
    txstatus: 0 | 1 | 2 | 3 | null;
    normalizedStatus: MoolreNormalizedTxStatus;
} {
    if (
        rawTxStatus === 1 ||
        rawTxStatus === '1' ||
        String(rawTxStatus || '').toLowerCase() === 'success' ||
        String(rawTxStatus || '').toLowerCase() === 'paid'
    ) {
        return { txstatus: 1, normalizedStatus: 'paid' };
    }
    if (rawTxStatus === 2 || rawTxStatus === '2' || String(rawTxStatus || '').toLowerCase() === 'failed') {
        return { txstatus: 2, normalizedStatus: 'failed' };
    }
    if (rawTxStatus === 3 || rawTxStatus === '3') {
        return { txstatus: 3, normalizedStatus: 'pending' };
    }
    if (rawTxStatus === 0 || rawTxStatus === '0' || String(rawTxStatus || '').toLowerCase() === 'pending') {
        return { txstatus: 0, normalizedStatus: 'pending' };
    }
    return { txstatus: null, normalizedStatus: 'pending' };
}

export interface ParsedMoolreCallback {
    isAccountWebhook: boolean;
    eventId: string;
    externalref: string;
    transactionId: string;
    accountNumber: string;
    txstatus: 0 | 1 | 2 | 3 | null;
    normalizedStatus: MoolreNormalizedTxStatus;
    amount: number | null;
    currency: string;
    payer: string;
    channel: string;
    timestamp: string;
    code: string;
    message: string;
}

/**
 * Extracts normalized payment fields from an HMAC-verified Moolre Payment Callback payload.
 * Never trusts deprecated `data.secret`.
 */
export function parseMoolreCallbackPayload(
    payload: any,
    headers?: Record<string, any>
): ParsedMoolreCallback {
    const data = payload?.data || {};
    const eventName = String(payload?.event || '').trim().toLowerCase();
    const isAccountWebhook =
        Boolean(Array.isArray(data?.hooks)) ||
        payload?.webhook === 1 ||
        payload?.webhook === '1' ||
        eventName.startsWith('account.') ||
        eventName.startsWith('payout.') ||
        eventName.startsWith('transfer.');

    const rawTxStatus = data?.txstatus !== undefined ? data.txstatus : data?.status;
    const { txstatus, normalizedStatus } = normalizeMoolreTxStatus(rawTxStatus);

    const externalref = String(data?.externalref || payload?.externalref || '').trim();
    const transactionId = String(data?.transactionid || data?.transaction_id || data?.id || '').trim();
    const accountNumber = String(data?.accountnumber || payload?.accountnumber || '').trim();

    const rawHeaderEventId = headers?.['x-moolre-event-id'] || headers?.['X-Moolre-Event-Id'] || '';
    const rawEventId = String(
        payload?.event_id ||
            data?.event_id ||
            rawHeaderEventId ||
            (externalref && txstatus !== null
                ? `mlr_evt_${externalref}_${transactionId || 'notx'}_${txstatus}`
                : '')
    ).trim();

    const parsedAmount =
        data?.amount != null && data?.amount !== '' && Number.isFinite(Number(data.amount))
            ? Number(data.amount)
            : null;
    const currency = String(data?.currency || 'GHS').trim().toUpperCase() || 'GHS';

    return {
        isAccountWebhook,
        eventId: rawEventId,
        externalref,
        transactionId,
        accountNumber,
        txstatus,
        normalizedStatus,
        amount: parsedAmount,
        currency,
        payer: String(data?.payer || '').trim(),
        channel: String(data?.payernetwork || data?.channel || '').trim(),
        timestamp: String(data?.ts || payload?.timestamp || '').trim(),
        code: String(payload?.code || '').trim(),
        message: String(payload?.message || '').trim(),
    };
}
