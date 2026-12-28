export interface OrderAuditEntry {
  action: 'archived' | 'deleted';
  orderId: string;
  firestoreDocId: string;
  actorEmail: string;
  actorUid: string;
  timestampIso: string;
  reason: string;
  previousStatus: string;
  previousPaymentStatus: string;
  hadFinancialRecords: boolean;
}

export const PENDING_DELETION_WAIT_MS = 48 * 60 * 60 * 1000;

export type OrderDeletionEligibilityCode =
  | 'ALREADY_DELETED'
  | 'PROTECTED_PAID'
  | 'PROTECTED_DELIVERED'
  | 'PROTECTED_PROCESSING'
  | 'PROTECTED_COMMISSION'
  | 'PROTECTED_REQUIRES_REVIEW'
  | 'PROTECTED_PAYMENT_RECORD'
  | 'WAITING_PERIOD_ACTIVE'
  | 'ELIGIBLE_FAILED'
  | 'ELIGIBLE_CANCELLED'
  | 'ELIGIBLE_ABANDONED_EXPIRED'
  | 'ELIGIBLE_PENDING_EXPIRED';

export interface OrderDeletionEligibility {
  eligible: boolean;
  code: OrderDeletionEligibilityCode;
  reason: string;
  remainingWaitMs?: number;
  remainingWaitHours?: number;
}

const ARCHIVED_STATUS_SET = new Set(['archived', 'deleted']);
const FINANCIAL_ORDER_STATUS_SET = new Set([
  'paid',
  'success',
  'successful',
  'processing',
  'accepted',
  'delivered',
  'completed',
  'requires_review',
]);
const FINANCIAL_PAYMENT_STATUS_SET = new Set([
  'success',
  'paid',
  'completed',
  'refunded',
  'partially_refunded',
  'requires_review',
]);

function norm(val: unknown): string {
  return String(val ?? '').trim().toLowerCase();
}

export function extractOrderTimestampMs(ts: unknown): number {
  if (!ts) return 0;
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) return ts;
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  if (ts instanceof Date) {
    const ms = ts.getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }
  if (typeof ts === 'object') {
    const obj = ts as Record<string, any>;
    if (typeof obj.toMillis === 'function') {
      const ms = Number(obj.toMillis());
      return Number.isFinite(ms) && ms > 0 ? ms : 0;
    }
    if (typeof obj.seconds === 'number') {
      return obj.seconds * 1000 + Math.floor(Number(obj.nanoseconds || 0) / 1_000_000);
    }
    if (typeof obj._seconds === 'number') {
      return obj._seconds * 1000 + Math.floor(Number(obj._nanoseconds || 0) / 1_000_000);
    }
    if (typeof obj.__firestoreTimestamp === 'string') {
      const parsed = Date.parse(obj.__firestoreTimestamp);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    }
  }
  return 0;
}

/**
 * Returns true if an order document has been soft-deleted / archived and should
 * be excluded from active order lists, unread badges, and pending payment syncs.
 */
export function isOrderArchivedOrDeleted(order: any): boolean {
  if (!order || typeof order !== 'object') return false;
  if (
    order.isArchived === true ||
    order.archived === true ||
    order.isDeleted === true ||
    order.deleted === true
  ) {
    return true;
  }
  const status = norm(order.status);
  const archiveStatus = norm(order.archiveStatus);
  if (ARCHIVED_STATUS_SET.has(status) || ARCHIVED_STATUS_SET.has(archiveStatus)) {
    return true;
  }
  if (order.deletionMode === 'archived' || order.deletionMode === 'deleted') {
    return true;
  }
  return false;
}

/**
 * Evaluates whether an order is eligible for PERMANENT deletion under the approved policy:
 * - Protected (NEVER permanently deleted): paid, delivered, completed, processing, accepted,
 *   requires_review, credited commission, verifiedByBackend, amountPaid > 0, paymentTimestamp,
 *   or manual MoMo transfer confirmation (momoSentClicked).
 * - Failed payment orders (unpaid) and cancelled/declined unpaid orders: eligible immediately.
 * - Pending and abandoned unpaid orders: require a 48-hour waiting period from creation.
 */
