export const FULFILLMENT_ACTION_STATUSES = new Set([
  'processing',
  'accepted',
  'delivered',
  'completed',
]);

export const TERMINAL_BLOCKED_STATUSES = new Set([
  'declined',
  'cancelled',
  'failed',
]);

export type PaymentGateCode =
  | 'VERIFIED'
  | 'ORDER_MISSING'
  | 'ARCHIVED_ORDER'
  | 'TERMINAL_ORDER_STATE'
  | 'PAYMENT_NOT_VERIFIED'
  | 'UNDERPAID'
  | 'REFERENCE_MISMATCH'
  | 'INVALID_CURRENCY'
  | 'MISSING_EXPECTED_AMOUNT'
  | 'MISSING_PAID_AMOUNT';

export type PaymentGateBadge =
  | 'VERIFIED'
  | 'PAYMENT NOT VERIFIED'
  | 'UNDERPAID'
  | 'REQUIRES REVIEW'
  | 'BLOCKED';

export interface PaymentGateResult {
  allowed: boolean;
  code: PaymentGateCode;
  badge: PaymentGateBadge;
  reason: string;
  expectedAmount: number | null;
  paidAmount: number | null;
  expectedPesewas: number | null;
  paidPesewas: number | null;
  currency: string | null;
  paymentReference: string | null;
}

export interface PaymentGateOptions {
  orderId?: string;
  expectedReference?: string;
}

export function isAgentUnlockOrderRecord(order: any): boolean {
  if (!order || typeof order !== 'object') return false;
  return (
    String(order.serviceType || '').toLowerCase().trim() === 'agent_unlock' ||
    String(order.bundle || '').trim() === 'AGENT ACCESS UNLOCK'
  );
}

export function isArchivedOrderRecord(order: any): boolean {
  if (!order || typeof order !== 'object') return false;
  return (
    order.archived === true ||
    order.deleted === true ||
    order.isDeleted === true ||
    String(order.status || '').toLowerCase().trim() === 'archived' ||
    String(order.status || '').toLowerCase().trim() === 'deleted'
  );
}

/**
 * Parses a strictly positive finite monetary value (GHS) into exact integer pesewas.
 * Fails closed (returns null) for booleans, blanks, NaN, Infinity, zero, or negative values.
 */
export function parsePositivePesewas(raw: unknown): number | null {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  const pesewas = Math.round(num * 100);
  if (!Number.isSafeInteger(pesewas) || pesewas <= 0) return null;
  return pesewas;
}

function formatPesewasToGhs(pesewas: number): string {
  return (pesewas / 100).toFixed(2);
}

function parseDisplayAmount(raw: unknown): number | null {
  const p = parsePositivePesewas(raw);
  return p === null ? null : p / 100;
}

function normalizeRef(val: unknown): string {
  if (typeof val !== 'string' && typeof val !== 'number') return '';
  return String(val).trim();
}

/**
 * Fail-closed payment verification gate for standard customer & agent orders.
 * Enforces:
 * 1. Order exists and is not archived/deleted.
 * 2. Order is not in a terminal blocked state (declined, cancelled, failed).
 * 3. paymentStatus === "success".
 * 4. verifiedByBackend === true (strict boolean).
 * 5. Payment reference is present and matches the order reference/ID (and any gateway reference fields).
 * 6. Currency is explicitly "GHS".
 * 7. Expected amount and verified paid amount are both present positive values.
 * 8. Verified paid amount (integer pesewas) >= expected order amount (integer pesewas).
 */
