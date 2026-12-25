import crypto from 'crypto';
import { BundleLike, getBundleOfferKey, isBundleActiveAndValid } from '../lib/bundleCatalogShared';

export type SeedCatalogName = 'core_mtn' | 'core_airteltigo' | 'fc_mobile_points' | 'all';

export interface SeedBundleDefinition {
  name: string;
  dataAmount: string;
  price: number;
  network: string;
  category: string;
  active: boolean;
  packageType?: string;
  offerSlug?: string;
  externalPlanId?: string;
}

export const CORE_MTN_SEED_BUNDLES: ReadonlyArray<SeedBundleDefinition> = [
  { name: 'MTN 15GB', dataAmount: '15GB', price: 70, network: 'MTN', category: 'MTN', active: true },
  { name: 'MTN 20GB', dataAmount: '20GB', price: 100, network: 'MTN', category: 'MTN', active: true },
  { name: 'MTN 25GB', dataAmount: '25GB', price: 110, network: 'MTN', category: 'MTN', active: true },
  { name: 'MTN 30GB', dataAmount: '30GB', price: 130, network: 'MTN', category: 'MTN', active: true },
  { name: 'MTN 40GB', dataAmount: '40GB', price: 165, network: 'MTN', category: 'MTN', active: true },
  { name: 'MTN 50GB', dataAmount: '50GB', price: 250, network: 'MTN', category: 'MTN', active: true },
  { name: 'MTN 100GB', dataAmount: '100GB', price: 500, network: 'MTN', category: 'MTN', active: true },
];

export const CORE_AIRTELTIGO_SEED_BUNDLES: ReadonlyArray<SeedBundleDefinition> = [
  { name: 'AirtelTigo 1GB', dataAmount: '1GB', price: 5, network: 'AirtelTigo', category: 'AirtelTigo', active: true },
  { name: 'AirtelTigo 2GB', dataAmount: '2GB', price: 10, network: 'AirtelTigo', category: 'AirtelTigo', active: true },
  { name: 'AirtelTigo 3GB', dataAmount: '3GB', price: 15, network: 'AirtelTigo', category: 'AirtelTigo', active: true },
  { name: 'AirtelTigo 4GB', dataAmount: '4GB', price: 20, network: 'AirtelTigo', category: 'AirtelTigo', active: true },
  { name: 'AirtelTigo 5GB', dataAmount: '5GB', price: 25, network: 'AirtelTigo', category: 'AirtelTigo', active: true },
  { name: 'AirtelTigo 6GB', dataAmount: '6GB', price: 30, network: 'AirtelTigo', category: 'AirtelTigo', active: true },
  { name: 'AirtelTigo 7GB', dataAmount: '7GB', price: 35, network: 'AirtelTigo', category: 'AirtelTigo', active: true },
  { name: 'AirtelTigo 8GB', dataAmount: '8GB', price: 40, network: 'AirtelTigo', category: 'AirtelTigo', active: true },
];

export const FC_MOBILE_POINTS_SEED_BUNDLES: ReadonlyArray<SeedBundleDefinition> = [
  { network: 'FC Mobile Points', category: 'FC Mobile Points', name: '40 FC Points', dataAmount: '40 FC Points', price: 7.0, active: true },
  { network: 'FC Mobile Points', category: 'FC Mobile Points', name: '100 FC Points', dataAmount: '100 FC Points', price: 15.0, active: true },
  { network: 'FC Mobile Points', category: 'FC Mobile Points', name: '140 FC Points', dataAmount: '140 FC Points', price: 22.0, active: true },
  { network: 'FC Mobile Points', category: 'FC Mobile Points', name: '180 FC Points', dataAmount: '180 FC Points', price: 29.0, active: true },
  { network: 'FC Mobile Points', category: 'FC Mobile Points', name: '220 FC Points', dataAmount: '220 FC Points', price: 36.0, active: true },
  { network: 'FC Mobile Points', category: 'FC Mobile Points', name: '260 FC Points', dataAmount: '260 FC Points', price: 43.0, active: true },
  { network: 'FC Mobile Points', category: 'FC Mobile Points', name: '340 FC Points', dataAmount: '340 FC Points', price: 50.0, active: true },
  { network: 'FC Mobile Points', category: 'FC Mobile Points', name: '380 FC Points', dataAmount: '380 FC Points', price: 57.0, active: true },
  { network: 'FC Mobile Points', category: 'FC Mobile Points', name: '380 FC Points (Premium)', dataAmount: '380 FC Points (Premium)', price: 74.0, active: true },
  { network: 'FC Mobile Points', category: 'FC Mobile Points', name: '420 FC Points', dataAmount: '420 FC Points', price: 81.0, active: true },
  { network: 'FC Mobile Points', category: 'FC Mobile Points', name: '460 FC Points', dataAmount: '460 FC Points', price: 88.0, active: true },
  { network: 'FC Mobile Points', category: 'FC Mobile Points', name: '500 FC Points', dataAmount: '500 FC Points', price: 95.0, active: true },
  { network: 'FC Mobile Points', category: 'FC Mobile Points', name: '540 FC Points', dataAmount: '540 FC Points', price: 102.0, active: true },
  { network: 'FC Mobile Points', category: 'FC Mobile Points', name: '1070 FC Points', dataAmount: '1070 FC Points', price: 142.0, active: true },
  { network: 'FC Mobile Points', category: 'FC Mobile Points', name: '2200 FC Points', dataAmount: '2200 FC Points', price: 280.0, active: true },
  { network: 'FC Mobile Points', category: 'FC Mobile Points', name: '9999 FC Points', dataAmount: '9999 FC Points', price: 1500.0, active: true },
];

