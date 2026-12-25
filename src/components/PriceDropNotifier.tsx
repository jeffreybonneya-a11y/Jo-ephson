import { useEffect, useRef } from 'react';
import { collection, query, where, getDocs, limit } from 'firebase/firestore';
import { db, auth } from '../lib/firebase';
import { toast } from 'sonner';
import {
  ensurePublicBootstrap,
  getCachedBundles,
  isFirestoreQuotaCoolingDown,
  logFirestoreNotice,
} from '../lib/publicStoreCache';

const PRICE_DROP_CHECK_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export default function PriceDropNotifier() {
  const hasNotified = useRef(false);

  useEffect(() => {
    const checkPriceDrops = async () => {
      if (!auth.currentUser || hasNotified.current || isFirestoreQuotaCoolingDown()) return;
      const userId = auth.currentUser.uid;
      const cooldownKey = `dgn_price_drop_checked_${userId}`;
      try {
        const lastCheckedRaw = localStorage.getItem(cooldownKey);
        if (lastCheckedRaw && Date.now() - Number(lastCheckedRaw) < PRICE_DROP_CHECK_COOLDOWN_MS) {
          hasNotified.current = true;
          return;
        }
      } catch {
        // Ignore storage read errors
      }
      hasNotified.current = true;

      try {
        const storageKey = `notified_price_drops_${userId}`;
        const notifiedPrices: Record<string, number> = JSON.parse(localStorage.getItem(storageKey) || '{}');

        // 1. Bounded recent user orders read
        const ordersRef = collection(db, 'orders');
        const qOrders = query(ordersRef, where('userId', '==', userId), limit(25));
        const ordersSnap = await getDocs(qOrders);

        try {
          localStorage.setItem(cooldownKey, String(Date.now()));
        } catch {
          // Ignore storage write errors
        }

        if (ordersSnap.empty) return;

        const lowestPurchasedPrice: Record<string, number> = {};
        ordersSnap.forEach((docSnap) => {
          const data = docSnap.data();
          if (data.bundle && data.amount) {
            const prevPrice = lowestPurchasedPrice[data.bundle];
            if (prevPrice === undefined || data.amount < prevPrice) {
              lowestPurchasedPrice[data.bundle] = data.amount;
            }
          }
        });

        // 2. Reuse cached bundles from bootstrap (0 Firestore reads)
        let bundlesList = getCachedBundles();
        if (!bundlesList || bundlesList.length === 0) {
          const bootstrap = await ensurePublicBootstrap();
          bundlesList = bootstrap.bundles;
        }

        const priceDrops: { name: string; oldPrice: number; newPrice: number }[] = [];
        let newlyNotified = false;

        bundlesList.forEach((b) => {
          if (b.active === false) return;
          const bundleIdStr = `${b.network} ${b.dataAmount}`;
          const currentPrice = Number(b.price);
          const oldLowestPrice = lowestPurchasedPrice[bundleIdStr];

          if (oldLowestPrice !== undefined && oldLowestPrice > currentPrice) {
            const lastNotifiedPrice = notifiedPrices[bundleIdStr];
            if (lastNotifiedPrice === undefined || currentPrice < lastNotifiedPrice) {
              priceDrops.push({
                name: bundleIdStr,
                oldPrice: oldLowestPrice,
                newPrice: currentPrice,
              });
              notifiedPrices[bundleIdStr] = currentPrice;
              newlyNotified = true;
            }
          }
        });

        if (newlyNotified) {
          try {
            localStorage.setItem(storageKey, JSON.stringify(notifiedPrices));
          } catch {
            // Ignore storage write errors
          }
        }

        priceDrops.forEach((drop, index) => {
          setTimeout(() => {
            toast.success(
              `Price Drop Alert! The price of ${drop.name} has dropped from GH₵${drop.oldPrice.toFixed(2)} to GH₵${drop.newPrice.toFixed(2)}!`,
              { duration: 8000 }
            );
          }, index * 1000);
        });
      } catch (err) {
        logFirestoreNotice('PriceDropNotifier', err);
      }
    };

    const scheduleCheck = () => {
      const win = window as any;
      if (typeof win.requestIdleCallback === 'function') {
        win.requestIdleCallback(() => {
          void checkPriceDrops();
        }, { timeout: 5000 });
      } else {
        void checkPriceDrops();
      }
    };

    const timeout = setTimeout(scheduleCheck, 4000);

    const unsubAuth = auth.onAuthStateChanged((user) => {
      if (user && !hasNotified.current) {
        setTimeout(scheduleCheck, 4000);
      }
    });

    return () => {
      clearTimeout(timeout);
      unsubAuth();
    };
  }, []);

  return null;
}