export function evaluateOrderPaymentGate(
  order: any,
  options: PaymentGateOptions = {}
): PaymentGateResult {
  if (!order || typeof order !== 'object') {
    return {
      allowed: false,
      code: 'ORDER_MISSING',
      badge: 'BLOCKED',
      reason: 'Order record is missing and cannot be processed.',
      expectedAmount: null,
      paidAmount: null,
      expectedPesewas: null,
      paidPesewas: null,
      currency: null,
      paymentReference: null,
    };
  }

  const expectedPesewas = parsePositivePesewas(order.amount);
  const paidPesewas = parsePositivePesewas(order.amountPaid);
  const expectedAmount = expectedPesewas === null ? null : expectedPesewas / 100;
  const paidAmount = paidPesewas === null ? null : paidPesewas / 100;
  const rawCurrency =
    typeof order.currency === 'string' ? order.currency.trim().toUpperCase() : '';
  const currency = rawCurrency || null;
  const paymentReference = normalizeRef(order.paymentReference) || null;

  const base = {
    expectedAmount,
    paidAmount,
    expectedPesewas,
    paidPesewas,
    currency,
    paymentReference,
  };

  if (isArchivedOrderRecord(order)) {
    return {
      ...base,
      allowed: false,
      code: 'ARCHIVED_ORDER',
      badge: 'BLOCKED',
      reason: 'Order is archived or deleted and cannot be accepted, processed, or delivered.',
    };
  }

  const currentStatus = String(order.status || '').toLowerCase().trim();
  const currentFulfillment = String(order.fulfillmentStatus || '').toLowerCase().trim();
  if (
    TERMINAL_BLOCKED_STATUSES.has(currentStatus) ||
    TERMINAL_BLOCKED_STATUSES.has(currentFulfillment)
  ) {
    const label = TERMINAL_BLOCKED_STATUSES.has(currentStatus) ? currentStatus : currentFulfillment;
    return {
      ...base,
      allowed: false,
      code: 'TERMINAL_ORDER_STATE',
      badge: 'BLOCKED',
      reason: `Order is in a terminal state (${label}) and cannot be accepted, processed, or delivered.`,
    };
  }

  const paymentStatus = String(order.paymentStatus ?? '').toLowerCase().trim();
  if (paymentStatus === 'requires_review' || currentStatus === 'requires_review') {
    const isShort = expectedPesewas !== null && paidPesewas !== null && paidPesewas < expectedPesewas;
    const expectedText = expectedPesewas !== null ? `GHS ${formatPesewasToGhs(expectedPesewas)}` : 'unknown';
    const paidText = paidPesewas !== null ? `GHS ${formatPesewasToGhs(paidPesewas)}` : 'unknown';
    return {
      ...base,
      allowed: false,
      code: isShort ? 'UNDERPAID' : 'PAYMENT_NOT_VERIFIED',
      badge: 'REQUIRES REVIEW',
      reason: String(
        order.failureReason ||
          `Payment requires manual review (paid ${paidText}, expected ${expectedText}).`
      ),
    };
  }

  if (paymentStatus === 'underpaid') {
    const expectedText = expectedPesewas !== null ? `GHS ${formatPesewasToGhs(expectedPesewas)}` : 'unknown';
    const paidText = paidPesewas !== null ? `GHS ${formatPesewasToGhs(paidPesewas)}` : 'GHS 0.00';
    return {
      ...base,
      allowed: false,
      code: 'UNDERPAID',
      badge: 'UNDERPAID',
      reason: `Order is underpaid. Verified amount ${paidText} is less than required ${expectedText}.`,
    };
  }

  if (paymentStatus !== 'success') {
    const label = paymentStatus || 'missing';
    return {
      ...base,
      allowed: false,
      code: 'PAYMENT_NOT_VERIFIED',
      badge: 'PAYMENT NOT VERIFIED',
      reason: `Payment status is "${label}". Full backend-verified payment (success) is required.`,
    };
  }

  if (order.verifiedByBackend !== true) {
    return {
      ...base,
      allowed: false,
      code: 'PAYMENT_NOT_VERIFIED',
      badge: 'PAYMENT NOT VERIFIED',
      reason: 'Payment has not been verified by the backend (verifiedByBackend must be true).',
    };
  }

  if (!paymentReference) {
    return {
      ...base,
      allowed: false,
      code: 'REFERENCE_MISMATCH',
      badge: 'PAYMENT NOT VERIFIED',
      reason: 'Missing payment reference. Order cannot be fulfilled without a matching payment reference.',
    };
  }

  const candidateOrderRefs = new Set(
    [
      normalizeRef(options.orderId),
      normalizeRef(order.id),
      normalizeRef(order.reference),
      normalizeRef(order.moolreExternalRef),
    ]
      .filter(Boolean)
      .map((r) => r.toLowerCase())
  );

  if (candidateOrderRefs.size === 0 || !candidateOrderRefs.has(paymentReference.toLowerCase())) {
    return {
      ...base,
      allowed: false,
      code: 'REFERENCE_MISMATCH',
      badge: 'PAYMENT NOT VERIFIED',
      reason: `Payment reference "${paymentReference}" does not match this order's reference.`,
    };
  }

  const externalRefChecks = [
    normalizeRef(options.expectedReference),
    normalizeRef(order.paystackReference),
    normalizeRef(order.verifiedPaymentReference),
    normalizeRef(order.gatewayReference),
  ].filter(Boolean);

  for (const extRef of externalRefChecks) {
    if (extRef.toLowerCase() !== paymentReference.toLowerCase()) {
      return {
        ...base,
        allowed: false,
        code: 'REFERENCE_MISMATCH',
        badge: 'PAYMENT NOT VERIFIED',
        reason: `Recorded payment reference "${paymentReference}" conflicts with gateway reference "${extRef}".`,
      };
    }
  }

  if (currency !== 'GHS') {
    return {
      ...base,
      allowed: false,
      code: 'INVALID_CURRENCY',
      badge: 'PAYMENT NOT VERIFIED',
      reason: `Invalid or missing payment currency (${currency || 'missing'}). Only explicit GHS payments are accepted.`,
    };
  }

  if (expectedPesewas === null) {
    return {
      ...base,
      allowed: false,
      code: 'MISSING_EXPECTED_AMOUNT',
      badge: 'PAYMENT NOT VERIFIED',
      reason: 'Expected order amount is missing or invalid. Failing closed.',
    };
  }

  if (paidPesewas === null) {
    const rawZeroPaid = parseDisplayAmount(order.amountPaid);
    return {
      ...base,
      paidAmount: rawZeroPaid,
      allowed: false,
      code: 'MISSING_PAID_AMOUNT',
      badge: 'PAYMENT NOT VERIFIED',
      reason: `Verified paid amount is missing or zero (required GHS ${formatPesewasToGhs(expectedPesewas)}).`,
    };
  }

  if (paidPesewas < expectedPesewas) {
    return {
      ...base,
      allowed: false,
      code: 'UNDERPAID',
      badge: 'UNDERPAID',
      reason: `Underpayment blocked. Verified amount GHS ${formatPesewasToGhs(paidPesewas)} is less than expected GHS ${formatPesewasToGhs(expectedPesewas)}.`,
    };
  }

  return {
    ...base,
    allowed: true,
    code: 'VERIFIED',
    badge: 'VERIFIED',
    reason: `Verified GHS ${formatPesewasToGhs(paidPesewas)} matches expected GHS ${formatPesewasToGhs(expectedPesewas)}.`,
  };
}

export function isAgentCommissionAlreadyCredited(
  orderData: any,
  agentOrderData?: any
): boolean {
  return Boolean(
    orderData?.profit_credited === true ||
      orderData?.profitAwarded === true ||
      agentOrderData?.profit_credited === true ||
      agentOrderData?.profitAwarded === true
  );
}