export function evaluateOrderDeletionEligibility(
  order: any,
  agentOrder?: any | null,
  options?: {
    docId?: string;
    hasCommissionLedger?: boolean;
    nowMs?: number;
    waitPeriodMs?: number;
  }
): OrderDeletionEligibility {
  if (!order && !agentOrder) {
    return {
      eligible: false,
      code: 'ALREADY_DELETED',
      reason: 'Order record was not found.',
    };
  }

  const o = order || {};
  const a = agentOrder || {};
  const nowMs = options?.nowMs ?? Date.now();
  const waitPeriodMs = options?.waitPeriodMs ?? PENDING_DELETION_WAIT_MS;

  const status = norm(o.status || a.status);
  const paymentStatus = norm(o.paymentStatus || a.paymentStatus);
  const fulfillmentStatus = norm(o.fulfillmentStatus || a.fulfillmentStatus);

  // 1. Credited agent commissions are strictly protected
  if (
    options?.hasCommissionLedger === true ||
    o.profit_credited === true ||
    o.profitAwarded === true ||
    a.profit_credited === true ||
    a.profitAwarded === true
  ) {
    return {
      eligible: false,
      code: 'PROTECTED_COMMISSION',
      reason: 'Cannot permanently delete: this order has a credited agent commission record.',
    };
  }

  // 2. Delivered / completed orders are strictly protected
  if (
    status === 'delivered' ||
    status === 'completed' ||
    fulfillmentStatus === 'delivered' ||
    fulfillmentStatus === 'completed'
  ) {
    return {
      eligible: false,
      code: 'PROTECTED_DELIVERED',
      reason: 'Cannot permanently delete: delivered and completed orders must be preserved for records.',
    };
  }

  // 3. Orders requiring payment review are strictly protected
  if (
    status === 'requires_review' ||
    paymentStatus === 'requires_review' ||
    o.paymentReviewRequired === true ||
    a.paymentReviewRequired === true
  ) {
    return {
      eligible: false,
      code: 'PROTECTED_REQUIRES_REVIEW',
      reason: 'Cannot permanently delete: this order requires financial payment review before any action.',
    };
  }

  // 4. Paid / verified orders are strictly protected
  if (
    status === 'paid' ||
    status === 'success' ||
    status === 'successful' ||
    paymentStatus === 'success' ||
    paymentStatus === 'paid' ||
    paymentStatus === 'completed' ||
    paymentStatus === 'refunded' ||
    paymentStatus === 'partially_refunded' ||
    o.verifiedByBackend === true ||
    a.verifiedByBackend === true ||
    Number(o.amountPaid || 0) > 0 ||
    Number(a.amountPaid || 0) > 0 ||
    Boolean(o.paymentTimestamp) ||
    Boolean(a.paymentTimestamp)
  ) {
    return {
      eligible: false,
      code: 'PROTECTED_PAID',
      reason: 'Cannot permanently delete: this order has a confirmed or recorded payment transaction.',
    };
  }

  // 5. Processing / accepted orders are strictly protected
  if (
    status === 'processing' ||
    status === 'accepted' ||
    fulfillmentStatus === 'processing' ||
    fulfillmentStatus === 'accepted'
  ) {
    return {
      eligible: false,
      code: 'PROTECTED_PROCESSING',
      reason: 'Cannot permanently delete: this order is currently accepted or processing for fulfillment.',
    };
  }

  // 6. Customer clicked "I have sent MoMo" manual payment confirmation
  if (o.momoSentClicked === true || a.momoSentClicked === true) {
    return {
      eligible: false,
      code: 'PROTECTED_PAYMENT_RECORD',
      reason: 'Cannot permanently delete: the customer indicated a MoMo transfer was sent and this requires manual verification.',
    };
  }

  // 7. Failed unpaid orders -> eligible immediately
  if (status === 'failed' || paymentStatus === 'failed') {
    return {
      eligible: true,
      code: 'ELIGIBLE_FAILED',
      reason: 'Eligible for permanent deletion: unpaid failed payment order.',
    };
  }

  // 8. Cancelled / declined unpaid orders -> eligible immediately
  if (
    status === 'cancelled' ||
    status === 'canceled' ||
    paymentStatus === 'cancelled' ||
    paymentStatus === 'canceled' ||
    status === 'declined' ||
    paymentStatus === 'declined'
  ) {
    return {
      eligible: true,
      code: 'ELIGIBLE_CANCELLED',
      reason: 'Eligible for permanent deletion: cancelled or declined unpaid order.',
    };
  }

  // 9. Pending and abandoned orders -> enforce 48-hour waiting period
  const isAbandoned = status === 'abandoned' || paymentStatus === 'abandoned';
  const createdMs = extractOrderTimestampMs(
    o.createdAt ?? o.createdAtIso ?? o.createdAtMs ?? a.created_at ?? a.createdAt ?? a.createdAtIso
  );

  if (createdMs <= 0) {
    return {
      eligible: false,
      code: 'WAITING_PERIOD_ACTIVE',
      reason: 'Cannot permanently delete yet: order creation timestamp is missing, so the 48-hour waiting period cannot be verified.',
      remainingWaitMs: waitPeriodMs,
      remainingWaitHours: Math.ceil(waitPeriodMs / (60 * 60 * 1000)),
    };
  }

  const ageMs = Math.max(0, nowMs - createdMs);
  if (ageMs < waitPeriodMs) {
    const remainingWaitMs = waitPeriodMs - ageMs;
    const remainingWaitHours = Math.max(1, Math.ceil(remainingWaitMs / (60 * 60 * 1000)));
    const label = isAbandoned ? 'abandoned' : 'pending';
    return {
      eligible: false,
      code: 'WAITING_PERIOD_ACTIVE',
      reason: `Cannot permanently delete yet: ${label} orders require a 48-hour waiting period in case a delayed payment arrives. Try again in about ${remainingWaitHours} hour${remainingWaitHours === 1 ? '' : 's'}.`,
      remainingWaitMs,
      remainingWaitHours,
    };
  }

  return {
    eligible: true,
    code: isAbandoned ? 'ELIGIBLE_ABANDONED_EXPIRED' : 'ELIGIBLE_PENDING_EXPIRED',
    reason: isAbandoned
      ? 'Eligible for permanent deletion: unpaid abandoned order older than 48 hours.'
      : 'Eligible for permanent deletion: unpaid pending order older than 48 hours.',
  };
}

