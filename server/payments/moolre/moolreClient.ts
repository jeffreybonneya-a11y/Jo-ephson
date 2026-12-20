import axios, { type AxiosInstance } from 'axios';
import {
  MOOLRE_ENDPOINTS,
  getMoolreConfig,
  MoolreConfigError,
  MoolreError,
  type MoolreChannel,
} from './moolreConfig';

export interface MoolreCollectPaymentRequest {
  channel: MoolreChannel;
  payer: string; // Local Ghana phone number, e.g. 0241234567
  amount: string; // Formatted to 2 decimal places, e.g. "10.00"
  externalref: string;
  reference: string;
  otpcode?: string;
  idempotencyKey?: string;
}

export interface MoolreApiResponse<T = any> {
  status?: number | string;
  code?: string;
  message?: string;
  data?: T;
  go?: any;
  meta?: {
    requestid?: string;
    replayed?: boolean;
    notices?: any[];
  };
}

export interface MoolreStatusData {
  txstatus?: number | string;
  txtype?: number | string;
  accountnumber?: string;
  payer?: string;
  payee?: string;
  amount?: string | number;
  value?: string | number;
  currency?: string;
  transactionid?: string | number;
  externalref?: string;
  thirdpartyref?: string;
  ts?: string;
}

export interface MoolreClientInterface {
  collectPayment(payload: MoolreCollectPaymentRequest): Promise<MoolreApiResponse>;
  checkStatus(params: { id: string; idtype?: 1 | 2 }): Promise<MoolreApiResponse<MoolreStatusData>>;
}

export class MoolreTimeoutError extends MoolreError {
  constructor(message = 'Moolre request timed out before receiving a response.') {
    super(message, 504, 'MOOLRE_TIMEOUT', true);
    this.name = 'MoolreTimeoutError';
  }
}

export const moolreHttpClient: AxiosInstance = axios.create({
  timeout: 25000,
  headers: {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  },
  validateStatus: () => true,
});

function requireApiConfig() {
  const cfg = getMoolreConfig();
  if (!cfg.apiUser || !cfg.apiPubKey || !cfg.accountNumber) {
    throw new MoolreConfigError(
      'Moolre Mobile Money is not yet configured on the server. Please try Paystack or contact support.'
    );
  }
  return cfg;
}

function buildAuthHeaders(apiUser: string, apiPubKey: string, idempotencyKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'X-API-USER': apiUser,
    'X-API-PUBKEY': apiPubKey,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (idempotencyKey) {
    const cleanKey = String(idempotencyKey).trim().slice(0, 128);
    if (cleanKey.length > 0) {
      headers['Idempotency-Key'] = cleanKey;
    }
  }
  return headers;
}

export const moolreClient: MoolreClientInterface = {
  async collectPayment(payload: MoolreCollectPaymentRequest): Promise<MoolreApiResponse> {
    const cfg = requireApiConfig();
    const headers = buildAuthHeaders(cfg.apiUser, cfg.apiPubKey, payload.idempotencyKey);

    const requestBody: Record<string, any> = {
      type: 1,
      channel: payload.channel,
      currency: 'GHS',
      payer: payload.payer,
      amount: payload.amount,
      externalref: payload.externalref,
      reference: payload.reference,
      accountnumber: cfg.accountNumber,
    };

    if (payload.otpcode) {
      requestBody.otpcode = String(payload.otpcode).trim();
    }

    try {
      const response = await moolreHttpClient.post(
        MOOLRE_ENDPOINTS.collectPayment,
        requestBody,
        { headers }
      );

      if (response.status >= 500) {
        const msg = response.data?.message || `Moolre gateway returned HTTP ${response.status}.`;
        throw new MoolreError(msg, 502, 'MOOLRE_GATEWAY_5XX', true);
      }

      if (typeof response.data !== 'object' || response.data === null) {
        throw new MoolreError('Moolre returned an invalid response format.', 502, 'MOOLRE_INVALID_RESPONSE', true);
      }

      return response.data as MoolreApiResponse;
    } catch (err: any) {
      if (err instanceof MoolreError) throw err;
      if (err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT' || /timeout/i.test(String(err?.message || ''))) {
        throw new MoolreTimeoutError('The Moolre payment request timed out. Please check your payment status before retrying.');
      }
      throw new MoolreError(
        'Unable to reach the Moolre payment gateway right now. Please try again shortly.',
        502,
        'MOOLRE_NETWORK_ERROR',
        true
      );
    }
  },

  async checkStatus(params: { id: string; idtype?: 1 | 2 }): Promise<MoolreApiResponse<MoolreStatusData>> {
    const cfg = requireApiConfig();
    const headers = buildAuthHeaders(cfg.apiUser, cfg.apiPubKey);

    const requestBody = {
      type: 1,
      idtype: params.idtype ?? 1,
      id: String(params.id || '').trim(),
      accountnumber: cfg.accountNumber,
    };

    try {
      const response = await moolreHttpClient.post(
        MOOLRE_ENDPOINTS.checkStatus,
        requestBody,
        { headers }
      );

      if (response.status >= 500) {
        throw new MoolreError(
          response.data?.message || `Moolre status check returned HTTP ${response.status}.`,
          502,
          'MOOLRE_STATUS_5XX',
          true
        );
      }

      if (typeof response.data !== 'object' || response.data === null) {
        throw new MoolreError('Moolre status check returned an invalid response.', 502, 'MOOLRE_INVALID_RESPONSE', true);
      }

      return response.data as MoolreApiResponse<MoolreStatusData>;
    } catch (err: any) {
      if (err instanceof MoolreError) throw err;
      if (err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT' || /timeout/i.test(String(err?.message || ''))) {
        throw new MoolreTimeoutError('Moolre status check timed out.');
      }
      throw new MoolreError(
        'Could not verify payment status with Moolre right now.',
        502,
        'MOOLRE_STATUS_NETWORK_ERROR',
        true
      );
    }
  },
};
