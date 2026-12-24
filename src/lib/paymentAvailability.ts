import type { PaymentGatewayChoice } from './moolre';

export type PaymentAvailabilityStatus = 'loading' | 'ready' | 'error';

export interface PaymentGatewayAvailability {
  paystack: boolean;
  moolre: boolean;
  updatedAt?: string | null;
  updatedBy?: string | null;
}

export const DEFAULT_PAYMENT_GATEWAY_AVAILABILITY: PaymentGatewayAvailability = {
  paystack: true,
  moolre: true,
  updatedAt: null,
  updatedBy: null,
};

export const CHECKING_PAYMENT_AVAILABILITY_MESSAGE =
  'Checking payment availability';

export const PAYMENT_AVAILABILITY_ERROR_MESSAGE =
  'Unable to load payment availability. Please try again.';

export const PAYMENTS_UNAVAILABLE_MESSAGE =
  'Payments are temporarily unavailable. Please try again later.';

export const PAYMENT_METHOD_LABELS: Record<PaymentGatewayChoice, string> = {
  paystack: 'Paystack',
  moolre: 'Moolre MoMo',
};

export function normalizePaymentTimestamp(val: any): string | null {
  if (!val) return null;
  if (typeof val === 'string') return val;
  if (typeof val?.toDate === 'function') {
    try {
      return val.toDate().toISOString();
    } catch {
      return null;
    }
  }
  if (typeof val?.seconds === 'number') {
    return new Date(val.seconds * 1000).toISOString();
  }
  return null;
}

export function parsePaymentGatewayAvailabilityDoc(
  data?: Record<string, any> | null
): PaymentGatewayAvailability {
  if (!data) {
    return { ...DEFAULT_PAYMENT_GATEWAY_AVAILABILITY };
  }
  return {
    paystack: data.paystack === false ? false : true,
    moolre: data.moolre === false ? false : true,
    updatedAt: normalizePaymentTimestamp(data.updatedAt),
    updatedBy: data.updatedBy ? String(data.updatedBy) : null,
  };
}

export function parsePaymentMethodsApiResponse(
  ok: boolean,
  data?: Record<string, any> | null
): PaymentGatewayAvailability | null {
  if (!ok || !data || data.success !== true || data.fallback === true) {
    return null;
  }
  if (typeof data.paystack !== 'boolean' || typeof data.moolre !== 'boolean') {
    return null;
  }
  return {
    paystack: data.paystack,
    moolre: data.moolre,
    updatedAt: normalizePaymentTimestamp(data.updatedAt),
    updatedBy: data.updatedBy ? String(data.updatedBy) : null,
  };
}

export function isGatewayAvailable(
  gateway: PaymentGatewayChoice,
  availability: Pick<PaymentGatewayAvailability, 'paystack' | 'moolre'>
): boolean {
  return gateway === 'moolre' ? availability.moolre !== false : availability.paystack !== false;
}

/**
 * Returns the exact checkout display order:
 * - Paystack available, Moolre available   -> ['paystack', 'moolre']
 * - Paystack available, Moolre unavailable -> ['paystack', 'moolre']
 * - Paystack unavailable, Moolre available -> ['moolre', 'paystack']
 * - Both unavailable                       -> ['paystack', 'moolre']
 */
export function getOrderedPaymentGateways(
  availability: Pick<PaymentGatewayAvailability, 'paystack' | 'moolre'>
): PaymentGatewayChoice[] {
  if (!availability.paystack && availability.moolre) {
    return ['moolre', 'paystack'];
  }
  return ['paystack', 'moolre'];
}

export function getDefaultSelectedGateway(
  availability: Pick<PaymentGatewayAvailability, 'paystack' | 'moolre'>
): PaymentGatewayChoice | null {
  if (availability.paystack) return 'paystack';
  if (availability.moolre) return 'moolre';
  return null;
}

export function resolveSelectedGateway(
  current: PaymentGatewayChoice,
  availability: Pick<PaymentGatewayAvailability, 'paystack' | 'moolre'>
): PaymentGatewayChoice | null {
  if (!availability.paystack && !availability.moolre) {
    return null;
  }
  if (isGatewayAvailable(current, availability)) {
    return current;
  }
  return getDefaultSelectedGateway(availability);
}

export function getGatewayUnavailableMessage(
  gateway: PaymentGatewayChoice,
  availability: Pick<PaymentGatewayAvailability, 'paystack' | 'moolre'>
): string {
  const other: PaymentGatewayChoice = gateway === 'paystack' ? 'moolre' : 'paystack';
  if (!isGatewayAvailable(other, availability)) {
    return PAYMENTS_UNAVAILABLE_MESSAGE;
  }
  return `${PAYMENT_METHOD_LABELS[gateway]} is temporarily unavailable. Please select ${PAYMENT_METHOD_LABELS[other]} to complete your order.`;
}
