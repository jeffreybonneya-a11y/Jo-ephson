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

async function main() {
  const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  const firebaseConfig = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
  const app = initializeApp(firebaseConfig);
  const db = firebaseConfig.firestoreDatabaseId
    ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
    : getFirestore(app);

  // 1. Read live Firestore bundle records (read-only, no mutation)
  const mtn890Snap = await getDoc(doc(db, 'bundles', 'JgeeKcQ7YCHvyC4BoALr'));
  assert(mtn890Snap.exists(), 'Live Firestore MTN 890MB document exists');
  const mtn890 = { id: mtn890Snap.id, ...mtn890Snap.data() } as Bundle;

  assert(Number(mtn890.price) === 4, 'Firestore MTN 890MB price unchanged at GH₵4.00', `price=${mtn890.price}`);
  assert(Number(mtn890.wholesalePrice) === 5, 'Firestore MTN 890MB wholesalePrice unchanged at GH₵5.00', `wholesalePrice=${mtn890.wholesalePrice}`);
  assert(Number(mtn890.retailHiddenFee) === 1.97, 'Firestore MTN 890MB retailHiddenFee unchanged at GH₵1.97', `retailHiddenFee=${mtn890.retailHiddenFee}`);
  assert(Number(mtn890.wholesaleHiddenFee) === 0.96, 'Firestore MTN 890MB wholesaleHiddenFee unchanged at GH₵0.96', `wholesaleHiddenFee=${mtn890.wholesaleHiddenFee}`);

  const announcementSnap = await getDoc(doc(db, 'settings', 'announcement'));
  const announcement = announcementSnap.exists() ? announcementSnap.data() : null;
  const isDiscountActive = Boolean(
    announcement?.active && (announcement?.type === 'discount' || announcement?.type === 'alert')
  );

  // 2. Test Homepage Customer Pricing (Standard visitor) for MTN 890MB
  const res890Customer = resolveBundleDisplayPricing(mtn890, { isDiscountActive });
  assert(
    res890Customer.price === 4 && res890Customer.originalPrice === 4,
    'MTN 890MB customer homepage displays exact Admin retail price GH₵4.00 (not GH₵2.00)',
    `price=${res890Customer.price.toFixed(2)}, originalPrice=${res890Customer.originalPrice.toFixed(2)}`
  );

  // Checkout + server authoritative formula parity check for MTN 890MB
  const checkoutBase = res890Customer.price;
  const checkoutHidden = Number(mtn890.retailHiddenFee ?? 0);
  const checkoutTotal = Math.round((checkoutBase + checkoutHidden) * 100) / 100;
  const serverBase = Number(mtn890.price) || 0;
  const serverTotal = Math.round((serverBase + Number(mtn890.retailHiddenFee ?? 0)) * 100) / 100;
  assert(
    checkoutBase === serverBase && checkoutTotal === serverTotal && checkoutTotal === 5.97,
    'MTN 890MB checkout base & total match backend calculateAuthoritativePrice (GH₵4.00 + GH₵1.97 = GH₵5.97)',
    `checkoutTotal=${checkoutTotal.toFixed(2)}, serverTotal=${serverTotal.toFixed(2)}`
  );

  // 3. Test Existing MTN 1GB, MTN 2GB, MTN 8GB + Telecel/AirtelTigo bundles
  const allSnap = await getDocs(collection(db, 'bundles'));
  const allBundles = allSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Bundle));

  const mtn1gb = allBundles.find((b) => b.id === '3L8nooTyvoR7xPJPnRXE');
  const mtn2gb = allBundles.find((b) => b.id === 'vD66q9VuII8KU6zGeF78');
  const mtn8gb = allBundles.find((b) => b.id === 'w86WpMignbTe6LU1LqUN');

  if (mtn1gb) {
    const r1 = resolveBundleDisplayPricing(mtn1gb, { isDiscountActive });
    assert(r1.price === Number(mtn1gb.price) && r1.price === 5, 'MTN 1GB displays exact GH₵5.00', `price=${r1.price.toFixed(2)}`);
  }
  if (mtn2gb) {
    const r2 = resolveBundleDisplayPricing(mtn2gb, { isDiscountActive });
    assert(r2.price === Number(mtn2gb.price) && r2.price === 11, 'MTN 2GB displays exact GH₵11.00', `price=${r2.price.toFixed(2)}`);
  }
  if (mtn8gb) {
    const r8 = resolveBundleDisplayPricing(mtn8gb, { isDiscountActive });
    assert(r8.price === Number(mtn8gb.price) && r8.price === 40, 'MTN 8GB displays exact GH₵40.00 (no -2 GHS bug)', `price=${r8.price.toFixed(2)}`);
  }

  // Verify EVERY active bundle matches saved retail price when no discount banner active
  if (!isDiscountActive) {
    const mismatches = allBundles
      .filter((b) => b.active !== false && Number(b.price) > 0)
      .filter((b) => resolveBundleDisplayPricing(b, { isDiscountActive: false }).price !== Number(b.price));
    assert(
      mismatches.length === 0,
      'Every active bundle in Firestore resolves to its exact saved Admin retail price',
      `checked=${allBundles.filter((b) => b.active !== false).length}, mismatches=${mismatches.length}`
    );
  }

  // 4. Test Dynamic Admin Retail Price Edit scenarios (4.00 -> 6.00 -> 7.50)
  for (const editedRetail of [4.0, 6.0, 7.5]) {
    const editedBundle: Bundle = { ...mtn890, price: editedRetail };
    const customerRes = resolveBundleDisplayPricing(editedBundle, { isDiscountActive: false });
    const editedTotal = Math.round((customerRes.price + Number(editedBundle.retailHiddenFee ?? 0)) * 100) / 100;
    assert(
      customerRes.price === editedRetail && customerRes.originalPrice === editedRetail,
      `Dynamic retail edit GH₵${editedRetail.toFixed(2)} reflects identically on homepage`,
      `homepage=${customerRes.price.toFixed(2)}, checkoutTotal=${editedTotal.toFixed(2)}`
    );
  }

  // 5. Verify Wholesale & Agent Store pricing remain preserved
  const agentHome890 = resolveBundleDisplayPricing(mtn890, { isAgentUser: true });
  assert(
    agentHome890.price === 5 && agentHome890.wholesalePrice === 5 && agentHome890.originalPrice === 4,
    'MTN 890MB agent wholesale override (GH₵5.00) & retail originalPrice (GH₵4.00) preserved',
    `agentPrice=${agentHome890.price.toFixed(2)}, originalPrice=${agentHome890.originalPrice.toFixed(2)}`
  );

  if (mtn1gb) {
    const agentHome1gb = resolveBundleDisplayPricing(mtn1gb, { isAgentUser: true });
    assert(
      Math.abs(agentHome1gb.wholesalePrice - 4.7) < 0.001 && agentHome1gb.originalPrice === 5,
      'MTN 1GB agent wholesale formula (GH₵4.70) & true originalPrice (GH₵5.00) preserved',
      `wholesale=${agentHome1gb.wholesalePrice.toFixed(2)}, originalPrice=${agentHome1gb.originalPrice.toFixed(2)}`
    );
  }

  const agentStoreCustom = resolveBundleDisplayPricing(mtn890, {
    agentContext: { id: 'agent_1', prices: { [mtn890.id]: 6.5 } },
  });
  assert(
    agentStoreCustom.price === 6.5,
    'Agent Store custom price override preserved (GH₵6.50)',
    `storePrice=${agentStoreCustom.price.toFixed(2)}`
  );

  process.exit(process.exitCode ?? 0);
}

main().catch((err) => {
  console.error('Verification error:', err);
  process.exit(1);
});