export function getSeedBundlesForCatalog(catalog: SeedCatalogName): SeedBundleDefinition[] {
  switch (catalog) {
    case 'core_mtn':
      return [...CORE_MTN_SEED_BUNDLES];
    case 'core_airteltigo':
      return [...CORE_AIRTELTIGO_SEED_BUNDLES];
    case 'fc_mobile_points':
      return [...FC_MOBILE_POINTS_SEED_BUNDLES];
    case 'all':
      return [
        ...CORE_MTN_SEED_BUNDLES,
        ...CORE_AIRTELTIGO_SEED_BUNDLES,
        ...FC_MOBILE_POINTS_SEED_BUNDLES,
      ];
    default:
      return [];
  }
}

/**
 * Generates a deterministic Firestore document ID derived from the shared offer identity key.
 * Combined with create-only precondition (`exists: false`), two concurrent server instances
 * attempting to seed the exact same offer cannot create duplicate documents.
 */
export function buildDeterministicSeedBundleId(offerKey: string): string {
  const hash = crypto.createHash('sha256').update(offerKey).digest('hex').slice(0, 24);
  return `seed_${hash}`;
}

export interface BundleSeedStorageAdapter {
  /** Must return ALL documents in `bundles` (no `limit(1)` or `limit(50)` truncation). */
  listAllBundles: () => Promise<BundleLike[]>;
  /**
   * Must atomically create the document at `docId` ONLY if it does not already exist.
   * Returns `'created'` if inserted, or `'already_exists'` if a concurrent writer won.
   */
  createBundleIfAbsent: (docId: string, data: Record<string, any>) => Promise<'created' | 'already_exists'>;
}

export interface BundleSeedRunResult {
  catalog: string;
  totalRequested: number;
  created: number;
  skippedExisting: number;
  skippedInactive: number;
  skippedConcurrent: number;
  createdKeys: string[];
  skippedKeys: string[];
}

// Shared in-process mutex per logical seed scope so simultaneous requests execute sequentially
const activeSeedLocks = new Map<string, Promise<any>>();

async function withSeedLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const previous = activeSeedLocks.get(lockKey) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  activeSeedLocks.set(lockKey, previous.then(() => current));

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (activeSeedLocks.get(lockKey) === current) {
      activeSeedLocks.delete(lockKey);
    }
  }
}

/**
 * Concurrency-safe, idempotent server-side bundle seeding helper.
 * - Uses full-collection offer key scanning via shared `getBundleOfferKey`.
 * - Respects existing active AND inactive offers (never resurrects/duplicates deactivated items).
 * - Deduplicates items within the requested seed batch itself.
 * - Serializes concurrent in-process runs and uses deterministic `createBundleIfAbsent` IDs
 *   so multi-instance concurrent runs are also safe.
 * - Never deletes or overwrites existing bundle records.
 */
export async function seedBundleCatalogSafely(params: {
  catalogName: string;
  candidates: ReadonlyArray<SeedBundleDefinition>;
  adapter: BundleSeedStorageAdapter;
  lockKey?: string;
}): Promise<BundleSeedRunResult> {
  const lockScope = params.lockKey || 'bundles:seed';
  return withSeedLock(lockScope, async () => {
    const existingBundles = await params.adapter.listAllBundles();
    const activeKeys = new Set<string>();
    const inactiveKeys = new Set<string>();

    for (const existing of existingBundles) {
      if (!existing || typeof existing !== 'object') continue;
      const key = getBundleOfferKey(existing);
      if (!key) continue;
      if (!isBundleActiveAndValid(existing)) {
        inactiveKeys.add(key);
      } else {
        activeKeys.add(key);
      }
    }

    const seenInBatch = new Set<string>();
    const result: BundleSeedRunResult = {
      catalog: params.catalogName,
      totalRequested: params.candidates.length,
      created: 0,
      skippedExisting: 0,
      skippedInactive: 0,
      skippedConcurrent: 0,
      createdKeys: [],
      skippedKeys: [],
    };

    for (const candidate of params.candidates) {
      const offerKey = getBundleOfferKey(candidate);
      if (!offerKey) continue;

      if (seenInBatch.has(offerKey)) {
        result.skippedExisting++;
        result.skippedKeys.push(offerKey);
        continue;
      }
      seenInBatch.add(offerKey);

      if (activeKeys.has(offerKey)) {
        result.skippedExisting++;
        result.skippedKeys.push(offerKey);
        continue;
      }

      if (inactiveKeys.has(offerKey)) {
        // Do not recreate or duplicate offers an admin intentionally deactivated
        result.skippedInactive++;
        result.skippedKeys.push(offerKey);
        continue;
      }

      const deterministicId = buildDeterministicSeedBundleId(offerKey);
      const outcome = await params.adapter.createBundleIfAbsent(deterministicId, {
        ...candidate,
        offerKey,
        seededBy: 'server_idempotent_seed',
      });

      if (outcome === 'created') {
        activeKeys.add(offerKey);
        result.created++;
        result.createdKeys.push(offerKey);
      } else {
        activeKeys.add(offerKey);
        result.skippedConcurrent++;
        result.skippedKeys.push(offerKey);
      }
    }

    return result;
  });
}
