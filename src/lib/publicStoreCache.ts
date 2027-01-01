import { collection, doc, onSnapshot } from 'firebase/firestore';
import { db, auth } from './firebase';
import { getApiUrl } from './api';
import { Bundle } from '../types';
import {
  BASELINE_AIRTELTIGO_BUNDLES,
  BASELINE_MTN_BUNDLES,
  BASELINE_TELECEL_BUNDLES,
} from './seoPriceTables';

export const PUBLIC_CACHE_STORAGE_KEY = 'dgn_public_store_cache_v1';
export const CACHE_TTL_MS = 5 * 60 * 1000;
const QUOTA_COOLDOWN_MS = 2 * 60 * 1000;

export function isFirestoreQuotaError(err: unknown): boolean {
  if (!err) return false;
  const code = String((err as any)?.code || '').toLowerCase();
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    code === 'resource-exhausted' ||
    code.includes('resource-exhausted') ||
    msg.includes('quota') ||
    msg.includes('resource-exhausted') ||
    msg.includes('free daily')
  );
}

let quotaCooldownUntil = 0;

export function markFirestoreQuotaExceeded() {
  quotaCooldownUntil = Date.now() + QUOTA_COOLDOWN_MS;
}

export function isFirestoreQuotaCoolingDown(): boolean {
  return Date.now() < quotaCooldownUntil;
}

