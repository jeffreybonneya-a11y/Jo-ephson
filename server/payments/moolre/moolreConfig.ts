export type MoolreEnvironment = 'sandbox' | 'live';
export type MoolreChannel = 'MTN' | 'TELECEL' | 'AT';
export type MoolreNormalizedTxStatus = 'paid' | 'pending' | 'failed';

export interface MoolreConfig {
    environment: MoolreEnvironment;
    baseUrl: string;
    apiUser: string;
    publicKey: string;
    privateKey: string;
    accountNumber: string;
    signingSecret: string;
    enforceCallbackIp: boolean;
}

export const MOOLRE_SANDBOX_BASE_URL = 'https://sandbox.moolre.com';
export const MOOLRE_LIVE_BASE_URL = 'https://api.moolre.com';

// Official Moolre Payment Callback IPv4 & IPv6 source addresses (docs.moolre.com/api/payments/callback)
export const MOOLRE_CALLBACK_ALLOWED_IPS = new Set<string>([
    '174.138.44.22',
    '174.138.40.67',
    '192.241.135.134',
    '2604:a880:400:d1:0:3:4cf0:c001',
    '2604:a880:400:d0::1a77:4001',
    '2604:a880:400:d0::4234:2001',
]);

export function sanitizeEnvString(raw?: string): string {
    if (!raw) return '';
    let val = raw.trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1).trim();
    }
    return val;
}

export function getMoolreConfig(env: NodeJS.ProcessEnv = process.env): MoolreConfig {
    const rawEnv = sanitizeEnvString(env.MOOLRE_ENVIRONMENT).toLowerCase();
    const environment: MoolreEnvironment =
        rawEnv === 'live' || rawEnv === 'production' ? 'live' : 'sandbox';
    const baseUrl = environment === 'live' ? MOOLRE_LIVE_BASE_URL : MOOLRE_SANDBOX_BASE_URL;

    return {
        environment,
        baseUrl,
        apiUser: sanitizeEnvString(env.MOOLRE_API_USER),
        publicKey: sanitizeEnvString(env.MOOLRE_PUBLIC_KEY),
        privateKey: sanitizeEnvString(env.MOOLRE_PRIVATE_KEY),
        accountNumber: sanitizeEnvString(env.MOOLRE_ACCOUNT_NUMBER),
        signingSecret: sanitizeEnvString(env.MOOLRE_SIGNING_SECRET),
        enforceCallbackIp: sanitizeEnvString(env.MOOLRE_ENFORCE_CALLBACK_IP).toLowerCase() === 'true',
    };
}

export function isMoolreStagingMode(env: NodeJS.ProcessEnv = process.env): boolean {
    return sanitizeEnvString(env.MOOLRE_STAGING_MODE).toLowerCase() === 'true';
}

export function getMoolreStagingAdminEmails(env: NodeJS.ProcessEnv = process.env): string[] {
    const raw = sanitizeEnvString(env.MOOLRE_STAGING_ADMIN_EMAILS);
    if (!raw) return [];
    return raw
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e.includes('@'));
}

export function getMoolreReadiness(config: MoolreConfig = getMoolreConfig()) {
    const missingForCollection: string[] = [];
    if (!config.apiUser) missingForCollection.push('MOOLRE_API_USER');
    if (!config.publicKey) missingForCollection.push('MOOLRE_PUBLIC_KEY');
    if (!config.accountNumber) missingForCollection.push('MOOLRE_ACCOUNT_NUMBER');

    return {
        environment: config.environment,
        stagingMode: isMoolreStagingMode(),
        collectionConfigured: missingForCollection.length === 0,
        callbackConfigured: Boolean(config.signingSecret),
        privateKeyConfigured: Boolean(config.privateKey),
        missingForCollection,
    };
}

/**
 * Normalizes network labels into official Moolre Mobile Money Collection channel codes:
 * 'MTN' | 'TELECEL' | 'AT'
 */
export function normalizeMoolreChannel(input?: string | null): MoolreChannel | null {
    const raw = String(input || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!raw) return null;
    if (raw === 'MTN' || raw.startsWith('MTN')) return 'MTN';
    if (raw === 'TELECEL' || raw === 'VODAFONE' || raw === 'TELECELCASH') return 'TELECEL';
    if (
        raw === 'AT' ||
        raw === 'ATMONEY' ||
        raw === 'AIRTELTIGO' ||
        raw === 'AIRTEL' ||
        raw === 'TIGO'
    ) {
        return 'AT';
    }
    return null;
}

/**
 * Normalizes a Ghanaian phone number into local 0-prefixed 10-digit format required by Moolre payer field.
 */
export function normalizeMoolrePayerPhone(input?: string | null): string | null {
    const digits = String(input || '').replace(/[^0-9]/g, '').trim();
    if (!digits) return null;
    let normalized = digits;
    if (digits.startsWith('233') && digits.length === 12) {
        normalized = '0' + digits.slice(3);
    } else if (digits.length === 9 && !digits.startsWith('0')) {
        normalized = '0' + digits;
    }
    if (!/^0[0-9]{9}$/.test(normalized)) {
        return null;
    }
    return normalized;
}

export function normalizeClientIp(rawIp?: string | null): string {
    const raw = String(rawIp || '').trim();
    if (!raw || raw.includes(',')) {
        return '';
    }
    let ip = raw;
    if (ip.startsWith('[') && ip.includes(']')) {
        const closing = ip.indexOf(']');
        ip = ip.slice(1, closing);
    }
    if (ip.toLowerCase().startsWith('::ffff:')) {
        ip = ip.slice(7);
    }
    return ip.trim().toLowerCase();
}

/**
 * Resolves the callback client IP strictly from Express's trusted-proxy-derived `req.ip`
 * (or the raw socket address fallback) rather than trusting client-supplied `X-Forwarded-For` headers directly.
 */
export function resolveTrustedCallbackIp(req: {
    ip?: string;
    socket?: { remoteAddress?: string | undefined };
}): string {
    return normalizeClientIp(req.ip || req.socket?.remoteAddress || '');
}

export function isOfficialMoolreCallbackIp(rawIp?: string | null): boolean {
    const ip = normalizeClientIp(rawIp);
    if (!ip) return false;
    return MOOLRE_CALLBACK_ALLOWED_IPS.has(ip);
}
