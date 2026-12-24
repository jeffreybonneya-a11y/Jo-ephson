export const MOOLRE_PAYMENT_CHARGE = 1.3;
export const MOOLRE_PAYMENT_CHARGE_LABEL = 'Moolre Payment Charge';

export function roundMoney(value: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100) / 100;
}

export function isMoolrePaymentMethod(method?: string | null): boolean {
  return String(method || '').trim().toLowerCase() === 'moolre';
}

export function getPaymentChargeForMethod(params: {
  paymentMethod?: string | null;
  gatewaySpecificCharge: number;
  basePrice?: number;
  skipWhenZeroBase?: boolean;
}): { charge: number; label: string | null; isMoolre: boolean } {
  const isMoolre = isMoolrePaymentMethod(params.paymentMethod);
  if (params.skipWhenZeroBase && (!Number.isFinite(Number(params.basePrice)) || Number(params.basePrice) <= 0)) {
    return { charge: 0, label: null, isMoolre };
  }
  if (isMoolre) {
    return {
      charge: MOOLRE_PAYMENT_CHARGE,
      label: MOOLRE_PAYMENT_CHARGE_LABEL,
      isMoolre: true,
    };
  }
  const existing = Number(params.gatewaySpecificCharge);
  return {
    charge: Number.isFinite(existing) && existing > 0 ? roundMoney(existing) : 0,
    label: null,
    isMoolre: false,
  };
}
