import { roundMoney } from './paymentFees';

export interface BundleLike {
  id?: string;
  name?: string;
  dataAmount?: string;
  network?: string;
  category?: string;
  price?: number | string | null;
  wholesalePrice?: number | string | null;
  packageType?: string | null;
  offerSlug?: string | null;
  externalPlanId?: string | null;
  active?: boolean;
  deleted?: boolean;
  isDeleted?: boolean;
  obsolete?: boolean;
  status?: string | null;
  createdAt?: any;
  [key: string]: any;
}

export interface DeduplicatedBundleCatalog<T extends BundleLike = BundleLike> {
  bundles: T[];
  aliasMap: Record<string, string[]>;
  canonicalByOfferKey: Record<string, T>;
  canonicalIdByDocId: Record<string, string>;
}

export interface AgentPriceConflictEntry {
  bundleId: string;
  price: number;
  isCanonical: boolean;
}

export interface AgentPriceConflict {
  canonicalBundleId: string;
  offerKey: string;
  selectedSourceId: string;
  selectedPrice: number;
  selectedFromCanonical: boolean;
  reason: 'canonical_overrides_legacy' | 'deterministic_legacy_alias_precedence';
  conflictingEntries: AgentPriceConflictEntry[];
}

export interface ResolvedAgentSavedPrice {
  price: number | undefined;
  sourceBundleId: string | null;
  fromCanonical: boolean;
  conflict: AgentPriceConflict | null;
}

export interface ServerBundlePricingResolution {
  bundleDoc: BundleLike | null;
  matchedDocId: string | null;
  canonicalBundleId: string | null;
  offerKey: string | null;
  retailPrice: number;
  wholesalePrice: number | null;
  wholesalePriceMissing: boolean;
  wholesaleSource: 'explicit_override' | 'formula' | 'missing';
  basePrice: number;
  agentPrice: number;
  agentProfit: number;
  savedPriceSourceId: string | null;
  pricingConflict: AgentPriceConflict | null;
  belowWholesaleRejected: boolean;
  aliasIds: string[];
}

export function getBundleCreatedAtMs(b: any): number {
  const c = b?.createdAt;
  if (!c) return Number.MAX_SAFE_INTEGER;
  if (typeof c?.seconds === 'number') return c.seconds * 1000;
  if (typeof c?.toMillis === 'function') return Number(c.toMillis());
  if (c instanceof Date) return c.getTime();
  if (typeof c === 'number') return c;
  if (typeof c === 'string') {
    const parsed = Date.parse(c);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return Number.MAX_SAFE_INTEGER;
}

export function isBundleActiveAndValid(b: any): boolean {
  if (!b || typeof b !== 'object') return false;
  if (b.active === false) return false;
  if (b.deleted === true || b.isDeleted === true || b.obsolete === true) return false;
  const status = String(b.status || '').trim().toLowerCase();
  if (status === 'inactive' || status === 'deleted' || status === 'archived' || status === 'disabled') {
    return false;
  }

  const net = String(b.network || b.category || '').trim().toLowerCase();
  if (net === 'telecel') {
    const amountStr = String(b.dataAmount || b.name || '').trim().toLowerCase();
    if (amountStr.includes('mb')) return false;
    const gbMatch = amountStr.match(/(\d+(?:\.\d+)?)\s*gb/i);
    if (gbMatch) {
      const gbValue = parseFloat(gbMatch[1]);
      if (gbValue < 10) return false;
    }
  }
  return true;
}

/**
 * Builds a strict, normalized offer identity key.
 * Distinct networks, categories, data amounts, variants (e.g. "(Premium)"),
 * packageType, offerSlug, and externalPlanId stay strictly separate so
 * genuinely different offers are never merged.
 */
export function getBundleOfferKey(b: any): string {
  const net = String(b?.network || b?.category || '').trim().toUpperCase().replace(/\s+/g, '');
  let amt = String(b?.dataAmount || b?.name || '').trim();
  amt = amt
    .replace(/^Telecel\s+Data\s+/i, '')
    .replace(/^MTN\s+Data\s+/i, '')
    .replace(/^AirtelTigo\s+Data\s+/i, '');
  const normAmt = amt.toUpperCase().replace(/\s+/g, '');
  const pType = String(b?.packageType || '').trim().toUpperCase().replace(/\s+/g, '');
  const offerSlug = String(b?.offerSlug || '').trim().toUpperCase();
  const externalPlanId = String(b?.externalPlanId || '').trim().toUpperCase();
  return `${net}__${normAmt}__${pType}__${offerSlug}__${externalPlanId}`;
}

function parsePositiveFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num;
}

function parseNonNegativeFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
}

function compareBundleRank(a: BundleLike, b: BundleLike, preferActiveFirst: boolean): number {
  if (preferActiveFirst) {
    const aActive = isBundleActiveAndValid(a) ? 1 : 0;
    const bActive = isBundleActiveAndValid(b) ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
  }

  // 1. Prefer documents with an explicit positive wholesalePrice override (e.g. Admin-configured MTN 20GB = 90)
  const aHasWholesale = parsePositiveFiniteNumber(a?.wholesalePrice) !== null ? 1 : 0;
  const bHasWholesale = parsePositiveFiniteNumber(b?.wholesalePrice) !== null ? 1 : 0;
  if (aHasWholesale !== bHasWholesale) return bHasWholesale - aHasWholesale;

  // 2. Prefer documents with explicit externalPlanId or offerSlug
  const aHasExt = a?.externalPlanId || a?.offerSlug ? 1 : 0;
  const bHasExt = b?.externalPlanId || b?.offerSlug ? 1 : 0;
  if (aHasExt !== bHasExt) return bHasExt - aHasExt;

  // 3. Prefer documents with explicit category set
  const aHasCat = a?.category ? 1 : 0;
  const bHasCat = b?.category ? 1 : 0;
  if (aHasCat !== bHasCat) return bHasCat - aHasCat;

  // 4. Prefer earliest createdAt timestamp for stability
  const aTime = getBundleCreatedAtMs(a);
  const bTime = getBundleCreatedAtMs(b);
  if (aTime !== bTime) return aTime - bTime;

  // 5. Final deterministic tie-breaker by stable document ID
  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

export function pickCanonicalBundle<T extends BundleLike>(candidates: T[]): T {
  const sorted = [...candidates].sort((a, b) => compareBundleRank(a, b, false));
  return sorted[0];
}

/**
 * Returns one canonical active bundle per legitimate offer plus an aliasMap
 * linking each canonical bundle ID to all sibling (active and inactive) Firestore
 * document IDs in deterministic precedence order (active first, then canonical rank).
 */
export function deduplicateActiveBundlesWithAliases<T extends BundleLike>(
  rawBundles: T[],
  fallbackBundles: T[] = []
): DeduplicatedBundleCatalog<T> {
  if (!Array.isArray(rawBundles) || rawBundles.length === 0) {
    return {
      bundles: fallbackBundles,
      aliasMap: {},
      canonicalByOfferKey: {},
      canonicalIdByDocId: {},
    };
  }

  const allByKey = new Map<string, T[]>();
  const activeByKey = new Map<string, T[]>();

  for (const b of rawBundles) {
    if (!b || !b.id) continue;
    const key = getBundleOfferKey(b);
    const allList = allByKey.get(key) || [];
    allList.push(b);
    allByKey.set(key, allList);

    if (isBundleActiveAndValid(b)) {
      const activeList = activeByKey.get(key) || [];
      activeList.push(b);
      activeByKey.set(key, activeList);
    }
  }

  if (activeByKey.size === 0) {
    return {
      bundles: fallbackBundles,
      aliasMap: {},
      canonicalByOfferKey: {},
      canonicalIdByDocId: {},
    };
  }

  const bundles: T[] = [];
  const aliasMap: Record<string, string[]> = {};
  const canonicalByOfferKey: Record<string, T> = {};
  const canonicalIdByDocId: Record<string, string> = {};

  for (const [key, activeCandidates] of activeByKey.entries()) {
    const canonical = pickCanonicalBundle(activeCandidates);
    const canonicalId = String(canonical.id);
    bundles.push(canonical);
    canonicalByOfferKey[key] = canonical;
    canonicalIdByDocId[canonicalId] = canonicalId;

    const siblings = allByKey.get(key) || activeCandidates;
    const sortedSiblingIds: string[] = [];
    const seenIds = new Set<string>([canonicalId]);

    const orderedSiblings = [...siblings].sort((a, b) => compareBundleRank(a, b, true));
    for (const s of orderedSiblings) {
      const sid = String(s?.id || '').trim();
      if (!sid || seenIds.has(sid)) continue;
      seenIds.add(sid);
      sortedSiblingIds.push(sid);
      canonicalIdByDocId[sid] = canonicalId;
    }

    if (sortedSiblingIds.length > 0) {
      aliasMap[canonicalId] = sortedSiblingIds;
    }
  }

  return { bundles, aliasMap, canonicalByOfferKey, canonicalIdByDocId };
}

/**
 * Single source of truth for agent wholesale price resolution across frontend & backend.
 * - Preserves explicit positive `bundle.wholesalePrice` overrides (e.g. MTN 20GB = GHS 90.00).
 * - Applies the exact storefront formula when `wholesalePrice` is unset.
 * - Returns `null` when neither a valid explicit wholesale override nor a positive retail price exists
 *   (never silently substitutes retail price for a missing wholesale price).
 */
export function resolveBundleWholesalePriceDetails(b: BundleLike | null | undefined): {
  wholesalePrice: number | null;
  source: 'explicit_override' | 'formula' | 'missing';
} {
  if (!b || typeof b !== 'object') {
    return { wholesalePrice: null, source: 'missing' };
  }

  // Explicit admin override takes top priority
  const explicitOverride = parsePositiveFiniteNumber(b.wholesalePrice);
  if (explicitOverride !== null) {
    return { wholesalePrice: roundMoney(explicitOverride), source: 'explicit_override' };
  }

  // Formula requires a valid positive authoritative retail price
  const originalPrice = parsePositiveFiniteNumber(b.price);
  if (originalPrice === null) {
    return { wholesalePrice: null, source: 'missing' };
  }

  const network = String(b.network || b.category || '').trim();
  const isFCPackage =
    b.category === 'FC Mobile Points' ||
    b.category === 'FC Mobile Silver' ||
    b.network === 'FC Mobile Points' ||
    b.network === 'FC Mobile Silver';

  const amountStr = String(b.dataAmount || b.name || '');
  const gbMatch = amountStr.match(/(\d+(?:\.\d+)?)\s*GB/i);
  const gbValue = gbMatch ? parseFloat(gbMatch[1]) : 0;

  const isTelecelReduced =
    network === 'Telecel' &&
    ((gbValue >= 1 && gbValue <= 5) || (gbValue >= 10 && gbValue <= 100));

  const wholesaleDeduction = isFCPackage ? 1.0 : isTelecelReduced ? 1.0 : 2.0;
  let wholesalePrice = Math.max(0, originalPrice - wholesaleDeduction);

  // Add +2Ghc to the fallback wholesale prices of MTN (1GB-6GB) in the agent store
  if (network === 'MTN' && gbValue >= 1 && gbValue <= 6) {
    wholesalePrice += 2.0;
  }

  // Deduct 0.30 Ghc from fallback agent wholesale prices for MTN
  if (network === 'MTN') {
    wholesalePrice = Math.max(0, wholesalePrice - 0.3);
  }

  return { wholesalePrice: roundMoney(wholesalePrice), source: 'formula' };
}

export function resolveBundleWholesalePrice(b: BundleLike | null | undefined): number | null {
  return resolveBundleWholesalePriceDetails(b).wholesalePrice;
}

/**
 * Resolves an agent's saved selling price deterministically without mutating or overwriting any key.
 * Precedence:
 *   1. Canonical bundle ID (`pricesMap[canonicalBundleId]`)
 *   2. Legacy sibling alias IDs in deterministic `aliasIds` order (active first, then canonical rank)
 * If any canonical/alias entries contain differing valid prices (> GHS 0.001), returns structured `conflict`.
 */
export function resolveAgentSavedPriceWithConflicts(
  pricesMap: Record<string, any> | undefined | null,
  canonicalBundleId: string,
  aliasMap?: Record<string, string[]>,
  offerKey = ''
): ResolvedAgentSavedPrice {
  if (!pricesMap || typeof pricesMap !== 'object' || !canonicalBundleId) {
    return { price: undefined, sourceBundleId: null, fromCanonical: false, conflict: null };
  }

  const allEntries: AgentPriceConflictEntry[] = [];
  const canonicalVal = parseNonNegativeFiniteNumber(pricesMap[canonicalBundleId]);
  if (canonicalVal !== null) {
    allEntries.push({ bundleId: canonicalBundleId, price: roundMoney(canonicalVal), isCanonical: true });
  }

  const aliases = Array.isArray(aliasMap?.[canonicalBundleId]) ? aliasMap![canonicalBundleId] : [];
  for (const aliasId of aliases) {
    if (!aliasId || aliasId === canonicalBundleId) continue;
    const aliasVal = parseNonNegativeFiniteNumber(pricesMap[aliasId]);
    if (aliasVal !== null) {
      allEntries.push({ bundleId: aliasId, price: roundMoney(aliasVal), isCanonical: false });
    }
  }

  if (allEntries.length === 0) {
    return { price: undefined, sourceBundleId: null, fromCanonical: false, conflict: null };
  }

  const selected = allEntries[0];
  const hasConflict = allEntries.some((entry) => Math.abs(entry.price - selected.price) > 0.001);

  const conflict: AgentPriceConflict | null = hasConflict
    ? {
        canonicalBundleId,
        offerKey,
        selectedSourceId: selected.bundleId,
        selectedPrice: selected.price,
        selectedFromCanonical: selected.isCanonical,
        reason: selected.isCanonical
          ? 'canonical_overrides_legacy'
          : 'deterministic_legacy_alias_precedence',
        conflictingEntries: allEntries,
      }
    : null;

  return {
    price: selected.price,
    sourceBundleId: selected.bundleId,
    fromCanonical: selected.isCanonical,
    conflict,
  };
}

export function getSavedAgentPriceForBundle(
  pricesMap: Record<string, any> | undefined | null,
  canonicalBundleId: string,
  aliasMap?: Record<string, string[]>
): number | undefined {
  return resolveAgentSavedPriceWithConflicts(pricesMap, canonicalBundleId, aliasMap).price;
}

/**
 * Authoritative backend offer & agent pricing resolver.
 * Never reads or trusts client-supplied price/profit values.
 */
export function resolveServerBundleAndAgentPricing(params: {
  allBundles: BundleLike[];
  directBundleDoc?: BundleLike | null;
  bundleId?: string;
  agentId?: string;
  agentPrices?: Record<string, any> | null;
}): ServerBundlePricingResolution {
  const requestedId = String(params.bundleId || '').trim();
  const catalog = deduplicateActiveBundlesWithAliases(params.allBundles || []);

  // Match requested doc directly in catalog snapshot or fallback to provided doc/name lookup
  let matchedDoc: BundleLike | null = null;
  let matchedDocId: string | null = requestedId || null;

  if (requestedId) {
    matchedDoc = (params.allBundles || []).find((d) => String(d?.id || '') === requestedId) || null;
  }
  if (!matchedDoc && params.directBundleDoc) {
    matchedDoc = { ...params.directBundleDoc, id: params.directBundleDoc.id || requestedId || undefined };
  }
  if (!matchedDoc && requestedId) {
    const nameMatch = (params.allBundles || []).find(
      (d) => d?.name && String(d.name).includes(requestedId)
    );
    if (nameMatch) {
      matchedDoc = nameMatch;
      matchedDocId = nameMatch.id ? String(nameMatch.id) : requestedId;
    }
  }

  if (!matchedDoc) {
    return {
      bundleDoc: null,
      matchedDocId,
      canonicalBundleId: null,
      offerKey: null,
      retailPrice: 0,
      wholesalePrice: null,
      wholesalePriceMissing: false,
      wholesaleSource: 'missing',
      basePrice: 0,
      agentPrice: 0,
      agentProfit: 0,
      savedPriceSourceId: null,
      pricingConflict: null,
      belowWholesaleRejected: false,
      aliasIds: [],
    };
  }

  const offerKey = getBundleOfferKey(matchedDoc);
  const canonicalBundle = catalog.canonicalByOfferKey[offerKey] || null;

  // Use canonical active bundle when available so legacy IDs and canonical IDs resolve identically
  const effectiveDoc = canonicalBundle || matchedDoc;
  const canonicalBundleId = effectiveDoc.id ? String(effectiveDoc.id) : matchedDocId;
  const aliasIds = canonicalBundleId ? catalog.aliasMap[canonicalBundleId] || [] : [];

  // Ensure requestedDocId is considered as an alias if it wasn't inside `allBundles` (e.g. fallback lookup)
  const effectiveAliasMap: Record<string, string[]> = { ...catalog.aliasMap };
  if (canonicalBundleId && matchedDocId && matchedDocId !== canonicalBundleId) {
    const existingAliases = effectiveAliasMap[canonicalBundleId] || [];
    if (!existingAliases.includes(matchedDocId)) {
      effectiveAliasMap[canonicalBundleId] = [...existingAliases, matchedDocId];
    }
  }

  const retailPrice = parsePositiveFiniteNumber(effectiveDoc.price) ?? 0;
  const wholesaleDetails = resolveBundleWholesalePriceDetails(effectiveDoc);
  const wholesalePrice = wholesaleDetails.wholesalePrice;
  const wholesalePriceMissing = wholesalePrice === null;

  let basePrice = retailPrice;
  let agentPrice = 0;
  let agentProfit = 0;
  let savedPriceSourceId: string | null = null;
  let pricingConflict: AgentPriceConflict | null = null;
  let belowWholesaleRejected = false;

  if (params.agentId && !wholesalePriceMissing && wholesalePrice !== null) {
    const effectiveCanonicalId = canonicalBundleId || '';
    const saved = resolveAgentSavedPriceWithConflicts(
      params.agentPrices,
      effectiveCanonicalId,
      effectiveAliasMap,
      offerKey
    );
    pricingConflict = saved.conflict;

    if (saved.price !== undefined) {
      if (saved.price >= wholesalePrice) {
        basePrice = roundMoney(saved.price);
        savedPriceSourceId = saved.sourceBundleId;
      } else {
        // Reject custom price below wholesale floor; fall back to wholesale (0 profit)
        basePrice = wholesalePrice;
        belowWholesaleRejected = true;
        savedPriceSourceId = saved.sourceBundleId;
      }
    } else {
      // Match storefront Agent Store fallback when agent has not set a custom price
      basePrice = wholesalePrice;
    }

    agentPrice = roundMoney(basePrice);
    agentProfit = roundMoney(Math.max(0, agentPrice - wholesalePrice));
  }

  return {
    bundleDoc: effectiveDoc,
    matchedDocId,
    canonicalBundleId,
    offerKey,
    retailPrice: roundMoney(retailPrice),
    wholesalePrice,
    wholesalePriceMissing,
    wholesaleSource: wholesaleDetails.source,
    basePrice: roundMoney(basePrice),
    agentPrice,
    agentProfit,
    savedPriceSourceId,
    pricingConflict,
    belowWholesaleRejected,
    aliasIds: effectiveCanonicalAliases(canonicalBundleId, effectiveAliasMap),
  };
}

function effectiveCanonicalAliases(
  canonicalBundleId: string | null,
  aliasMap: Record<string, string[]>
): string[] {
  if (!canonicalBundleId) return [];
  return aliasMap[canonicalBundleId] || [];
}
