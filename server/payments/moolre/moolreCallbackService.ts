import crypto from 'crypto';
import type express from 'express';
import { getMoolreConfig } from './moolreConfig';
import { verifyMoolreSignature, isAllowedCallbackIp } from './moolreSignature';
import { getMoolreDb } from './moolreFirestore';
import { moolreClient, type MoolreClientInterface } from './moolreClient';
import {
  applyConfirmedMoolreOutcome,
  classifyMoolreStatusCode,
  resolveOrderByIdentifier,
} from './moolrePaymentService';

let callbackStatusClient: MoolreClientInterface = moolreClient;

export function setMoolreCallbackClientForTests(client: MoolreClientInterface | null): void {
  callbackStatusClient = client || moolreClient;
}

function extractCallbackItems(body: any): Array<Record<string, any>> {
  if (!body || typeof body !== 'object') return [];
  const data = body.data;
  if (data && Array.isArray(data.hooks)) {
    return data.hooks.filter((item: any) => item && typeof item === 'object');
  }
  if (data && typeof data === 'object' && (data.externalref || data.transactionid)) {
    return [data];
  }
  if (body.externalref || body.transactionid) {
    return [body];
  }
  return [];
}

function deriveEventId(req: express.Request, body: any, rawBody: Buffer | string): string {
  const headerEventId = String(req.headers['x-moolre-event-id'] || '').trim();
  if (headerEventId) return headerEventId;
  const bodyEventId = String(body?.event_id || body?.eventId || '').trim();
  if (bodyEventId) return bodyEventId;
  const hash = crypto
    .createHash('sha256')
    .update(Buffer.isBuffer(rawBody) ? rawBody : String(rawBody))
    .digest('hex')
    .slice(0, 24);
  return `evt_hash_${hash}`;
}

export async function handleMoolreCallback(req: express.Request, res: express.Response): Promise<express.Response> {
  const cfg = getMoolreConfig();

  // 1. Optional IP allowlist defense-in-depth (never replaces cryptographic signature verification)
  if (cfg.enforceCallbackIp) {
    const ipCheck = isAllowedCallbackIp(req, cfg.trustedCallbackIps);
    if (!ipCheck.allowed) {
      console.warn(`[Moolre Callback Security Alert] Blocked non-allowlisted IP: ${ipCheck.sourceIp}`);
      return res.status(403).json({ success: false, error: 'Unauthorized callback source' });
    }
  }

  // 2. Mandatory HMAC-SHA256 X-Moolre-Signature verification against exact raw request body
  const rawBody: Buffer | string | undefined = (req as any).rawBody;
  const sigHeader = String(req.headers['x-moolre-signature'] || '');
  const sigCheck = verifyMoolreSignature({
    signatureHeader: sigHeader,
    rawBody,
    signingSecret: cfg.signingSecret,
  });

  if (!sigCheck.valid) {
    const status = sigCheck.reason === 'signing_secret_unconfigured' ? 503 : 401;
    console.warn(`[Moolre Callback Security Alert] Signature verification failed (${sigCheck.reason})`);
    return res.status(status).json({
      success: false,
      error: status === 503 ? 'Callback verification is not configured.' : 'Invalid callback signature.',
    });
  }

  const body = req.body || {};
  const eventId = deriveEventId(req, body, rawBody || '');
  const db = getMoolreDb();
  const eventRef = db.doc('moolre_callback_events', eventId);

  // 3. Durable event deduplication
  try {
    const existingEvent = await eventRef.get();
    if (existingEvent.exists && existingEvent.data()?.processed === true) {
      return res.status(200).json({ success: true, duplicate: true, event_id: eventId });
    }

    await eventRef.set(
      {
        eventId,
        event: String(body?.event || ''),
        code: String(body?.code || ''),
        processed: false,
        receivedAt: db.serverTimestamp(),
      },
      { merge: true }
    );
  } catch (err: any) {
    console.error('[Moolre Callback] Event log write error:', err?.message || err);
    return res.status(503).json({ success: false, error: 'Temporary storage unavailability' });
  }

  // 4. Process each transaction item in the callback/webhook payload
  const items = extractCallbackItems(body);
  const results: Array<{ externalref: string; result: string }> = [];

  try {
    for (const item of items) {
      const externalref = String(item.externalref || '').trim();
      if (!externalref) continue;

      const found = await resolveOrderByIdentifier(externalref);
      if (!found) {
        results.push({ externalref, result: 'order_not_found' });
        continue;
      }

      if (found.data.payment_provider !== 'moolre') {
        results.push({ externalref, result: 'skipped_non_moolre_order' });
        continue;
      }

      // Cross-check directly with Moolre status endpoint (defense-in-depth)
      let verifiedStatusData = item;
      let outcome: 'paid' | 'failed' | 'pending' = 'pending';

      const cbTxStatus = Number(item.txstatus);
      if (cbTxStatus === 1) outcome = 'paid';
      else if (cbTxStatus === 2) outcome = 'failed';

      try {
        const statusResp = await callbackStatusClient.checkStatus({
          id: externalref,
          idtype: 1,
        });
        const authoritativeClass = classifyMoolreStatusCode(statusResp?.data);
        if (authoritativeClass === 'paid') {
          outcome = 'paid';
          verifiedStatusData = statusResp.data || item;
        } else if (authoritativeClass === 'failed') {
          outcome = 'failed';
          verifiedStatusData = statusResp.data || item;
        } else if (authoritativeClass === 'pending' || authoritativeClass === 'not_found') {
          // Do not mark paid if authoritative status endpoint does not confirm payment
          outcome = 'pending';
        }
      } catch (statusErr: any) {
        console.warn(`[Moolre Callback] Authoritative status cross-check error for ${externalref}:`, statusErr?.message || statusErr);
        // Fail safe: retry on transient status lookup outage instead of blindly trusting callback
        return res.status(503).json({ success: false, error: 'Temporary verification failure; retry requested.' });
      }

      if (outcome === 'paid' || outcome === 'failed') {
        await applyConfirmedMoolreOutcome({
          orderId: found.id,
          externalref,
          outcome,
          statusData: verifiedStatusData,
          source: 'callback',
        });
        results.push({ externalref, result: outcome });
      } else {
        results.push({ externalref, result: 'still_pending' });
      }
    }

    await eventRef.update({
      processed: true,
      results,
      processedAt: db.serverTimestamp(),
    });

    return res.status(200).json({ success: true, event_id: eventId, results });
  } catch (err: any) {
    console.error('[Moolre Callback Processing Error]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Callback processing error' });
  }
}
