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

const ARCHIVED_STATUS_SET = new Set(['archived', 'deleted']);
const FINANCIAL_ORDER_STATUS_SET = new Set([
  'paid',
  'success',
  'successful',
  'processing',
  'accepted',
  'delivered',
  'completed',
]);
const FINANCIAL_PAYMENT_STATUS_SET = new Set([
  'success',
  'paid',
  'completed',
  'refunded',
  'partially_refunded',
]);

function norm(val: unknown): string {
  return String(val ?? '').trim().toLowerCase();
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
 * Determines whether an order carries payment, verification, fulfillment, or
 * commission records that MUST be preserved via soft-delete archiving rather
 * than permanent document removal.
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

  // Paid, in-progress, delivered, completed, or refunded orders always carry financial history
  if (FINANCIAL_ORDER_STATUS_SET.has(status) || FINANCIAL_PAYMENT_STATUS_SET.has(paymentStatus)) {
    return true;
  }

  // Backend verification, payment timestamp, paid amount, or manual transfer confirmation
  if (o.verifiedByBackend === true || a.verifiedByBackend === true) return true;
  if (Number(o.amountPaid || 0) > 0 || Number(a.amountPaid || 0) > 0) return true;
  if (o.paymentTimestamp || a.paymentTimestamp) return true;
  if (o.momoSentClicked === true) return true;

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
