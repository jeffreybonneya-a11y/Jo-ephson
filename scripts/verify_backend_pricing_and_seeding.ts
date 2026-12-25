import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initializeApp } from 'firebase/app';
import { getFirestore, collection, getDocs } from 'firebase/firestore';
import {
  deduplicateActiveBundlesWithAliases,
  getBundleOfferKey,
  isBundleActiveAndValid,
  resolveAgentSavedPriceWithConflicts,
  resolveBundleWholesalePrice,
  resolveServerBundleAndAgentPricing,
  type BundleLike,
} from '../src/lib/bundleCatalogShared';
import { resolveBundleDisplayPricing } from '../src/lib/bundlePricing';
import { roundMoney } from '../src/lib/paymentFees';
import {
  buildDeterministicSeedBundleId,
  getSeedBundlesForCatalog,
  seedBundleCatalogSafely,
} from '../src/server/bundleSeeding';

interface TestResult {
  name: string;
  status: 'PASS' | 'FAIL';
  evidence: string;
}

const results: TestResult[] = [];

async function runTest(name: string, fn: () => string | Promise<string>) {
  try {
    const evidence = await fn();
    results.push({ name, status: 'PASS', evidence });
  } catch (err: any) {
    results.push({ name, status: 'FAIL', evidence: err?.message || String(err) });
  }
}

