import { getApiUrl, getOptionalAuthHeaders } from './api';

export type PaymentGatewayChoice = 'paystack' | 'moolre';
export type MoolreChannel = 'MTN' | 'TELECEL' | 'AT';
export type MoolreProductType =
  | 'data'
  | 'pc_game'
  | 'results_checker'
  | 'booking_code'
  | 'efootball'
  | 'airtime'
  | 'agent_unlock';

export interface MoolreConfigResponse {
  success: boolean;
  enabled: boolean;
  configured: boolean;
  channels: Array<{ code: MoolreChannel; label: string; shortLabel: string }>;
  currency: string;
}

export interface MoolreInitPayload {
  productType: MoolreProductType;
  payerPhone: string;
  moolreNetwork: MoolreChannel;
  recipientPhone?: string;
  recipientNetwork?: string;
  bundleId?: string;
  fastDelivery?: boolean;
  fcUserId?: string;
  fcUsername?: string;
  referredBy?: string;
  agentId?: string;
  customerEmail?: string;
  customerName?: string;
  examType?: string;
  quantity?: number;
  bookingCodeId?: string;
  efootballProductId?: string;
  platform?: string;
  accountIdentifier?: string;
  airtimeAmount?: number;
  existingOrderId?: string;
}

export interface MoolrePaymentResponse {
  success: boolean;
  orderId?: string;
  externalref?: string;
  orderAccessToken?: string;
  stage?: 'otp_required' | 'awaiting_pin' | 'paid' | 'failed' | 'pending' | 'review_required';
  paymentStatus?: string;
  fulfillmentStatus?: string;
  status?: string;
  amount?: number;
  channel?: string;
  message?: string;
  code?: string;
  error?: string;
  paymentReviewRequired?: boolean;
  paymentReviewReason?: string;
  unlockedAgent?: boolean;
  bookingCode?: {
    code: string;
    title: string;
    bookmaker: string;
    odds: number;
    price: number;
    reference: string;
  } | null;
}

export function detectGhanaMoolreChannel(phone: string): MoolreChannel | null {
  const digits = String(phone || '').replace(/\D/g, '');
  let local = digits;
  if (local.startsWith('233') && local.length === 12) {
    local = '0' + local.slice(3);
  }
  if (local.length < 3) return null;
  const prefix = local.slice(0, 3);
  if (['024', '025', '053', '054', '055', '059'].includes(prefix)) return 'MTN';
  if (['020', '050'].includes(prefix)) return 'TELECEL';
  if (['026', '027', '056', '057'].includes(prefix)) return 'AT';
  return null;
}

export async function fetchMoolreConfig(): Promise<MoolreConfigResponse | null> {
  try {
    const res = await fetch(getApiUrl('/api/payments/moolre/config'));
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function initializeMoolreCheckout(
  payload: MoolreInitPayload
): Promise<{ ok: boolean; status: number; data: MoolrePaymentResponse }> {
  const headers = await getOptionalAuthHeaders();
  const res = await fetch(getApiUrl('/api/payments/moolre/initialize'), {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as MoolrePaymentResponse;
  return { ok: res.ok, status: res.status, data };
}

export async function submitMoolreOtp(params: {
  orderId: string;
  otpcode: string;
  orderAccessToken?: string;
}): Promise<{ ok: boolean; status: number; data: MoolrePaymentResponse }> {
  const headers = await getOptionalAuthHeaders();
  const res = await fetch(getApiUrl('/api/payments/moolre/verify-otp'), {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  const data = (await res.json().catch(() => ({}))) as MoolrePaymentResponse;
  return { ok: res.ok, status: res.status, data };
}

export async function verifyMoolreStatus(params: {
  orderId: string;
  orderAccessToken?: string;
}): Promise<{ ok: boolean; status: number; data: MoolrePaymentResponse }> {
  const headers = await getOptionalAuthHeaders();
  const res = await fetch(getApiUrl('/api/payments/moolre/verify'), {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  const data = (await res.json().catch(() => ({}))) as MoolrePaymentResponse;
  return { ok: res.ok, status: res.status, data };
}
