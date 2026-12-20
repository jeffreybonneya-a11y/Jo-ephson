import crypto from 'crypto';
import type express from 'express';

/**
 * Official Moolre Webhook / Callback Signature Verification
 *
 * Header format:
 *   X-Moolre-Signature: t=<unix seconds>,v1=<hex>
 *
 * Signed string:
 *   <t>.<exact raw request body>
 *
 * Algorithm:
 *   HMAC-SHA256 hex digest using your Moolre wallet secret (MOOLRE_SIGNING_SECRET)
 *
 * Replay window:
 *   Reject timestamps older/newer than 300 seconds (5 minutes)
 */

export const MOOLRE_SIGNATURE_MAX_AGE_SECONDS = 300;

export interface SignatureVerificationResult {
  valid: boolean;
  reason?: string;
  timestamp?: number;
}

export function parseMoolreSignatureHeader(headerValue: string | undefined): {
  timestamp: number;
  signatures: string[];
} | null {
  if (!headerValue || typeof headerValue !== 'string') return null;

  let timestamp = 0;
  const signatures: string[] = [];

  const parts = headerValue.split(',');
  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim().toLowerCase();
    const val = part.slice(eqIndex + 1).trim();
    if (key === 't') {
      const parsed = Number(val);
      if (Number.isInteger(parsed) && parsed > 0) {
        timestamp = parsed;
      }
    } else if (key === 'v1' && /^[a-f0-9]{64}$/i.test(val)) {
      signatures.push(val.toLowerCase());
    }
  }

  if (!timestamp || signatures.length === 0) return null;
  return { timestamp, signatures };
}

export function computeMoolreSignature(
  timestamp: number,
  rawBody: Buffer | string,
  signingSecret: string
): string {
  const hmac = crypto.createHmac('sha256', signingSecret);
  hmac.update(`${timestamp}.`);
  if (Buffer.isBuffer(rawBody)) {
    hmac.update(rawBody);
  } else {
    hmac.update(rawBody, 'utf8');
  }
  return hmac.digest('hex');
}

export function verifyMoolreSignature(params: {
  signatureHeader: string | undefined;
  rawBody: Buffer | string | undefined;
  signingSecret: string;
  nowSeconds?: number;
  maxAgeSeconds?: number;
}): SignatureVerificationResult {
  const { signatureHeader, rawBody, signingSecret } = params;
  if (!signingSecret) {
    return { valid: false, reason: 'signing_secret_unconfigured' };
  }
  if (!rawBody || (Buffer.isBuffer(rawBody) ? rawBody.length === 0 : rawBody.length === 0)) {
    return { valid: false, reason: 'missing_raw_body' };
  }

  const parsed = parseMoolreSignatureHeader(signatureHeader);
  if (!parsed) {
    return { valid: false, reason: 'missing_or_malformed_signature_header' };
  }

  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const maxAgeSeconds = params.maxAgeSeconds ?? MOOLRE_SIGNATURE_MAX_AGE_SECONDS;
  const age = Math.abs(nowSeconds - parsed.timestamp);
  if (age > maxAgeSeconds) {
    return { valid: false, reason: 'signature_timestamp_expired', timestamp: parsed.timestamp };
  }

  const expectedHex = computeMoolreSignature(parsed.timestamp, rawBody, signingSecret);
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  for (const sigHex of parsed.signatures) {
    const providedBuf = Buffer.from(sigHex, 'hex');
    if (
      providedBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return { valid: true, timestamp: parsed.timestamp };
    }
  }

  return { valid: false, reason: 'signature_mismatch', timestamp: parsed.timestamp };
}

export function normalizeIpAddress(ip: string | undefined): string {
  if (!ip) return '';
  let clean = String(ip).trim();
  if (clean.startsWith('::ffff:')) {
    clean = clean.slice(7);
  }
  return clean.toLowerCase();
}

/**
 * Extracts caller IP conservatively (never trusting spoofed X-Forwarded-For chains beyond
 * the single rightmost proxy hop set by Express/Render).
 */
export function extractCallbackSourceIp(req: express.Request): string {
  const socketIp = normalizeIpAddress(req.socket?.remoteAddress);
  const reqIp = normalizeIpAddress((req as any).ip);
  // If behind a reverse proxy where Express sets req.ip properly, prefer req.ip; fall back to socket.
  if (reqIp && reqIp !== '127.0.0.1' && reqIp !== '::1') {
    return reqIp;
  }
  return socketIp || reqIp;
}

export function isAllowedCallbackIp(
  req: express.Request,
  allowedIps: Set<string>
): { allowed: boolean; sourceIp: string } {
  const sourceIp = extractCallbackSourceIp(req);
  if (!sourceIp) return { allowed: false, sourceIp: 'unknown' };

  for (const allowed of allowedIps) {
    if (normalizeIpAddress(allowed) === sourceIp) {
      return { allowed: true, sourceIp };
    }
  }
  return { allowed: false, sourceIp };
}