export function logFirestoreNotice(scope: string, err: unknown) {
  if (isFirestoreQuotaError(err)) {
    markFirestoreQuotaExceeded();
    console.warn(`[${scope}] Firestore daily read quota exceeded; serving cached/fallback data.`);
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  console.warn(`[${scope}] Firestore notice:`, msg);
}

export type PublicSettingDocId =
  | 'announcement'
  | 'results_checker'
  | 'free_data'
  | 'referral_promo'
  | 'agent_store'
  | 'hidden_charges'
  | 'fast_delivery'
  | 'airtime'
  | 'branding'
  | 'efootball_cover';

interface PublicBootstrapPayload {
  fetchedAt: number;
  bundles: Bundle[];
  settings: Partial<Record<PublicSettingDocId, Record<string, any> | null>>;
}

let memoryBootstrap: PublicBootstrapPayload | null = null;
let inFlightBootstrap: Promise<PublicBootstrapPayload> | null = null;
let bootstrapNetworkSucceeded = false;
let bootstrapSatisfied = false;
let lastBootstrapSource: 'none' | 'cache' | 'network' | 'fallback' = 'none';

const settingSubscribers = new Map<PublicSettingDocId, Set<(data: Record<string, any> | null) => void>>();
const liveSettingUnsubs = new Map<PublicSettingDocId, () => void>();

const bundleSubscribers = new Set<(bundles: Bundle[]) => void>();
let liveBundlesUnsub: (() => void) | null = null;
let cachedNormalizedBundles: Bundle[] | null = null;

export function getBaselineFallbackBundles(): Bundle[] {
  return [
    ...BASELINE_MTN_BUNDLES,
    ...BASELINE_TELECEL_BUNDLES,
    ...BASELINE_AIRTELTIGO_BUNDLES,
  ].map((b) => ({
    id: b.id,
    name: `${b.network} ${b.dataAmount}`,
    network: b.network,
    category: b.network,
    dataAmount: b.dataAmount,
    price: b.price,
    active: true,
  })) as Bundle[];
}

import {
  isBundleActiveAndValid,
  getBundleOfferKey,
  deduplicateActiveBundlesWithAliases as sharedDeduplicateActiveBundlesWithAliases,
  getSavedAgentPriceForBundle,
  resolveAgentSavedPriceWithConflicts,
  type DeduplicatedBundleCatalog,
} from './bundleCatalogShared';

export {
  isBundleActiveAndValid,
  getBundleOfferKey,
  getSavedAgentPriceForBundle,
  resolveAgentSavedPriceWithConflicts,
  type DeduplicatedBundleCatalog,
};

/**
 * Returns one canonical active bundle per legitimate offer plus an aliasMap
 * linking each canonical bundle ID to all sibling (active and inactive) Firestore
 * document IDs in deterministic precedence order so previously saved agent prices are preserved.
 */
export function deduplicateActiveBundlesWithAliases(
  rawBundles: Bundle[],
): DeduplicatedBundleCatalog<Bundle> {
  return sharedDeduplicateActiveBundlesWithAliases(rawBundles, getBaselineFallbackBundles());
}

export function filterAndDeduplicateStorefrontBundles(rawBundles: Bundle[]): Bundle[] {
  return deduplicateActiveBundlesWithAliases(rawBundles).bundles;
}

function readLocalBootstrap(): PublicBootstrapPayload | null {
  if (typeof window === 'undefined') return null;
  if (memoryBootstrap && Date.now() - memoryBootstrap.fetchedAt < CACHE_TTL_MS) {
    return memoryBootstrap;
  }
  try {
    const raw = localStorage.getItem(PUBLIC_CACHE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PublicBootstrapPayload;
    if (
      parsed &&
      typeof parsed.fetchedAt === 'number' &&
      Date.now() - parsed.fetchedAt < CACHE_TTL_MS
    ) {
      memoryBootstrap = parsed;
      return parsed;
    }
  } catch {
    // Ignore storage read issues
  }
  return null;
}

function writeLocalBootstrap(payload: PublicBootstrapPayload) {
  memoryBootstrap = payload;
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(PUBLIC_CACHE_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota issues
  }
}

export async function ensurePublicBootstrap(forceRefresh = false): Promise<PublicBootstrapPayload> {
  if (!forceRefresh) {
    const cached = readLocalBootstrap();
    if (cached && Array.isArray(cached.bundles) && cached.bundles.length > 0) {
      bootstrapSatisfied = true;
      lastBootstrapSource = 'cache';
      return cached;
    }
  }

  if (inFlightBootstrap && !forceRefresh) {
    return inFlightBootstrap;
  }

  inFlightBootstrap = (async () => {
    try {
      const res = await fetch(getApiUrl('/api/public/bootstrap'), {
        cache: forceRefresh ? 'no-store' : 'default',
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data?.success) {
          bootstrapNetworkSucceeded = true;
          bootstrapSatisfied = true;
          lastBootstrapSource = 'network';
          const payload: PublicBootstrapPayload = {
            fetchedAt: Date.now(),
            bundles: Array.isArray(data.bundles) ? data.bundles : [],
            settings: data.settings && typeof data.settings === 'object' ? data.settings : {},
          };
          writeLocalBootstrap(payload);
          return payload;
        }
      }
    } catch {
      // Fallback safely below
    }
    const existing = readLocalBootstrap();
    if (existing) {
      lastBootstrapSource = 'cache';
      return existing;
    }
    lastBootstrapSource = 'fallback';
    return {
      fetchedAt: Date.now(),
      bundles: getBaselineFallbackBundles(),
      settings: {},
    };
  })().finally(() => {
    inFlightBootstrap = null;
  });

  return inFlightBootstrap;
}

export function getCachedSetting(docId: PublicSettingDocId): Record<string, any> | null | undefined {
  const cached = readLocalBootstrap();
  if (!cached || !cached.settings) return undefined;
  if (Object.prototype.hasOwnProperty.call(cached.settings, docId)) {
    return cached.settings[docId] ?? null;
  }
  return undefined;
}

export function getCachedBundles(): Bundle[] | null {
  if (cachedNormalizedBundles && cachedNormalizedBundles.length > 0) {
    return cachedNormalizedBundles;
  }
  const cached = readLocalBootstrap();
  if (cached && Array.isArray(cached.bundles) && cached.bundles.length > 0) {
    cachedNormalizedBundles = cached.bundles;
    return cached.bundles;
  }
  return null;
}

function updateCachedSetting(docId: PublicSettingDocId, data: Record<string, any> | null) {
  const current = readLocalBootstrap() || {
    fetchedAt: Date.now(),
    bundles: getCachedBundles() || [],
    settings: {},
  };
  writeLocalBootstrap({
    ...current,
    fetchedAt: Date.now(),
    settings: {
      ...current.settings,
      [docId]: data,
    },
  });
}

export function updateCachedBundles(bundles: Bundle[], refreshTimestamp = true) {
  cachedNormalizedBundles = bundles;
  const existing = readLocalBootstrap();
  const current = existing || {
    fetchedAt: Date.now(),
    bundles: [],
    settings: {},
  };
  writeLocalBootstrap({
    ...current,
    fetchedAt: refreshTimestamp ? Date.now() : current.fetchedAt,
    bundles,
  });
}

function notifySettingSubscribers(docId: PublicSettingDocId, data: Record<string, any> | null) {
  const subs = settingSubscribers.get(docId);
  if (!subs) return;
  subs.forEach((cb) => {
    try {
      cb(data);
    } catch {
      // Ignore subscriber error
    }
  });
}

function notifyBundleSubscribers(bundles: Bundle[]) {
  bundleSubscribers.forEach((cb) => {
    try {
      cb(bundles);
    } catch {
      // Ignore subscriber error
    }
  });
}

function ensureLiveSettingListener(docId: PublicSettingDocId) {
  if (typeof window === 'undefined') return;
  if (liveSettingUnsubs.has(docId) || isFirestoreQuotaCoolingDown()) return;

  try {
    const unsub = onSnapshot(
      doc(db, 'settings', docId),
      (snapshot) => {
        const data = snapshot.exists() ? (snapshot.data() as Record<string, any>) : null;
        updateCachedSetting(docId, data);
        notifySettingSubscribers(docId, data);
      },
      (err) => {
        logFirestoreNotice(`settings/${docId}`, err);
        const existingUnsub = liveSettingUnsubs.get(docId);
        if (existingUnsub) {
          existingUnsub();
          liveSettingUnsubs.delete(docId);
        }
      }
    );
    liveSettingUnsubs.set(docId, unsub);
  } catch (err) {
    logFirestoreNotice(`settings/${docId}`, err);
  }
}

function ensureLiveBundlesListener() {
  if (typeof window === 'undefined') return;
  if (liveBundlesUnsub || isFirestoreQuotaCoolingDown()) return;

  try {
    liveBundlesUnsub = onSnapshot(
      collection(db, 'bundles'),
      (snapshot) => {
        const raw = snapshot.docs.map((d) => ({
          id: d.id,
          ...d.data(),
        })) as Bundle[];
        updateCachedBundles(raw);
        notifyBundleSubscribers(raw);
      },
      (err) => {
        logFirestoreNotice('bundles', err);
        if (liveBundlesUnsub) {
          liveBundlesUnsub();
          liveBundlesUnsub = null;
        }
        const fallback = getCachedBundles() || getBaselineFallbackBundles();
        notifyBundleSubscribers(fallback);
      }
    );
  } catch (err) {
    logFirestoreNotice('bundles', err);
  }
}

export interface PublicSubscribeOptions {
  live?: boolean;
}

/**
 * Subscribe to a public `settings/*` document.
 * By default, customer storefronts hydrate from localStorage SWR + server-cached `/api/public/bootstrap`
 * so browsing visitors use 0 client Firestore read units. Pass `{ live: true }` in Admin/live editors.
 */
export function subscribePublicSetting(
  docId: PublicSettingDocId,
  callback: (data: Record<string, any> | null) => void,
  options?: PublicSubscribeOptions
): () => void {
  let subs = settingSubscribers.get(docId);
  if (!subs) {
    subs = new Set();
    settingSubscribers.set(docId, subs);
  }
  subs.add(callback);

  const cached = getCachedSetting(docId);
  if (cached !== undefined) {
    callback(cached);
  }

  ensurePublicBootstrap().then((bootstrap) => {
    if (!subs?.has(callback)) return;
    if (Object.prototype.hasOwnProperty.call(bootstrap.settings, docId)) {
      callback(bootstrap.settings[docId] ?? null);
    }
    if (options?.live && !isFirestoreQuotaCoolingDown()) {
      ensureLiveSettingListener(docId);
    }
  });

  if (options?.live) {
    ensureLiveSettingListener(docId);
  }

  return () => {
    const currentSubs = settingSubscribers.get(docId);
    if (!currentSubs) return;
    currentSubs.delete(callback);
    if (currentSubs.size === 0) {
      const liveUnsub = liveSettingUnsubs.get(docId);
      if (liveUnsub) {
        liveUnsub();
        liveSettingUnsubs.delete(docId);
      }
    }
  };
}

/**
 * Subscribe to the public `bundles` catalog.
 * Customer storefronts consume server-cached `/api/public/bootstrap` (0 client reads) with
 * automatic fallback to baseline bundles if Firestore is unavailable or quota-limited.
 */
export function subscribePublicBundles(
  callback: (bundles: Bundle[]) => void,
  options?: PublicSubscribeOptions
): () => void {
  bundleSubscribers.add(callback);

  const cached = getCachedBundles();
  if (cached && cached.length > 0) {
    callback(cached);
  }

  ensurePublicBootstrap().then((bootstrap) => {
    if (!bundleSubscribers.has(callback)) return;
    const hasRealBundles = Array.isArray(bootstrap.bundles) && bootstrap.bundles.length > 0;
    const raw = hasRealBundles ? bootstrap.bundles : getBaselineFallbackBundles();
    if (hasRealBundles && lastBootstrapSource === 'network') {
      cachedNormalizedBundles = raw;
    } else if (hasRealBundles && lastBootstrapSource === 'cache') {
      cachedNormalizedBundles = raw;
    }
    callback(raw);

    if (options?.live && !isFirestoreQuotaCoolingDown()) {
      ensureLiveBundlesListener();
    } else if (!bootstrapSatisfied && !bootstrapNetworkSucceeded && !hasRealBundles && !isFirestoreQuotaCoolingDown()) {
      ensureLiveBundlesListener();
    }
  });

  if (options?.live) {
    ensureLiveBundlesListener();
  }

  return () => {
    bundleSubscribers.delete(callback);
    if (bundleSubscribers.size === 0 && liveBundlesUnsub) {
      liveBundlesUnsub();
      liveBundlesUnsub = null;
    }
  };
}

export async function invalidatePublicCatalogCaches(scope: 'all' | 'bundles' | 'settings' = 'all') {
  memoryBootstrap = null;
  cachedNormalizedBundles = null;
  bootstrapSatisfied = false;
  lastBootstrapSource = 'none';
  if (typeof window !== 'undefined') {
    try {
      localStorage.removeItem(PUBLIC_CACHE_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }

  try {
    const user = auth.currentUser;
    if (user && !user.isAnonymous) {
      const token = await user.getIdToken();
      await fetch(getApiUrl('/api/admin/cache/invalidate'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ scope }),
      }).catch(() => {});
    }
  } catch {
    // Best effort cache invalidation
  }
}