async function main() {
  // Synthetic catalog covering canonical + active legacy + inactive legacy + override + missing wholesale + variants
  const syntheticCatalog: BundleLike[] = [
    { id: 'mtn40_canonical', network: 'MTN', category: 'MTN', dataAmount: '40GB', name: 'MTN 40GB', price: 165, active: true, createdAt: 1000 },
    { id: 'mtn40_legacy_active_b', network: 'MTN', category: 'MTN', dataAmount: '40GB', name: 'MTN 40GB', price: 165, active: true, createdAt: 2000 },
    { id: 'mtn40_legacy_active_c', network: 'MTN', category: 'MTN', dataAmount: '40GB', name: 'MTN 40GB', price: 165, active: true, createdAt: 3000 },
    { id: 'mtn40_legacy_inactive', network: 'MTN', category: 'MTN', dataAmount: '40GB', name: 'MTN 40GB', price: 165, active: false, createdAt: 500 },
    { id: 'mtn20_legacy', network: 'MTN', category: 'MTN', dataAmount: '20GB', name: 'MTN 20GB', price: 100, active: true, createdAt: 1000 },
    { id: 'mtn20_override', network: 'MTN', category: 'MTN', dataAmount: '20GB', name: 'MTN 20GB', price: 100, wholesalePrice: 90, active: true, createdAt: 2000 },
    { id: 'broken_bundle', network: 'MTN', category: 'MTN', dataAmount: '75GB', name: 'MTN 75GB', price: 0, wholesalePrice: null, active: true, createdAt: 1000 },
    { id: 'fc380_std', network: 'FC Mobile Points', category: 'FC Mobile Points', dataAmount: '380 FC Points', name: '380 FC Points', price: 57, active: true, createdAt: 1000 },
    { id: 'fc380_prem', network: 'FC Mobile Points', category: 'FC Mobile Points', dataAmount: '380 FC Points (Premium)', name: '380 FC Points (Premium)', price: 74, active: true, createdAt: 1000 },
    { id: 'telecel_5gb', network: 'Telecel', category: 'Telecel', dataAmount: '5GB', name: 'Telecel 5GB', price: 25, active: true, createdAt: 1000 },
    { id: 'mtn_deleted', network: 'MTN', category: 'MTN', dataAmount: '99GB', name: 'MTN 99GB', price: 450, active: true, deleted: true, createdAt: 1000 },
    { id: 'mtn_status_inactive', network: 'MTN', category: 'MTN', dataAmount: '88GB', name: 'MTN 88GB', price: 400, active: true, status: 'inactive', createdAt: 1000 },
  ];

  // 1. Canonical ID saved price
  await runTest('Saved price under canonical ID', () => {
    const res = resolveServerBundleAndAgentPricing({
      allBundles: syntheticCatalog,
      bundleId: 'mtn40_canonical',
      agentId: 'agent_1',
      agentPrices: { mtn40_canonical: 175.0 },
    });
    assert.equal(res.canonicalBundleId, 'mtn40_canonical');
    assert.equal(res.wholesalePrice, 162.7);
    assert.equal(res.basePrice, 175);
    assert.equal(res.agentProfit, 12.3);
    assert.equal(res.savedPriceSourceId, 'mtn40_canonical');
    assert.equal(res.pricingConflict, null);
    return `canonical=${res.canonicalBundleId}, wholesale=GHS ${res.wholesalePrice}, base=GHS ${res.basePrice}, profit=GHS ${res.agentProfit}`;
  });

  // 2. Legacy-only saved price (both active and inactive legacy docs)
  await runTest('Saved price under legacy-only ID', () => {
    const activeLegacy = resolveServerBundleAndAgentPricing({
      allBundles: syntheticCatalog,
      bundleId: 'mtn40_canonical',
      agentId: 'agent_legacy_active',
      agentPrices: { mtn40_legacy_active_b: 173.5 },
    });
    assert.equal(activeLegacy.basePrice, 173.5);
    assert.equal(activeLegacy.wholesalePrice, 162.7);
    assert.equal(activeLegacy.agentProfit, 10.8);
    assert.equal(activeLegacy.savedPriceSourceId, 'mtn40_legacy_active_b');

    const inactiveLegacy = resolveServerBundleAndAgentPricing({
      allBundles: syntheticCatalog,
      bundleId: 'mtn40_legacy_inactive',
      agentId: 'agent_legacy_inactive',
      agentPrices: { mtn40_legacy_inactive: 170.0 },
    });
    assert.equal(inactiveLegacy.canonicalBundleId, 'mtn40_canonical');
    assert.equal(inactiveLegacy.basePrice, 170);
    assert.equal(inactiveLegacy.agentProfit, 7.3);
    assert.equal(inactiveLegacy.savedPriceSourceId, 'mtn40_legacy_inactive');
    return `activeLegacy=${activeLegacy.savedPriceSourceId}@${activeLegacy.basePrice} (profit ${activeLegacy.agentProfit}); inactiveLegacy=${inactiveLegacy.savedPriceSourceId}@${inactiveLegacy.basePrice} (profit ${inactiveLegacy.agentProfit})`;
  });

  // 3. Conflicting legacy prices (canonical wins over legacy; active earlier legacy wins over later legacy; neither overwritten)
  await runTest('Conflicting legacy prices resolved deterministically & reported', () => {
    const agentPricesA = { mtn40_canonical: 180, mtn40_legacy_active_b: 172 };
    const snapshotA = JSON.stringify(agentPricesA);
    const conflictA = resolveServerBundleAndAgentPricing({
      allBundles: syntheticCatalog,
      bundleId: 'mtn40_canonical',
      agentId: 'agent_conflict_a',
      agentPrices: agentPricesA,
    });
    assert.equal(conflictA.basePrice, 180);
    assert.equal(conflictA.pricingConflict?.reason, 'canonical_overrides_legacy');
    assert.equal(conflictA.pricingConflict?.conflictingEntries.length, 2);
    assert.equal(JSON.stringify(agentPricesA), snapshotA);

    const agentPricesB = { mtn40_legacy_active_c: 179, mtn40_legacy_active_b: 174, mtn40_legacy_inactive: 170 };
    const conflictBNormal = resolveServerBundleAndAgentPricing({
      allBundles: syntheticCatalog,
      bundleId: 'mtn40_canonical',
      agentId: 'agent_conflict_b',
      agentPrices: agentPricesB,
    });
    const conflictBReversed = resolveServerBundleAndAgentPricing({
      allBundles: [...syntheticCatalog].reverse(),
      bundleId: 'mtn40_legacy_active_c',
      agentId: 'agent_conflict_b',
      agentPrices: agentPricesB,
    });
    assert.equal(conflictBNormal.basePrice, 174);
    assert.equal(conflictBReversed.basePrice, 174);
    assert.equal(conflictBNormal.savedPriceSourceId, 'mtn40_legacy_active_b');
    assert.equal(conflictBNormal.pricingConflict?.reason, 'deterministic_legacy_alias_precedence');
    assert.equal(conflictBNormal.pricingConflict?.conflictingEntries.length, 3);
    return `canonicalVsLegacy=${conflictA.pricingConflict?.selectedSourceId ?? conflictA.savedPriceSourceId}@${conflictA.basePrice}; legacyOnlyWinner=${conflictBNormal.savedPriceSourceId}@${conflictBNormal.basePrice} (order-independent across 3 conflicting entries, map unchanged)`;
  });

  // 4. Explicit override preserved (MTN 20GB GHS 90.00) & missing wholesale never falls back to retail
  await runTest('Explicit override & missing wholesale price handling', () => {
    const mtn20 = resolveServerBundleAndAgentPricing({
      allBundles: syntheticCatalog,
      bundleId: 'mtn20_legacy',
      agentId: 'agent_1',
      agentPrices: { mtn20_legacy: 98 },
    });
    assert.equal(mtn20.canonicalBundleId, 'mtn20_override');
    assert.equal(mtn20.wholesalePrice, 90);
    assert.equal(mtn20.wholesaleSource, 'explicit_override');
    assert.equal(mtn20.agentProfit, 8);

    const missing = resolveServerBundleAndAgentPricing({
      allBundles: syntheticCatalog,
      bundleId: 'broken_bundle',
      agentId: 'agent_1',
      agentPrices: { broken_bundle: 300 },
    });
    assert.equal(missing.wholesalePrice, null);
    assert.equal(missing.wholesalePriceMissing, true);
    assert.equal(missing.wholesaleSource, 'missing');

    // Selling below wholesale floor rejected cleanly
    const belowFloor = resolveServerBundleAndAgentPricing({
      allBundles: syntheticCatalog,
      bundleId: 'mtn40_canonical',
      agentId: 'agent_low',
      agentPrices: { mtn40_canonical: 150 },
    });
    assert.equal(belowFloor.belowWholesaleRejected, true);
    assert.equal(belowFloor.basePrice, 162.7);
    assert.equal(belowFloor.agentProfit, 0);
    return `mtn20Override=GHS ${mtn20.wholesalePrice} (profit ${mtn20.agentProfit}); missingBundle.wholesalePrice=null (flagged missing); belowFloorRejected=${belowFloor.belowWholesaleRejected} (clamped to ${belowFloor.basePrice})`;
  });

  // 5. Two agents with different selling prices for same offer
  await runTest('Two agents with different selling prices stay independent', () => {
    const a1 = resolveServerBundleAndAgentPricing({
      allBundles: syntheticCatalog,
      bundleId: 'mtn40_canonical',
      agentId: 'agent_alpha',
      agentPrices: { mtn40_canonical: 170 },
    });
    const a2 = resolveServerBundleAndAgentPricing({
      allBundles: syntheticCatalog,
      bundleId: 'mtn40_canonical',
      agentId: 'agent_beta',
      agentPrices: { mtn40_legacy_active_b: 185 },
    });
    assert.equal(a1.basePrice, 170);
    assert.equal(a1.agentProfit, 7.3);
    assert.equal(a2.basePrice, 185);
    assert.equal(a2.agentProfit, 22.3);
    return `agent_alpha=GHS ${a1.basePrice} (profit ${a1.agentProfit}); agent_beta=GHS ${a2.basePrice} (profit ${a2.agentProfit})`;
  });

  // 6. Storefront & backend checkout totals and profit match identically (including no custom price + Moolre/Paystack fee)
  await runTest('Storefront and backend checkout totals match with exact profit', () => {
    const catalog = deduplicateActiveBundlesWithAliases(syntheticCatalog);
    const mtn40 = catalog.bundles.find((b) => b.id === 'mtn40_canonical')!;
    const aliases = catalog.aliasMap[mtn40.id!];

    // Agent with custom legacy price between wholesale (162.70) and retail (165.00) -> 164.00
    const agentPrices = { mtn40_legacy_active_b: 164.0 };
    const fe = resolveBundleDisplayPricing(mtn40 as any, {
      agentContext: { prices: agentPrices },
      bundleAliasIds: aliases,
    });
    const be = resolveServerBundleAndAgentPricing({
      allBundles: syntheticCatalog,
      bundleId: mtn40.id,
      agentId: 'agent_mid',
      agentPrices,
    });
    const hiddenFee = 1.3;
    const fastDeliveryFee = 1.0;
    const feTotal = roundMoney(fe.price + fastDeliveryFee + hiddenFee);
    const beTotal = roundMoney(be.basePrice + fastDeliveryFee + hiddenFee);
    assert.equal(fe.wholesalePrice, be.wholesalePrice);
    assert.equal(fe.price, be.basePrice);
    assert.equal(feTotal, beTotal);
    assert.equal(be.agentProfit, 1.3);

    // Agent with NO custom price defaults to wholesale on both storefront and backend
    const feDefault = resolveBundleDisplayPricing(mtn40 as any, {
      agentContext: { prices: {} },
      bundleAliasIds: aliases,
    });
    const beDefault = resolveServerBundleAndAgentPricing({
      allBundles: syntheticCatalog,
      bundleId: mtn40.id,
      agentId: 'agent_default',
      agentPrices: {},
    });
    assert.equal(feDefault.price, 162.7);
    assert.equal(beDefault.basePrice, 162.7);
    assert.equal(beDefault.agentProfit, 0);
    return `custom164: feTotal=GHS ${feTotal} == beTotal=GHS ${beTotal}, wholesale=GHS ${be.wholesalePrice}, profit=GHS ${be.agentProfit}; default: fe=${feDefault.price} == be=${beDefault.basePrice}`;
  });

  // 7. Repeated and concurrent seed attempts (including simulated cross-instance race)
  await runTest('Repeated and concurrent seed attempts create zero duplicates', async () => {
    const store = new Map<string, any>();
    const adapter = {
      listAllBundles: async () => {
        await new Promise((r) => setTimeout(r, 10));
        return Array.from(store.entries()).map(([id, data]) => ({ id, ...data }));
      },
      createBundleIfAbsent: async (docId: string, data: Record<string, any>) => {
        await new Promise((r) => setTimeout(r, 5));
        if (store.has(docId)) return 'already_exists' as const;
        store.set(docId, { ...data });
        return 'created' as const;
      },
    };

    const fcCandidates = getSeedBundlesForCatalog('fc_mobile_points');
    // Fire 5 simultaneous seed calls sharing same in-process lock
    const concurrentRuns = await Promise.all(
      Array.from({ length: 5 }, () =>
        seedBundleCatalogSafely({
          catalogName: 'fc_mobile_points',
          candidates: fcCandidates,
          adapter,
          lockKey: 'test:concurrent',
        })
      )
    );
    const totalCreatedConcurrent = concurrentRuns.reduce((s, r) => s + r.created, 0);
    assert.equal(totalCreatedConcurrent, fcCandidates.length);
    assert.equal(store.size, fcCandidates.length);

    // Repeat run after completion creates 0 new docs
    const repeatRun = await seedBundleCatalogSafely({
      catalogName: 'fc_mobile_points',
      candidates: fcCandidates,
      adapter,
      lockKey: 'test:concurrent',
    });
    assert.equal(repeatRun.created, 0);
    assert.equal(repeatRun.skippedExisting, fcCandidates.length);

    // Simulate cross-instance race bypassing in-process mutex (different lockKey, same deterministic create-only store)
    const crossInstanceCandidates = getSeedBundlesForCatalog('core_mtn');
    const crossRuns = await Promise.all([
      seedBundleCatalogSafely({ catalogName: 'core_mtn', candidates: crossInstanceCandidates, adapter, lockKey: 'instance_a' }),
      seedBundleCatalogSafely({ catalogName: 'core_mtn', candidates: crossInstanceCandidates, adapter, lockKey: 'instance_b' }),
    ]);
    const crossCreated = crossRuns.reduce((s, r) => s + r.created, 0);
    assert.equal(crossCreated, crossInstanceCandidates.length);
    assert.equal(store.size, fcCandidates.length + crossInstanceCandidates.length);

    // Verify deterministic doc IDs match across calls
    const key = getBundleOfferKey({ network: 'FC Mobile Points', dataAmount: '380 FC Points' });
    const keyPrem = getBundleOfferKey({ network: 'FC Mobile Points', dataAmount: '380 FC Points (Premium)' });
    assert.notEqual(buildDeterministicSeedBundleId(key), buildDeterministicSeedBundleId(keyPrem));
    return `5 concurrent FC runs created ${totalCreatedConcurrent}/${fcCandidates.length}; repeat created 0 (skipped ${repeatRun.skippedExisting}); 2 cross-instance MTN runs created ${crossCreated}/${crossInstanceCandidates.length}; total docs=${store.size}`;
  });

  // 8. Distinct variants & inactive offers respected by deduplication and seeding
  await runTest('Distinct variants kept separate & inactive offers excluded/not resurrected', async () => {
    const dedup = deduplicateActiveBundlesWithAliases(syntheticCatalog);
    const activeIds = dedup.bundles.map((b) => b.id);
    assert.ok(activeIds.includes('fc380_std'));
    assert.ok(activeIds.includes('fc380_prem'));
    assert.ok(!activeIds.includes('telecel_5gb'));
    assert.ok(!activeIds.includes('mtn_deleted'));
    assert.ok(!activeIds.includes('mtn_status_inactive'));
    assert.ok(!activeIds.includes('mtn40_legacy_inactive'));

    // Seeding must NOT recreate an intentionally deactivated offer (e.g. MTN 15GB inactive)
    const storeWithInactive = new Map<string, any>([
      ['legacy_mtn15_off', { name: 'MTN 15GB', dataAmount: '15GB', network: 'MTN', category: 'MTN', price: 70, active: false }],
      ['legacy_fc380_off', { name: '380 FC Points', dataAmount: '380 FC Points', network: 'FC Mobile Points', category: 'FC Mobile Points', price: 57, active: true }],
    ]);
    const res = await seedBundleCatalogSafely({
      catalogName: 'mixed',
      candidates: [
        { name: 'MTN 15GB', dataAmount: '15GB', network: 'MTN', category: 'MTN', price: 70, active: true },
        { name: '380 FC Points', dataAmount: '380 FC Points', network: 'FC Mobile Points', category: 'FC Mobile Points', price: 57, active: true },
        { name: '380 FC Points (Premium)', dataAmount: '380 FC Points (Premium)', network: 'FC Mobile Points', category: 'FC Mobile Points', price: 74, active: true },
      ],
      adapter: {
        listAllBundles: async () => Array.from(storeWithInactive.entries()).map(([id, data]) => ({ id, ...data })),
        createBundleIfAbsent: async (docId, data) => {
          if (storeWithInactive.has(docId)) return 'already_exists';
          storeWithInactive.set(docId, data);
          return 'created';
        },
      },
      lockKey: 'test:inactive',
    });
    assert.equal(res.created, 1); // Only 380 FC Points (Premium) created
    assert.equal(res.skippedInactive, 1); // MTN 15GB inactive skipped
    assert.equal(res.skippedExisting, 1); // 380 FC Points standard skipped
    assert.equal(isBundleActiveAndValid({ network: 'Telecel', dataAmount: '5GB', active: true }), false);
    return `fc380 standard & Premium kept separate; Telecel 5GB/deleted/inactive excluded; seed created=${res.created} (Premium only), skippedInactive=${res.skippedInactive}, skippedExisting=${res.skippedExisting}`;
  });

  // 9. Read-only live Firestore audit: check real parity across all 54 active offers & real conflicts in 13 agent_stores
  let liveSummary: any = null;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'firebase-applet-config.json'), 'utf8'));
    const app = initializeApp(cfg, 'readonly-verify-backend-pricing');
    const db = getFirestore(app, cfg.firestoreDatabaseId);
    const [bundlesSnap, agentStoresSnap] = await Promise.all([
      getDocs(collection(db, 'bundles')),
      getDocs(collection(db, 'agent_stores')),
    ]);
    const rawBundles = bundlesSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
    const catalog = deduplicateActiveBundlesWithAliases(rawBundles);
    const mtn20 = catalog.bundles.find((b) => b.network === 'MTN' && /20\s*gb/i.test(String(b.dataAmount || b.name)));
    const mtn40 = catalog.bundles.find((b) => b.network === 'MTN' && /40\s*gb/i.test(String(b.dataAmount || b.name)));

    let mismatches = 0;
    for (const b of catalog.bundles) {
      const feW = resolveBundleDisplayPricing(b as any, { isAgentMode: true, isAgentUser: true }).wholesalePrice;
      const beW = resolveBundleWholesalePrice(b);
      if (beW === null || Math.abs(feW - beW) > 0.001) mismatches++;
    }

    const liveConflicts: any[] = [];
    let legacyOnlyResolvedCount = 0;
    for (const doc of agentStoresSnap.docs) {
      const store = doc.data() as any;
      const prices = store?.prices || {};
      for (const b of catalog.bundles) {
        const saved = resolveAgentSavedPriceWithConflicts(prices, String(b.id), catalog.aliasMap, getBundleOfferKey(b));
        if (saved.price !== undefined && !saved.fromCanonical) legacyOnlyResolvedCount++;
        if (saved.conflict) {
          liveConflicts.push({
            agentStoreId: doc.id,
            agentSlug: store.agent_slug || null,
            offerKey: saved.conflict.offerKey,
            selectedSourceId: saved.conflict.selectedSourceId,
            selectedPrice: saved.conflict.selectedPrice,
            reason: saved.conflict.reason,
            conflictingEntries: saved.conflict.conflictingEntries,
          });
        }
      }
    }

    // Check commission crediting tie to delivery in server.ts
    const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
    const deliveredGuardPresent = serverSrc.includes("if (requestedStatus === 'delivered' && agentIdVal && agentProfitVal > 0 && !isAlreadyCredited)");
    const noClientPriceTrusted = !/req\.body\.(price|amount|wholesalePrice|agentProfit)\b/.test(
      serverSrc.slice(serverSrc.indexOf("app.post('/api/orders/create'"), serverSrc.indexOf('// REST Endpoint: Token-Protected Order Status Retrieval'))
    );

    liveSummary = {
      liveBundlesCount: rawBundles.length,
      uniqueActiveOffers: catalog.bundles.length,
      wholesaleMismatches: mismatches,
      mtn20: mtn20 ? { id: mtn20.id, wholesale: resolveBundleWholesalePrice(mtn20) } : null,
      mtn40: mtn40 ? { id: mtn40.id, wholesale: resolveBundleWholesalePrice(mtn40) } : null,
      agentStoresScanned: agentStoresSnap.size,
      legacyOnlyResolvedCount,
      liveConflictsCount: liveConflicts.length,
      liveConflicts,
      deliveredGuardPresent,
      noClientPriceTrusted,
    };

    results.push({
      name: 'Live read-only parity & conflict audit',
      status: mismatches === 0 && deliveredGuardPresent && noClientPriceTrusted ? 'PASS' : 'FAIL',
      evidence: `uniqueActive=${catalog.bundles.length}, wholesaleMismatches=${mismatches}, mtn20=${liveSummary.mtn20?.wholesale}, mtn40=${liveSummary.mtn40?.wholesale}, legacyOnlyResolved=${legacyOnlyResolvedCount}, liveConflicts=${liveConflicts.length}, commissionOnDelivery=${deliveredGuardPresent}, serverIgnoresClientPrices=${noClientPriceTrusted}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Live read-only parity & conflict audit',
      status: 'FAIL',
      evidence: err?.message || String(err),
    });
  }

  console.log(JSON.stringify({ results, liveSummary }, null, 2));
  const failed = results.filter((r) => r.status === 'FAIL');
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
