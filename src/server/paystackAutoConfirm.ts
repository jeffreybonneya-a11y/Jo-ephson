import crypto from 'node:crypto';
import { parsePositivePesewas } from '../lib/orderPaymentGate.ts';
import { normalizeTombstoneState, type TombstoneLookupState } from './firestoreQuotaGuard.ts';

export const PAYSTACK_PENDING_EVENT_STATUSES = new Set([
  'pending',
  'ongoing',
  'processing',
  'queued',
  'pay_offline',
  'send_otp',
  'otp',
  'send_pin',
  'send_phone',
  'send_birthday',
  'send_address',
]);

export const FULFILLMENT_PROGRESSION_STATUSES = new Set([
  'processing',
  'accepted',
  'delivered',
  'completed',
]);

export const CONFIRMED_PAYMENT_STATUSES = new Set(['success', 'paid']);

export function timingSafeCompareHex(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a.trim().toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.trim().toLowerCase(), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyPaystackWebhookSignature(
  rawBody: Buffer | string,
  signature: string | undefined,
  secretKey: string
): { valid: boolean; statusCode: number; message: string } {
  if (!signature || !String(signature).trim()) {
    return { valid: false, statusCode: 400, message: 'Missing x-paystack-signature header' };
  }
  if (!secretKey || !secretKey.trim()) {
    return { valid: false, statusCode: 500, message: 'Webhook receiver configuration error' };
  }
  const computed = crypto.createHmac('sha512', secretKey).update(rawBody).digest('hex');
  if (!timingSafeCompareHex(String(signature), computed)) {
    return { valid: false, statusCode: 401, message: 'Invalid webhook signature' };
  }
  return { valid: true, statusCode: 200, message: 'Signature verified' };
}

export function isArchivedOrder(order: any): boolean {
  if (!order || typeof order !== 'object') return false;
  const status = String(order.status || '').toLowerCase().trim();
  return (
    order.archived === true ||
    order.deleted === true ||
    order.isDeleted === true ||
    status === 'archived' ||
    status === 'deleted'
  );
}

export function isAlreadyConfirmedPayment(order: any): boolean {
  if (!order || typeof order !== 'object') return false;
  const ps = String(order.paymentStatus || '').toLowerCase().trim();
  const s = String(order.status || '').toLowerCase().trim();
  return (
    (CONFIRMED_PAYMENT_STATUSES.has(ps) && order.verifiedByBackend === true) ||
    FULFILLMENT_PROGRESSION_STATUSES.has(s) ||
    String(order.fulfillmentStatus || '').toUpperCase().trim() === 'DELIVERED'
  );
}

export function isProtectedFromDowngrade(order: any): boolean {
  if (!order || typeof order !== 'object') return false;
  if (isArchivedOrder(order)) return true;
  const ps = String(order.paymentStatus || '').toLowerCase().trim();
  const s = String(order.status || '').toLowerCase().trim();
  return (
    CONFIRMED_PAYMENT_STATUSES.has(ps) ||
    FULFILLMENT_PROGRESSION_STATUSES.has(s) ||
    s === 'paid' ||
    s === 'success' ||
    s === 'successful' ||
    s === 'requires_review' ||
    ps === 'requires_review' ||
    String(order.fulfillmentStatus || '').toUpperCase().trim() === 'DELIVERED'
  );
}

export interface ChargeValidationSuccess {
  ok: true;
  amountPaidGhs: number;
  paidPesewas: number;
  expectedPesewas: number;
  currency: 'GHS';
  paymentReference: string;
  paymentTimestamp: string;
}

export interface ChargeValidationFailure {
  ok: false;
  reasonCode:
    | 'invalid_currency'
    | 'reference_mismatch'
    | 'missing_expected_amount'
    | 'invalid_paid_amount'
    | 'underpaid'
    | 'overpaid';
  reason: string;
  amountPaidGhs: number | null;
  paidPesewas: number | null;
  expectedPesewas: number | null;
  currency: string;
}

export type ChargeValidationResult = ChargeValidationSuccess | ChargeValidationFailure;

export function validatePaystackChargeForOrder(
  orderId: string,
  order: any,
  chargeData: any,
  reference: string
): ChargeValidationResult {
  const cleanRef = String(reference || '').trim();
  const rawCurrency = String(chargeData?.currency || '').trim().toUpperCase();
  const paidPesewasRaw = Number(chargeData?.amount);
  const validPaidPesewas =
    Number.isFinite(paidPesewasRaw) && paidPesewasRaw > 0 && Number.isSafeInteger(Math.round(paidPesewasRaw))
      ? Math.round(paidPesewasRaw)
      : null;
  const amountPaidGhs = validPaidPesewas === null ? null : validPaidPesewas / 100;

  // Expected amount from authoritative stored order record (fallback only to agent_orders shape if passed merged)
  const expectedPesewas = parsePositivePesewas(
    order?.amount ?? order?.finalPrice ?? order?.agent_price
  );

  if (rawCurrency !== 'GHS') {
    return {
      ok: false,
      reasonCode: 'invalid_currency',
      reason: `Invalid currency "${rawCurrency || 'missing'}". Only explicit GHS payments are accepted.`,
      amountPaidGhs,
      paidPesewas: validPaidPesewas,
      expectedPesewas,
      currency: rawCurrency || 'MISSING',
    };
  }

  // Reference must match order ID or recorded reference fields
  const candidateRefs = new Set(
    [orderId, order?.id, order?.orderId, order?.reference, order?.paymentReference, order?.paystackReference]
      .map((v) => String(v || '').trim().toLowerCase())
      .filter(Boolean)
  );
  if (!cleanRef || (order && candidateRefs.size > 0 && !candidateRefs.has(cleanRef.toLowerCase()))) {
    return {
      ok: false,
      reasonCode: 'reference_mismatch',
      reason: `Paystack reference "${cleanRef}" does not match order "${orderId}".`,
      amountPaidGhs,
      paidPesewas: validPaidPesewas,
      expectedPesewas,
      currency: rawCurrency,
    };
  }

  if (expectedPesewas === null) {
    return {
      ok: false,
      reasonCode: 'missing_expected_amount',
      reason: `Expected order amount is missing or invalid for order "${orderId}". Flagged for review.`,
      amountPaidGhs,
      paidPesewas: validPaidPesewas,
      expectedPesewas: null,
      currency: rawCurrency,
    };
  }

  if (validPaidPesewas === null) {
    return {
      ok: false,
      reasonCode: 'invalid_paid_amount',
      reason: `Paystack reported an invalid paid amount for order "${orderId}".`,
      amountPaidGhs: null,
      paidPesewas: null,
      expectedPesewas,
      currency: rawCurrency,
    };
  }

  if (validPaidPesewas < expectedPesewas) {
    return {
      ok: false,
      reasonCode: 'underpaid',
      reason: `Underpayment detected: paid GHS ${(validPaidPesewas / 100).toFixed(2)}, expected GHS ${(expectedPesewas / 100).toFixed(2)}.`,
      amountPaidGhs,
      paidPesewas: validPaidPesewas,
      expectedPesewas,
      currency: rawCurrency,
    };
  }

  if (validPaidPesewas > expectedPesewas) {
    return {
      ok: false,
      reasonCode: 'overpaid',
      reason: `Amount mismatch detected: paid GHS ${(validPaidPesewas / 100).toFixed(2)}, expected GHS ${(expectedPesewas / 100).toFixed(2)}.`,
      amountPaidGhs,
      paidPesewas: validPaidPesewas,
      expectedPesewas,
      currency: rawCurrency,
    };
  }

  return {
    ok: true,
    amountPaidGhs: validPaidPesewas / 100,
    paidPesewas: validPaidPesewas,
    expectedPesewas,
    currency: 'GHS',
    paymentReference: cleanRef,
    paymentTimestamp: String(chargeData?.paid_at || chargeData?.paidAt || new Date().toISOString()),
  };
}

export interface PaystackAutoConfirmAdapter {
  resolveOrder: (reference: string) => Promise<{ docId: string; data: any | null }>;
  markPaymentSuccess: (
    orderId: string,
    payload: {
      status: string;
      paymentStatus: 'success';
      payment_provider: 'paystack';
      paymentMethod: string;
      paymentReference: string;
      paystackReference: string;
      verifiedPaymentReference: string;
      amountPaid: number;
      currency: 'GHS';
      paymentTimestamp: string;
      verifiedByBackend: true;
      verifiedByWebhook?: boolean;
      verifiedByReconciler?: boolean;
      paymentReviewRequired?: boolean;
      paymentReviewReason?: string;
    },
    existingOrder: any | null
  ) => Promise<void>;
  markRequiresReview: (
    orderId: string,
    payload: {
      status: string;
      paymentStatus: 'requires_review';
      fulfillmentStatus: string;
      adminStatus: string;
      payment_provider: 'paystack';
      paymentReference: string;
      amountPaid: number | null;
      currency: string;
      paymentReviewRequired: true;
      paymentReviewReason: string;
      failureReason: string;
      verifiedByBackend: false;
      verifiedByWebhook?: boolean;
      verifiedByReconciler?: boolean;
    },
    existingOrder: any | null
  ) => Promise<void>;
  markPaymentFailed: (
    orderId: string,
    reason: string,
    existingOrder: any | null
  ) => Promise<void>;
  creditReferralIfEligible?: (orderId: string, existingOrder: any) => Promise<void>;
  isDeletedOrder?: (keys: string[]) => Promise<boolean | TombstoneLookupState> | boolean | TombstoneLookupState;
  recordUnmatchedPayment?: (params: {
    orderId: string;
    reference: string;
    amountPaidGhs: number | null;
    paidPesewas: number | null;
    currency: string;
    paymentTimestamp: string;
    gatewayData: any;
    source: 'webhook' | 'reconciler';
    reason: string;
  }) => Promise<void>;
}

export type WebhookProcessOutcome =
  | 'confirmed'
  | 'already_confirmed'
  | 'requires_review'
  | 'unmatched_deleted_order'
  | 'deferred_tombstone_unknown'
  | 'kept_pending'
  | 'failed'
  | 'ignored';

export interface WebhookProcessResult {
  statusCode: number;
  outcome: WebhookProcessOutcome;
  orderId: string | null;
  message: string;
  reviewReason?: string;
}

export async function processPaystackWebhookEvent(params: {
  payload: any;
  adapter: PaystackAutoConfirmAdapter;
  source?: 'webhook' | 'reconciler';
}): Promise<WebhookProcessResult> {
  const { payload, adapter, source = 'webhook' } = params;
  const event = String(payload?.event || '').toLowerCase().trim();
  const data = payload?.data || {};
  const reference = String(data.reference || data.id || '').trim();
  const gatewayStatus = String(data.status || '').toLowerCase().trim();

  if (!reference) {
    return { statusCode: 200, outcome: 'ignored', orderId: null, message: 'No transaction reference' };
  }

  const resolved = await adapter.resolveOrder(reference);
  const resolvedId = resolved.docId || reference;
  const existingOrder = resolved.data;

  const candidateKeys = Array.from(
    new Set(
      [
        reference,
        resolvedId,
        String(existingOrder?.id || '').trim(),
        String(existingOrder?.orderId || '').trim(),
        String(existingOrder?.reference || '').trim(),
        String(existingOrder?.paymentReference || '').trim(),
        String(existingOrder?.paystackReference || '').trim(),
      ].filter(Boolean)
    )
  );

  // Guard: Tri-state durable tombstone check.
  // - DELETED: NEVER recreate, deliver, or credit commission; record successful payment for admin review.
  // - UNKNOWN: NEVER treat as NOT_DELETED; defer with 503 so Paystack/reconciler retries once Firestore recovers.
  const tombstoneState: TombstoneLookupState = adapter.isDeletedOrder
    ? normalizeTombstoneState(await adapter.isDeletedOrder(candidateKeys))
    : 'NOT_DELETED';
  if (tombstoneState === 'UNKNOWN') {
    return {
      statusCode: 503,
      outcome: 'deferred_tombstone_unknown',
      orderId: resolvedId,
      message: 'Unable to verify order deletion status; payment remains pending for retry.',
    };
  }
  if (tombstoneState === 'DELETED') {
    if (event === 'charge.success' && (gatewayStatus === 'success' || gatewayStatus === 'paid')) {
      const paidPesewasRaw = Number(data?.amount);
      const validPaidPesewas =
        Number.isFinite(paidPesewasRaw) && paidPesewasRaw > 0
          ? Math.round(paidPesewasRaw)
          : null;
      const amountPaidGhs = validPaidPesewas === null ? null : validPaidPesewas / 100;
      const rawCurrency = String(data?.currency || 'GHS').trim().toUpperCase() || 'GHS';
      const paymentTimestamp = String(data?.paid_at || data?.paidAt || new Date().toISOString());

      if (adapter.recordUnmatchedPayment) {
        await adapter.recordUnmatchedPayment({
          orderId: resolvedId,
          reference,
          amountPaidGhs,
          paidPesewas: validPaidPesewas,
          currency: rawCurrency,
          paymentTimestamp,
          gatewayData: data,
          source,
          reason: 'paid_after_deleted',
        });
      }

      return {
        statusCode: 200,
        outcome: 'unmatched_deleted_order',
        orderId: resolvedId,
        reviewReason: 'paid_after_deleted',
        message: 'Order was permanently deleted; successful payment recorded for administrative review without recreating the order.',
      };
    }

    return {
      statusCode: 200,
      outcome: 'ignored',
      orderId: resolvedId,
      message: 'Order was permanently deleted; ignoring non-success event.',
    };
  }

  if (existingOrder && isArchivedOrder(existingOrder)) {
    return { statusCode: 200, outcome: 'ignored', orderId: resolvedId, message: 'Order archived' };
  }

  // Handle confirmed payment
  if (event === 'charge.success' && (gatewayStatus === 'success' || gatewayStatus === 'paid')) {
    if (existingOrder && isAlreadyConfirmedPayment(existingOrder)) {
      if (adapter.creditReferralIfEligible) {
        await adapter.creditReferralIfEligible(resolvedId, existingOrder);
      }
      return {
        statusCode: 200,
        outcome: 'already_confirmed',
        orderId: resolvedId,
        message: 'Already confirmed',
      };
    }

    const validation = validatePaystackChargeForOrder(resolvedId, existingOrder, data, reference);
    if (!validation.ok) {
      const fail = validation as ChargeValidationFailure;
      const currentStatus = String(existingOrder?.status || '').toLowerCase().trim();
      const preserveFulfill = FULFILLMENT_PROGRESSION_STATUSES.has(currentStatus);
      await adapter.markRequiresReview(
        resolvedId,
        {
          status: preserveFulfill ? existingOrder.status : 'requires_review',
          paymentStatus: 'requires_review',
          fulfillmentStatus: preserveFulfill
            ? String(existingOrder?.fulfillmentStatus || currentStatus.toUpperCase())
            : 'REQUIRES_REVIEW',
          adminStatus: preserveFulfill
            ? String(existingOrder?.adminStatus || currentStatus.toUpperCase())
            : 'REQUIRES_REVIEW',
          payment_provider: 'paystack',
          paymentReference: reference,
          amountPaid: fail.amountPaidGhs,
          currency: fail.currency,
          paymentReviewRequired: true,
          paymentReviewReason: fail.reasonCode,
          failureReason: fail.reason,
          verifiedByBackend: false,
          ...(source === 'webhook' ? { verifiedByWebhook: true } : { verifiedByReconciler: true }),
        },
        existingOrder
      );

      // Acknowledge with 200 so Paystack does not retry indefinitely while the order stays strictly blocked in requires_review
      return {
        statusCode: 200,
        outcome: 'requires_review',
        orderId: resolvedId,
        reviewReason: fail.reasonCode,
        message: fail.reason,
      };
    }

    const currentStatus = String(existingOrder?.status || '').toLowerCase().trim();
    const isDeclined = currentStatus === 'declined';
    const nextStatus = FULFILLMENT_PROGRESSION_STATUSES.has(currentStatus)
      ? existingOrder.status
      : isDeclined
      ? 'declined'
      : 'paid';

    const resolvedPaymentMethod =
      existingOrder?.paymentMethod === 'momo'
        ? 'momo'
        : existingOrder?.paymentMethod || 'Paystack';

    await adapter.markPaymentSuccess(
      resolvedId,
      {
        status: nextStatus,
        paymentStatus: 'success',
        payment_provider: 'paystack',
        paymentMethod: resolvedPaymentMethod,
        paymentReference: validation.paymentReference,
        paystackReference: validation.paymentReference,
        verifiedPaymentReference: validation.paymentReference,
        amountPaid: validation.amountPaidGhs,
        currency: 'GHS',
        paymentTimestamp: validation.paymentTimestamp,
        verifiedByBackend: true,
        ...(source === 'webhook' ? { verifiedByWebhook: true } : { verifiedByReconciler: true }),
        ...(isDeclined
          ? { paymentReviewRequired: true, paymentReviewReason: 'paid_after_declined' }
          : { paymentReviewRequired: false }),
      },
      existingOrder
    );

    if (existingOrder && adapter.creditReferralIfEligible) {
      await adapter.creditReferralIfEligible(resolvedId, existingOrder);
    }

    return {
      statusCode: 200,
      outcome: 'confirmed',
      orderId: resolvedId,
      message: 'Payment confirmed',
    };
  }

  // Pending / USSD awaiting approval / abandoned checkout: keep order PENDING so late *170# approvals succeed cleanly
  if (
    event === 'charge.pending' ||
    event === 'charge.ongoing' ||
    event === 'charge.abandoned' ||
    PAYSTACK_PENDING_EVENT_STATUSES.has(gatewayStatus) ||
    gatewayStatus === 'abandoned'
  ) {
    return {
      statusCode: 200,
      outcome: isProtectedFromDowngrade(existingOrder) ? 'already_confirmed' : 'kept_pending',
      orderId: resolvedId,
      message: 'Payment remains pending awaiting confirmation',
    };
  }

  // Explicit failure / reversal: never downgrade paid, fulfilled, or requires_review orders
  if (event === 'charge.failed' || gatewayStatus === 'failed' || gatewayStatus === 'reversed') {
    if (isProtectedFromDowngrade(existingOrder)) {
      return {
        statusCode: 200,
        outcome: 'ignored',
        orderId: resolvedId,
        message: 'Protected order state not downgraded by delayed failure event',
      };
    }
    const reason = String(data.gateway_response || payload?.message || 'Paystack charge.failed');
    await adapter.markPaymentFailed(resolvedId, reason, existingOrder);
    return {
      statusCode: 200,
      outcome: 'failed',
      orderId: resolvedId,
      message: 'Payment marked failed',
    };
  }

  return {
    statusCode: 200,
    outcome: 'ignored',
    orderId: resolvedId,
    message: `Unhandled event ${event || 'unknown'}`,
  };
}

export interface PendingPaystackCandidate {
  id: string;
  paymentReference?: string;
  amount?: number;
  paymentMethod?: string;
  payment_provider?: string;
  status?: string;
  paymentStatus?: string;
  createdAtMs?: number;
  archived?: boolean;
  deleted?: boolean;
}

export interface ReconcileSummary {
  checked: number;
  confirmed: number;
  requiresReview: number;
  stillPending: number;
  failed: number;
  skipped: number;
  errors: number;
}

export async function reconcilePendingPaystackOrders(params: {
  candidates: PendingPaystackCandidate[];
  verifyTransaction: (reference: string) => Promise<{ status: boolean; data?: any }>;
  adapter: PaystackAutoConfirmAdapter;
  maxAgeMs?: number;
  maxChecksPerRun?: number;
  nowMs?: number;
}): Promise<ReconcileSummary> {
  const {
    candidates,
    verifyTransaction,
    adapter,
    maxAgeMs = 48 * 60 * 60 * 1000,
    maxChecksPerRun = 15,
    nowMs = Date.now(),
  } = params;

  const summary: ReconcileSummary = {
    checked: 0,
    confirmed: 0,
    requiresReview: 0,
    stillPending: 0,
    failed: 0,
    skipped: 0,
    errors: 0,
  };

  for (const item of candidates) {
    if (summary.checked >= maxChecksPerRun) break;
    if (!item?.id) {
      summary.skipped += 1;
      continue;
    }

    const statusLower = String(item.status || '').toLowerCase().trim();
    const psLower = String(item.paymentStatus || '').toLowerCase().trim();
    const methodLower = String(item.paymentMethod || '').toLowerCase().trim();
    const providerLower = String(item.payment_provider || '').toLowerCase().trim();

    if (
      item.archived ||
      item.deleted ||
      CONFIRMED_PAYMENT_STATUSES.has(psLower) ||
      FULFILLMENT_PROGRESSION_STATUSES.has(statusLower) ||
      statusLower === 'requires_review' ||
      psLower === 'requires_review' ||
      methodLower === 'momo_direct' ||
      methodLower === 'momo' ||
      methodLower === 'manual_momo' ||
      methodLower === 'moolre' ||
      providerLower === 'moolre'
    ) {
      summary.skipped += 1;
      continue;
    }

    if (item.createdAtMs && nowMs - Number(item.createdAtMs) > maxAgeMs) {
      summary.skipped += 1;
      continue;
    }

    const refToCheck = String(item.paymentReference || item.id).trim();
    if (!refToCheck) {
      summary.skipped += 1;
      continue;
    }

    if (adapter.isDeletedOrder) {
      const tombState = normalizeTombstoneState(
        await adapter.isDeletedOrder(Array.from(new Set([item.id, refToCheck].filter(Boolean))))
      );
      if (tombState === 'DELETED') {
        summary.skipped += 1;
        continue;
      }
      if (tombState === 'UNKNOWN') {
        summary.stillPending += 1;
        summary.errors += 1;
        continue;
      }
    }

    summary.checked += 1;
    try {
      let verifyResp = await verifyTransaction(item.id);
      const primaryStatus = String(verifyResp?.data?.status || '').toLowerCase().trim();
      if ((!verifyResp?.status || primaryStatus !== 'success') && refToCheck !== item.id) {
        const altResp = await verifyTransaction(refToCheck);
        if (altResp?.status && altResp?.data) {
          verifyResp = altResp;
        }
      }

      if (!verifyResp?.status || !verifyResp?.data) {
        summary.stillPending += 1;
        continue;
      }

      const gatewayStatus = String(verifyResp.data.status || '').toLowerCase().trim();
      if (gatewayStatus === 'success' || gatewayStatus === 'paid') {
        const res = await processPaystackWebhookEvent({
          payload: { event: 'charge.success', data: verifyResp.data },
          adapter,
          source: 'reconciler',
        });
        if (res.outcome === 'confirmed' || res.outcome === 'already_confirmed') {
          summary.confirmed += 1;
        } else if (res.outcome === 'requires_review') {
          summary.requiresReview += 1;
        } else {
          summary.stillPending += 1;
        }
      } else if (gatewayStatus === 'failed' || gatewayStatus === 'reversed') {
        const res = await processPaystackWebhookEvent({
          payload: { event: 'charge.failed', data: verifyResp.data },
          adapter,
          source: 'reconciler',
        });
        if (res.outcome === 'failed') {
          summary.failed += 1;
        } else {
          summary.stillPending += 1;
        }
      } else {
        // pending, ongoing, queued, pay_offline, abandoned -> remain Pending
        summary.stillPending += 1;
      }
    } catch {
      // Transient network/Paystack outage -> keep order Pending, retry next cycle
      summary.errors += 1;
      summary.stillPending += 1;
    }
  }

  return summary;
}
