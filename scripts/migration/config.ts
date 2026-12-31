import type {
  FirestoreCollectionName,
  MigrationCollectionSpec,
  MigrationTarget,
} from './types.ts';

export const PRODUCTION_CONFIRMATION_TOKEN = 'I_UNDERSTAND_PRODUCTION_MIGRATION';
export const DEFAULT_DEV_ENDPOINT_ID = 'ep-lively-rain-boqjlzjo';
export const DEFAULT_DEV_DATABASE_NAME = 'neondb';
export const DEFAULT_BATCH_SIZE = 50;
export const MAX_BATCH_SIZE = 250;
export const DEFAULT_MAX_READS = 500;
export const DEFAULT_CHECKPOINT_FILE = 'database/checkpoints/migration-state.json';

/**
 * Foreign-key dependency-ordered migration sequence.
 * Tier 0 collections have zero FK dependencies and are safe to migrate first
 * to relieve Firestore daily read quota errors.
 * Note: ephemeral `moolre_locks` documents are intentionally excluded.
 */
export const MIGRATION_SEQUENCE: MigrationCollectionSpec[] = [
  {
    collection: 'service_status',
    tier: 0,
    targetTables: ['service_availability'],
    dependsOn: [],
    estimatedPriority: 'immediate_quota_relief',
    notes: 'Exactly 7 managed service documents.',
  },
  {
    collection: 'settings',
    tier: 0,
    targetTables: ['app_settings'],
    dependsOn: [],
    estimatedPriority: 'immediate_quota_relief',
    notes: 'Approximately 12 global configuration documents stored losslessly as JSONB.',
  },
  {
    collection: 'bundles',
    tier: 0,
    targetTables: ['products_bundles'],
    dependsOn: [],
    estimatedPriority: 'core_catalog',
  },
  {
    collection: 'efootballProducts',
    tier: 0,
    targetTables: ['products_bundles'],
    dependsOn: [],
    estimatedPriority: 'core_catalog',
  },
  {
    collection: 'booking_codes',
    tier: 0,
    targetTables: ['booking_codes'],
    dependsOn: [],
    estimatedPriority: 'core_catalog',
  },
  {
    collection: 'users',
    tier: 1,
    targetTables: ['customers', 'wallet_balances'],
    dependsOn: [],
    estimatedPriority: 'core_accounts',
    notes: 'Preserves Firebase Auth UIDs and initializes wallet_balances with exact pesewas sync.',
  },
  {
    collection: 'agents',
    tier: 2,
    targetTables: ['agents', 'agent_bundle_prices'],
    dependsOn: ['users', 'bundles'],
    estimatedPriority: 'core_accounts',
    notes: 'Migrates private MoMo/balance fields and normalizes agents.prices map.',
  },
  {
    collection: 'agent_stores',
    tier: 2,
    targetTables: ['agents', 'agent_bundle_prices'],
    dependsOn: ['agents', 'bundles'],
    estimatedPriority: 'core_accounts',
    notes: 'Public storefront price mirror; never overwrites momo_* or profit_balance.',
  },
  {
    collection: 'orders',
    tier: 3,
    targetTables: ['orders', 'payments', 'order_status_history'],
    dependsOn: ['users', 'agents', 'bundles'],
    estimatedPriority: 'core_orders',
    notes: 'Preserves guest orders (customer_id NULL, raw_user_id kept), exact references, and statuses.',
  },
  {
    collection: 'agent_orders',
    tier: 4,
    targetTables: ['agent_orders'],
    dependsOn: ['orders', 'agents'],
    estimatedPriority: 'core_orders',
  },
  {
    collection: 'efootballOrders',
    tier: 4,
    targetTables: ['efootball_orders'],
    dependsOn: ['orders', 'users', 'efootballProducts'],
    estimatedPriority: 'core_orders',
  },
  {
    collection: 'booking_code_purchases',
    tier: 4,
    targetTables: ['booking_code_purchases'],
    dependsOn: ['orders', 'booking_codes', 'users'],
    estimatedPriority: 'core_orders',
  },
  {
    collection: 'booking_code_orders',
    tier: 4,
    targetTables: ['booking_code_purchases'],
    dependsOn: ['orders', 'booking_codes', 'users'],
    estimatedPriority: 'core_orders',
  },
  {
    collection: 'streamAccess',
    tier: 4,
    targetTables: ['stream_access'],
    dependsOn: ['users'],
    estimatedPriority: 'core_orders',
  },
  {
    collection: 'wallet_transactions',
    tier: 4,
    targetTables: ['wallet_transactions'],
    dependsOn: ['users', 'orders'],
    estimatedPriority: 'financial_ledgers',
  },
  {
    collection: 'agent_commissions',
    tier: 4,
    targetTables: ['agent_commissions'],
    dependsOn: ['agents'],
    estimatedPriority: 'financial_ledgers',
    notes: 'Deterministic id = order_id. Never deleted; conflict updates only if newer updated_at.',
  },
  {
    collection: 'profit_requests',
    tier: 4,
    targetTables: ['profit_requests'],
    dependsOn: ['agents'],
    estimatedPriority: 'financial_ledgers',
  },
  {
    collection: 'referrals',
    tier: 4,
    targetTables: ['referrals'],
    dependsOn: ['users', 'orders'],
    estimatedPriority: 'financial_ledgers',
  },
  {
    collection: 'deleted_orders',
    tier: 5,
    targetTables: ['deleted_orders'],
    dependsOn: [],
    estimatedPriority: 'audit_and_history',
    appendOnly: true,
    notes: 'Immutable tombstones; uses ON CONFLICT (id) DO NOTHING.',
  },
  {
    collection: 'unmatched_payments',
    tier: 5,
    targetTables: ['unmatched_payments'],
    dependsOn: [],
    estimatedPriority: 'audit_and_history',
  },
  {
    collection: 'audit_logs',
    tier: 5,
    targetTables: ['audit_logs'],
    dependsOn: [],
    estimatedPriority: 'audit_and_history',
    appendOnly: true,
    notes: 'Immutable audit trail; uses ON CONFLICT (id) DO NOTHING.',
  },
  {
    collection: 'moolre_callback_events',
    tier: 5,
    targetTables: ['payment_callback_events'],
    dependsOn: [],
    estimatedPriority: 'audit_and_history',
  },
  {
    collection: 'complaints',
    tier: 5,
    targetTables: ['support_complaints'],
    dependsOn: ['users'],
    estimatedPriority: 'support',
  },
  {
    collection: 'messages',
    tier: 5,
    targetTables: ['support_messages'],
    dependsOn: ['users'],
    estimatedPriority: 'support',
  },
  {
    collection: 'app_downloads',
    tier: 5,
    targetTables: ['app_downloads'],
    dependsOn: ['users'],
    estimatedPriority: 'support',
  },
];