/**
 * Determines whether an order carries payment, verification, fulfillment, or
 * commission records that MUST be preserved rather than removed.
 */
export function hasFinancialOrCommissionRecords(
  order: any,
  agentOrder?: any | null,
  docId?: string
): boolean {
  if (!order && !agentOrder) return false;
  const o = order || {};
  const a = agentOrder || {};
  const resolvedId = String(docId || o.firestoreDocId || o.id || '').trim();

  const status = norm(o.status || a.status);
  const paymentStatus = norm(o.paymentStatus || a.paymentStatus);

  // Paid, in-progress, delivered, completed, requires_review, or refunded orders always carry financial history
  if (FINANCIAL_ORDER_STATUS_SET.has(status) || FINANCIAL_PAYMENT_STATUS_SET.has(paymentStatus)) {
    return true;
  }

  // Backend verification, payment timestamp, paid amount, or manual transfer confirmation
  if (o.verifiedByBackend === true || a.verifiedByBackend === true) return true;
  if (Number(o.amountPaid || 0) > 0 || Number(a.amountPaid || 0) > 0) return true;
  if (o.paymentTimestamp || a.paymentTimestamp) return true;
  if (o.momoSentClicked === true || a.momoSentClicked === true) return true;
  if (o.paymentReviewRequired === true || a.paymentReviewRequired === true) return true;

  // Agent commission / profit records must never be destroyed
  if (
    o.profit_credited === true ||
    o.profitAwarded === true ||
    a.profit_credited === true ||
    a.profitAwarded === true
  ) {
    return true;
  }

  // Distinct gateway references (Paystack, Moolre, etc.) indicate an external payment record
  const distinctRefFields = [
    o.paystackReference,
    o.moolreReference,
    o.transactionReference,
    o.externalTransactionId,
    o.paymentReference,
    a.paymentReference,
  ];
  for (const rawRef of distinctRefFields) {
    const ref = String(rawRef || '').trim();
    if (!ref) continue;
    // Ignore auto-generated placeholder where paymentReference equals docId on an unpaid pending/declined order
    if (resolvedId && ref === resolvedId) continue;
    return true;
  }

  return false;
}

/**
 * Builds a non-destructive merge patch to archive (soft-delete) an order while
 * keeping original status, paymentStatus, payment references, amounts, and
 * commission fields completely intact.
 */
export function buildOrderArchivePatch(params: {
  existingOrder: Record<string, any>;
  orderId: string;
  firestoreDocId: string;
  adminEmail: string;
  adminUid: string;
  nowIso: string;
  reason?: string;
}): { patch: Record<string, any>; auditEntry: OrderAuditEntry } {
  const { existingOrder, orderId, firestoreDocId, adminEmail, adminUid, nowIso } = params;
  const reason = String(params.reason || 'admin_deleted').trim() || 'admin_deleted';
  const previousStatus = String(existingOrder.previousStatus || existingOrder.status || '');
  const previousPaymentStatus = String(
    existingOrder.previousPaymentStatus || existingOrder.paymentStatus || ''
  );

  const auditEntry: OrderAuditEntry = {
    action: 'archived',
    orderId,
    firestoreDocId,
    actorEmail: adminEmail,
    actorUid: adminUid,
    timestampIso: nowIso,
    reason,
    previousStatus,
    previousPaymentStatus,
    hadFinancialRecords: true,
  };

  const existingTrail = Array.isArray(existingOrder.auditTrail) ? existingOrder.auditTrail : [];

  return {
    auditEntry,
    patch: {
      isArchived: true,
      archived: true,
      isDeleted: true,
      deleted: true,
      archiveStatus: 'archived',
      deletionMode: 'archived',
      archivedAt: { __firestoreTimestamp: nowIso },
      archivedAtIso: nowIso,
      archivedBy: adminEmail,
      archivedByUid: adminUid,
      archiveReason: reason,
      previousStatus,
      previousPaymentStatus,
      updatedAt: { __firestoreTimestamp: nowIso },
      auditTrail: [...existingTrail.slice(-24), auditEntry],
    },
  };
}
