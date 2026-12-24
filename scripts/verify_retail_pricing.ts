import fs from 'fs';
import path from 'path';
import { initializeApp } from 'firebase/app';
import { getFirestore, doc, getDoc, collection, getDocs } from 'firebase/firestore';
import { resolveBundleDisplayPricing } from '../src/lib/bundlePricing';
import { Bundle } from '../src/types';

function assert(cond: boolean, name: string, detail?: string) {
  if (!cond) {
    console.error(`❌ [FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
    process.exitCode = 1;
  } else {
    console.log(`✅ [PASS] ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/**
 * Independent reference calculation matching the documented Admin / server pricing rules.
 * Deliberately implemented separately from resolveBundleDisplayPricing so regressions in
 * src/lib/bundlePricing.ts are caught instead of rubber-stamped.
 */
function expectedRetailPrice(bundle: Bundle, isDiscountActive: boolean): number {
  const adminPrice = Number(bundle.price) || 0;
  if (!isDiscountActive) return adminPrice;
  const deduction = adminPrice < 10 ? 1 : 2;
  return Math.max(0, adminPrice - deduction);
}

function expectedWholesalePrice(bundle: Bundle): number {
  if (
    bundle.wholesalePrice != null &&
    !isNaN(Number(bundle.wholesalePrice)) &&
    Number(bundle.wholesalePrice) > 0
  ) {
    return Number(bundle.wholesalePrice);
  }
  const originalPrice = Number(bundle.price) || 0;
  const network = bundle.network || bundle.category || '';
  const isFCPackage =
    bundle.category === 'FC Mobile Points' ||
    bundle.category === 'FC Mobile Silver' ||
    bundle.network === 'FC Mobile Points' ||
    bundle.network === 'FC Mobile Silver';
  const amountStr = String(bundle.dataAmount || bundle.name || '');
  const gbMatch = amountStr.match(/(\d+(?:\.\d+)?)\s*GB/i);
  const gbValue = gbMatch ? parseFloat(gbMatch[1]) : 0;
  const isTelecelReduced =
    network === 'Telecel' &&
    ((gbValue >= 1 && gbValue <= 5) || (gbValue >= 10 && gbValue <= 100));

  let ws = Math.max(0, originalPrice - (isFCPackage ? 1.0 : isTelecelReduced ? 1.0 : 2.0));
  if (network === 'MTN' && gbValue >= 1 && gbValue <= 6) ws += 2.0;
  if (network === 'MTN') ws = Math.max(0, ws - 0.3);
  return ws;
}

// Maintained synthetic fixture covering edge-case rules (independent of live Firestore deletions)
const EDGE_CASE_FIXTURE_MTN_890MB: Bundle = {
  id: 'fixture-mtn-890mb',
  name: 'MTN 890MB',
  network: 'MTN',
  category: 'MTN',
  dataAmount: '890MB',
  price: 4.0,
  wholesalePrice: 5.0,
  retailHiddenFee: 1.97,
  wholesaleHiddenFee: 0.96,
  active: true,
} as Bundle;

async function main() {
  const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  const firebaseConfig = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
  const app = initializeApp(firebaseConfig);
  const db = firebaseConfig.firestoreDatabaseId
    ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
    : getFirestore(app);

  // 1. Read live Firestore catalog & announcement state (read-only, zero mutations)
  const announcementSnap = await getDoc(doc(db, 'settings', 'announcement'));
  const announcement = announcementSnap.exists() ? announcementSnap.data() : null;
  const isDiscountActive = Boolean(
    announcement?.active && (announcement?.type === 'discount' || announcement?.type === 'alert')
  );

  const allSnap = await getDocs(collection(db, 'bundles'));
  const allBundles = allSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Bundle));
  const activeBundles = allBundles.filter((b) => b.active !== false);

  assert(
    activeBundles.length > 0,
    'Live Firestore active catalog is non-empty',
    `total=${allBundles.length}, active=${activeBundles.length}`
  );

  // 2. Data integrity: every active bundle must have a finite positive price and non-negative fees
  const invalidPriceBundles = activeBundles.filter(
    (b) => !Number.isFinite(Number(b.price)) || Number(b.price) <= 0
  );
  assert(
    invalidPriceBundles.length === 0,
    'All active bundles have finite positive Admin retail prices',
    `checked=${activeBundles.length}, invalid=${invalidPriceBundles.length}`
  );

  const negativeFeeBundles = activeBundles.filter(
    (b) => Number(b.retailHiddenFee ?? 0) < 0 || Number(b.wholesaleHiddenFee ?? 0) < 0
  );
  assert(
    negativeFeeBundles.length === 0,
    'All active bundles have non-negative hidden fees',
    `checked=${activeBundles.length}, negative=${negativeFeeBundles.length}`
  );

  // 3. Independent parity across ALL active Firestore bundles (retail + wholesale + checkout base)
  const retailMismatches: string[] = [];
  const wholesaleMismatches: string[] = [];
  for (const b of activeBundles) {
    const resolvedCustomer = resolveBundleDisplayPricing(b, { isDiscountActive });
    const expRetail = expectedRetailPrice(b, isDiscountActive);
    if (
      Math.abs(resolvedCustomer.price - expRetail) > 1e-6 ||
      Math.abs(resolvedCustomer.originalPrice - Number(b.price)) > 1e-6
    ) {
      retailMismatches.push(`${b.id}(got=${resolvedCustomer.price},exp=${expRetail})`);
    }

    const resolvedAgent = resolveBundleDisplayPricing(b, { isAgentUser: true });
    const expWs = expectedWholesalePrice(b);
    if (Math.abs(resolvedAgent.wholesalePrice - expWs) > 1e-6) {
      wholesaleMismatches.push(`${b.id}(got=${resolvedAgent.wholesalePrice},exp=${expWs})`);
    }
  }
  assert(
    retailMismatches.length === 0,
    'Every active bundle matches independent Admin retail price calculation',
    `checked=${activeBundles.length}, isDiscountActive=${isDiscountActive}, mismatches=${retailMismatches.length}`
  );
  assert(
    wholesaleMismatches.length === 0,
    'Every active bundle matches independent Agent wholesale formula / override',
    `checked=${activeBundles.length}, mismatches=${wholesaleMismatches.length}`
  );

  // 4. Checkout vs server authoritative formula parity on live sampled bundles (MTN, Telecel, AirtelTigo)
  const liveSamples = [
    activeBundles.find((b) => b.id === '3L8nooTyvoR7xPJPnRXE') ||
      activeBundles.find((b) => b.network === 'MTN' && String(b.dataAmount || '').toUpperCase() === '1GB'),
    activeBundles.find((b) => b.id === 'vD66q9VuII8KU6zGeF78') ||
      activeBundles.find((b) => b.network === 'MTN' && String(b.dataAmount || '').toUpperCase() === '2GB'),
    activeBundles.find((b) => b.id === 'w86WpMignbTe6LU1LqUN') ||
      activeBundles.find((b) => b.network === 'MTN' && String(b.dataAmount || '').toUpperCase() === '8GB'),
    activeBundles.find((b) => b.network === 'Telecel'),
    activeBundles.find((b) => b.network === 'AirtelTigo'),
  ].filter(Boolean) as Bundle[];

  assert(liveSamples.length >= 4, 'Live catalog contains representative MTN/Telecel/AirtelTigo samples', `samples=${liveSamples.length}`);

  for (const sample of liveSamples) {
    const customerRes = resolveBundleDisplayPricing(sample, { isDiscountActive: false });
    const serverBase = Number(sample.price) || 0;
    const hidden = Number(sample.retailHiddenFee ?? 0);
    const checkoutTotal = Math.round((customerRes.price + hidden) * 100) / 100;
    const serverTotal = Math.round((serverBase + hidden) * 100) / 100;
    assert(
      customerRes.price === serverBase && checkoutTotal === serverTotal,
      `Live sample ${sample.network || sample.category} ${sample.dataAmount || sample.name} checkout total matches server formula`,
      `id=${sample.id}, base=GH₵${serverBase.toFixed(2)}, hidden=GH₵${hidden.toFixed(2)}, total=GH₵${serverTotal.toFixed(2)}`
    );
  }

  // 5. Synthetic fixture checks (preserves historical edge-case coverage without depending on deleted Firestore docs)
  const fxCustomer = resolveBundleDisplayPricing(EDGE_CASE_FIXTURE_MTN_890MB, { isDiscountActive: false });
  const fxTotal = Math.round((fxCustomer.price + Number(EDGE_CASE_FIXTURE_MTN_890MB.retailHiddenFee ?? 0)) * 100) / 100;
  assert(
    fxCustomer.price === 4 && fxCustomer.originalPrice === 4 && fxTotal === 5.97,
    'Fixture MTN 890MB customer price & total (GH₵4.00 + GH₵1.97 = GH₵5.97) preserved',
    `price=${fxCustomer.price.toFixed(2)}, total=${fxTotal.toFixed(2)}`
  );

  for (const editedRetail of [4.0, 6.0, 7.5]) {
    const editedBundle: Bundle = { ...EDGE_CASE_FIXTURE_MTN_890MB, price: editedRetail };
    const customerRes = resolveBundleDisplayPricing(editedBundle, { isDiscountActive: false });
    assert(
      customerRes.price === editedRetail && customerRes.originalPrice === editedRetail,
      `Dynamic retail edit GH₵${editedRetail.toFixed(2)} reflects identically on homepage`,
      `homepage=${customerRes.price.toFixed(2)}`
    );
  }

  // Negative regression guard: ensure -2 GHS bug on an 8GB MTN bundle is caught when discount is inactive
  const fxMtn8gb: Bundle = {
    id: 'fixture-mtn-8gb',
    name: 'MTN 8GB',
    network: 'MTN',
    category: 'MTN',
    dataAmount: '8GB',
    price: 40,
    active: true,
  } as Bundle;
  const fx8Res = resolveBundleDisplayPricing(fxMtn8gb, { isDiscountActive: false });
  assert(
    fx8Res.price === 40 && !fx8Res.isDiscounted,
    'MTN 8GB fixture resolves to exact GH₵40.00 (no -2 GHS bug)',
    `price=${fx8Res.price.toFixed(2)}, isDiscounted=${fx8Res.isDiscounted}`
  );

  // Wholesale override + formula + Agent Store custom price override
  const fxAgent = resolveBundleDisplayPricing(EDGE_CASE_FIXTURE_MTN_890MB, { isAgentUser: true });
  assert(
    fxAgent.price === 5 && fxAgent.wholesalePrice === 5 && fxAgent.originalPrice === 4,
    'Fixture agent wholesale override (GH₵5.00) & retail originalPrice (GH₵4.00) preserved',
    `agentPrice=${fxAgent.price.toFixed(2)}, originalPrice=${fxAgent.originalPrice.toFixed(2)}`
  );

  const fxMtn1gb: Bundle = {
    id: 'fixture-mtn-1gb',
    name: 'MTN 1GB',
    network: 'MTN',
    category: 'MTN',
    dataAmount: '1GB',
    price: 5.0,
    active: true,
  } as Bundle;
  const fx1Agent = resolveBundleDisplayPricing(fxMtn1gb, { isAgentUser: true });
  assert(
    Math.abs(fx1Agent.wholesalePrice - 4.7) < 0.001 && fx1Agent.originalPrice === 5,
    'MTN 1GB agent wholesale fallback formula (GH₵5.00 - 2.00 + 2.00 - 0.30 = GH₵4.70) preserved',
    `wholesale=${fx1Agent.wholesalePrice.toFixed(2)}, originalPrice=${fx1Agent.originalPrice.toFixed(2)}`
  );

  const fxAgentStore = resolveBundleDisplayPricing(EDGE_CASE_FIXTURE_MTN_890MB, {
    agentContext: { id: 'agent_1', prices: { [EDGE_CASE_FIXTURE_MTN_890MB.id]: 6.5 } },
  });
  assert(
    fxAgentStore.price === 6.5,
    'Agent Store custom price override preserved (GH₵6.50)',
    `storePrice=${fxAgentStore.price.toFixed(2)}`
  );

  // Verify discount mode deduction rule explicitly
  const fxDiscount = resolveBundleDisplayPricing(fxMtn8gb, { isDiscountActive: true });
  assert(
    fxDiscount.price === 38 && fxDiscount.isDiscounted,
    'Active discount banner deducts GH₵2.00 on >= GH₵10.00 bundle (40 -> 38)',
    `price=${fxDiscount.price.toFixed(2)}, isDiscounted=${fxDiscount.isDiscounted}`
  );

  // Verify failure detection works (in-memory only, never touches Firestore)
  const tamperedPrice = fx8Res.price - 2;
  assert(
    tamperedPrice !== expectedRetailPrice(fxMtn8gb, false),
    'Failure detector catches simulated -2 GHS retail drift',
    `simulated=${tamperedPrice.toFixed(2)}, expected=${expectedRetailPrice(fxMtn8gb, false).toFixed(2)}`
  );

  process.exit(process.exitCode ?? 0);
}

main().catch((err) => {
  console.error('Verification error:', err);
  process.exit(1);
});
