/**
 * Production Moolre Payment Gateway Configuration
 *
 * Uses official Moolre production API endpoints exclusively.
 * Zero hardcoded credentials, zero sandbox/staging overrides.
 */

export const MOOLRE_PRODUCTION_BASE_URL = 'https://api.moolre.com';

export const MOOLRE_ENDPOINTS = {
  collectPayment: `${MOOLRE_PRODUCTION_BASE_URL}/open/transact/payment`,
  checkStatus: `${MOOLRE_PRODUCTION_BASE_URL}/open/transact/status`,
} as const;

export const MOOLRE_CALLBACK_PATH = '/api/payments/moolre/callback';
export const MOOLRE_PUBLIC_SITE_URL = 'https://kingjdeals.site';

/**
 * Official Moolre callback source IP addresses from Moolre documentation.
 * Used as optional defense-in-depth alongside mandatory HMAC signature verification.
 */
export const MOOLRE_OFFICIAL_CALLBACK_IPS = new Set<string>([
  '174.138.44.22',
  '174.138.40.67',
  '192.241.135.134',
  '2604:a880:400:d1:0:3:4cf0:c001',
  '2604:a880:400:d0::1a77:4001',
  '2604:a880:400:d0::4234:2001',
]);

export type MoolreChannel = 'MTN' | 'TELECEL' | 'AT';

export const SUPPORTED_MOOLRE_CHANNELS: ReadonlyArray<{
  code: MoolreChannel;
  label: string;
  shortLabel: string;
}> = [
  { code: 'MTN', label: 'MTN Mobile Money', shortLabel: 'MTN MoMo' },
  { code: 'TELECEL', label: 'Telecel Cash', shortLabel: 'Telecel' },
  { code: 'AT', label: 'AT Money', shortLabel: 'AT Money' },
];

export function normalizeMoolreChannel(input: unknown): MoolreChannel | null {
  const val = String(input || '').trim().toUpperCase();
  if (!val) return null;
  if (val === 'MTN' || val === 'MTN MOMO' || val === 'MTN MOBILE MONEY' || val === '13') {
    return 'MTN';
  }
  if (val === 'TELECEL' || val === 'TELECEL CASH' || val === 'VODAFONE' || val === 'VODAFONE CASH' || val === '6') {
    return 'TELECEL';
  }
  if (val === 'AT' || val === 'AT MONEY' || val === 'AIRTELTIGO' || val === 'AIRTELTIGO MONEY' || val === 'AIRTEL' || val === 'TIGO' || val === '7') {
    return 'AT';
  }
  return null;
}

export function detectGhanaNetworkChannel(localPhone: string): MoolreChannel | null {
  const p = String(localPhone || '').replace(/\D/g, '');
  if (!/^0\d{9}$/.test(p)) return null;
  const prefix = p.slice(0, 3);
  if (['024', '025', '053', '054', '055', '059'].includes(prefix)) return 'MTN';
  if (['020', '050'].includes(prefix)) return 'TELECEL';
  if (['026', '027', '056', '057'].includes(prefix)) return 'AT';
  return null;
}

export function sanitizeEnvValue(raw: string | undefined): string {
  if (!raw) return '';
  let val = raw.trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

export interface MoolreRuntimeConfig {
  apiUser: string;
  apiPubKey: string;
  accountNumber: string;
  signingSecret: string;
  enforceCallbackIp: boolean;
  trustedCallbackIps: Set<string>;
}

export function getMoolreConfig(): MoolreRuntimeConfig {
  const apiUser = sanitizeEnvValue(process.env.MOOLRE_API_USER);
  const apiPubKey = sanitizeEnvValue(process.env.MOOLRE_API_PUBKEY);
  const accountNumber = sanitizeEnvValue(process.env.MOOLRE_ACCOUNT_NUMBER);
  const signingSecret = sanitizeEnvValue(process.env.MOOLRE_SIGNING_SECRET);
  const enforceCallbackIp = sanitizeEnvValue(process.env.MOOLRE_ENFORCE_CALLBACK_IP).toLowerCase() === 'true';

  const extraIpsRaw = sanitizeEnvValue(process.env.MOOLRE_TRUSTED_CALLBACK_IPS);
  const trustedCallbackIps = new Set<string>(MOOLRE_OFFICIAL_CALLBACK_IPS);
  if (extraIpsRaw) {
    for (const ip of extraIpsRaw.split(',')) {
      const trimmed = ip.trim();
      if (trimmed) trustedCallbackIps.add(trimmed);
    }
  }

  return {
    apiUser,
    apiPubKey,
    accountNumber,
    signingSecret,
    enforceCallbackIp,
    trustedCallbackIps,
  };
}

export function getMissingMoolreEnvVars(config: MoolreRuntimeConfig = getMoolreConfig()): string[] {
  const missing: string[] = [];
  if (!config.apiUser) missing.push('MOOLRE_API_USER');
  if (!config.apiPubKey) missing.push('MOOLRE_API_PUBKEY');
  if (!config.accountNumber) missing.push('MOOLRE_ACCOUNT_NUMBER');
  if (!config.signingSecret) missing.push('MOOLRE_SIGNING_SECRET');
  return missing;
}

export function isMoolreApiConfigured(): boolean {
  const cfg = getMoolreConfig();
  return Boolean(cfg.apiUser && cfg.apiPubKey && cfg.accountNumber);
}

export function isMoolreCallbackConfigured(): boolean {
  const cfg = getMoolreConfig();
  return Boolean(cfg.signingSecret);
}

export function isMoolreFullyConfigured(): boolean {
  return getMissingMoolreEnvVars().length === 0;
}

export class MoolreError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly retryable: boolean;

  constructor(message: string, statusCode = 500, code = 'MOOLRE_ERROR', retryable = false) {
    super(message);
    this.name = 'MoolreError';
    this.statusCode = statusCode;
    this.code = code;
    this.retryable = retryable;
  }
}

export class MoolreConfigError extends MoolreError {
  constructor(message: string) {
    super(message, 503, 'MOOLRE_NOT_CONFIGURED', false);
    this.name = 'MoolreConfigError';
  }
}

export class MoolreStorageUnavailableError extends MoolreError {
  constructor(message = 'Moolre payment storage is temporarily unavailable.') {
    super(message, 503, 'MOOLRE_STORAGE_UNAVAILABLE', true);
    this.name = 'MoolreStorageUnavailableError';
  }
}