export const ALL_COLLECTION_NAMES: FirestoreCollectionName[] = MIGRATION_SEQUENCE.map(
  (s) => s.collection
);

export function resolveCollectionSubset(
  requested: string[] | null
): FirestoreCollectionName[] {
  if (!requested || requested.length === 0) {
    return [...ALL_COLLECTION_NAMES];
  }
  const allowed = new Set<string>(ALL_COLLECTION_NAMES);
  const selected = new Set<FirestoreCollectionName>();
  for (const name of requested) {
    const clean = name.trim();
    if (!clean) continue;
    if (!allowed.has(clean)) {
      throw new Error(`Unknown Firestore collection "${clean}".`);
    }
    selected.add(clean as FirestoreCollectionName);
  }
  // Always return in FK-safe sequence regardless of CLI argument ordering.
  return ALL_COLLECTION_NAMES.filter((name) => selected.has(name));
}

export interface TargetResolutionResult {
  connectionString: string;
  endpointId: string;
  hostname: string;
  databaseName: string;
  envKeyUsed: string;
}

/**
 * Resolves the target PostgreSQL connection string strictly without cross-environment fallback.
 * - target='dev': reads NEON_DEV_DATABASE_URL_V2 (or NEON_DEV_DATABASE_URL), never DATABASE_URL,
 *   and enforces endpointId/database match.
 * - target='production': requires explicit confirmation token and refuses dev endpoint.
 */
export function resolveMigrationTargetConnection(params: {
  target: MigrationTarget;
  confirmProduction: string | null;
  expectedDevEndpoint: string;
  expectedDevDb: string;
  env?: NodeJS.ProcessEnv;
}): TargetResolutionResult {
  const env = params.env || process.env;

  if (params.target === 'production') {
    if (params.confirmProduction !== PRODUCTION_CONFIRMATION_TOKEN) {
      throw new Error(
        `Refusing to target production without explicit --confirm-production=${PRODUCTION_CONFIRMATION_TOKEN}.`
      );
    }
    const prodUrl = (env.DATABASE_URL || '').trim();
    if (!prodUrl) {
      throw new Error('DATABASE_URL is not configured for production migration.');
    }
    const parsed = parseSafeUrl(prodUrl, 'DATABASE_URL');
    const endpointId = extractEndpointId(parsed.hostname);
    if (endpointId === params.expectedDevEndpoint) {
      throw new Error(
        'Safety abort: DATABASE_URL points to the development endpoint while --target=production was specified.'
      );
    }
    return {
      connectionString: prodUrl,
      endpointId,
      hostname: parsed.hostname,
      databaseName: parsed.pathname.replace(/^\//, ''),
      envKeyUsed: 'DATABASE_URL',
    };
  }

  // Strictly dev-only: NEVER fall back to DATABASE_URL.
  const v2 = (env.NEON_DEV_DATABASE_URL_V2 || '').trim();
  const v1 = (env.NEON_DEV_DATABASE_URL || '').trim();
  const envKeyUsed = v2 ? 'NEON_DEV_DATABASE_URL_V2' : 'NEON_DEV_DATABASE_URL';
  const devUrl = v2 || v1;

  if (!devUrl) {
    throw new Error(
      'Development database URL is not set (expected NEON_DEV_DATABASE_URL_V2 or NEON_DEV_DATABASE_URL). Never falling back to DATABASE_URL.'
    );
  }

  const parsed = parseSafeUrl(devUrl, envKeyUsed);
  const endpointId = extractEndpointId(parsed.hostname);
  const databaseName = parsed.pathname.replace(/^\//, '');

  if (endpointId !== params.expectedDevEndpoint || databaseName !== params.expectedDevDb) {
    throw new Error(
      `Safety abort: ${envKeyUsed} points to "${endpointId}/${databaseName}", expected "${params.expectedDevEndpoint}/${params.expectedDevDb}".`
    );
  }

  return {
    connectionString: devUrl,
    endpointId,
    hostname: parsed.hostname,
    databaseName,
    envKeyUsed,
  };
}

function parseSafeUrl(raw: string, envKey: string): URL {
  try {
    return new URL(raw);
  } catch {
    throw new Error(`${envKey} is not a valid PostgreSQL connection URI.`);
  }
}

export function extractEndpointId(hostname: string): string {
  const firstLabel = (hostname.split('.')[0] || '').trim().toLowerCase();
  return firstLabel.replace(/-pooler$/, '');
}

export const EXPECTED_MIGRATION_FIREBASE_PROJECT_ID = 'gen-lang-client-0995971216';
export const EXPECTED_MIGRATION_FIREBASE_DATABASE_ID = 'ai-studio-a987bde9-8b24-4701-9f29-ec4c734ab001';

export interface ValidatedFirebaseAdminConfig {
  projectId: string;
  databaseId: string;
  serviceAccount: Record<string, any>;
}

/**
 * Validates the dedicated Firebase migration credential strictly before initializing Firebase Admin.
 * - Reads ONLY FIREBASE_MIGRATION_SERVICE_ACCOUNT (never falls back to FIREBASE_SERVICE_ACCOUNT).
 * - Requires FIREBASE_PROJECT_ID and service account project_id to match gen-lang-client-0995971216.
 * - Requires FIREBASE_DATABASE_ID to match ai-studio-a987bde9-8b24-4701-9f29-ec4c734ab001.
 * - Never includes private keys, client emails, JSON blobs, or database URLs in thrown errors.
 */
export function validateFirebaseAdminConfig(
  env: NodeJS.ProcessEnv = process.env
): ValidatedFirebaseAdminConfig {
  const rawSa = typeof env.FIREBASE_MIGRATION_SERVICE_ACCOUNT === 'string'
    ? env.FIREBASE_MIGRATION_SERVICE_ACCOUNT.trim()
    : '';
  if (!rawSa) {
    throw new Error(
      'Missing FIREBASE_MIGRATION_SERVICE_ACCOUNT. The migration CLI requires a dedicated migration credential and will not fall back to FIREBASE_SERVICE_ACCOUNT.'
    );
  }

  const configuredProjectId = typeof env.FIREBASE_PROJECT_ID === 'string'
    ? env.FIREBASE_PROJECT_ID.trim()
    : '';
  if (!configuredProjectId) {
    throw new Error(
      'Missing FIREBASE_PROJECT_ID. An explicit Firebase project ID is required before initializing Firebase Admin.'
    );
  }
  if (configuredProjectId !== EXPECTED_MIGRATION_FIREBASE_PROJECT_ID) {
    throw new Error(
      `Unexpected FIREBASE_PROJECT_ID="${configuredProjectId}". Expected "${EXPECTED_MIGRATION_FIREBASE_PROJECT_ID}". Aborting before initializing Firebase Admin.`
    );
  }

  const databaseId = typeof env.FIREBASE_DATABASE_ID === 'string'
    ? env.FIREBASE_DATABASE_ID.trim()
    : '';
  if (!databaseId || databaseId === '(default)') {
    throw new Error(
      'Missing or invalid FIREBASE_DATABASE_ID. An explicit named Firestore database ID is required (default database fallback is forbidden).'
    );
  }
  if (databaseId !== EXPECTED_MIGRATION_FIREBASE_DATABASE_ID) {
    throw new Error(
      `Unexpected FIREBASE_DATABASE_ID="${databaseId}". Expected "${EXPECTED_MIGRATION_FIREBASE_DATABASE_ID}". Aborting before initializing Firebase Admin.`
    );
  }

  let parsedSa: unknown;
  try {
    parsedSa = JSON.parse(rawSa);
  } catch {
    throw new Error('FIREBASE_MIGRATION_SERVICE_ACCOUNT is not valid JSON.');
  }

  if (!parsedSa || typeof parsedSa !== 'object' || Array.isArray(parsedSa)) {
    throw new Error('FIREBASE_MIGRATION_SERVICE_ACCOUNT must be a JSON object.');
  }

  const saObj = parsedSa as Record<string, unknown>;
  const saProjectId = typeof saObj.project_id === 'string' ? saObj.project_id.trim() : '';
  const hasClientEmail = typeof saObj.client_email === 'string' && saObj.client_email.trim().length > 0;
  const hasPrivateKey = typeof saObj.private_key === 'string' && saObj.private_key.includes('PRIVATE KEY');

  if (!saProjectId) {
    throw new Error('FIREBASE_MIGRATION_SERVICE_ACCOUNT is missing a valid project_id field.');
  }
  if (!hasClientEmail || !hasPrivateKey) {
    throw new Error('FIREBASE_MIGRATION_SERVICE_ACCOUNT is missing required credential fields.');
  }

  if (saProjectId !== EXPECTED_MIGRATION_FIREBASE_PROJECT_ID) {
    throw new Error(
      `Firebase migration credential project mismatch: FIREBASE_MIGRATION_SERVICE_ACCOUNT belongs to "${saProjectId}", expected "${EXPECTED_MIGRATION_FIREBASE_PROJECT_ID}". Aborting before initializing Firebase Admin.`
    );
  }

  return {
    projectId: EXPECTED_MIGRATION_FIREBASE_PROJECT_ID,
    databaseId: EXPECTED_MIGRATION_FIREBASE_DATABASE_ID,
    serviceAccount: saObj,
  };
}

