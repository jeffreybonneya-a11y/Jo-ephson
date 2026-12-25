import { Bundle } from "@/src/types";
import {
  resolveAgentSavedPriceWithConflicts,
  resolveBundleWholesalePrice,
} from "./bundleCatalogShared";
import { roundMoney } from "./paymentFees";

export interface BundlePricingOptions {
  agentContext?: any;
  isAgentMode?: boolean;
  isAgentUser?: boolean;
  isDiscountActive?: boolean;
  bundleAliasIds?: string[];
}

export type ProcessedBundle = Bundle & {
  originalPrice: number;
  wholesalePrice: number;
  price: number;
  isDiscounted: boolean;
};

/**
 * Resolves customer-facing retail price, agent wholesale price, and agent storefront price
 * from the authoritative Firestore bundle record (`bundle.price`), using the shared
 * pricing rules in `bundleCatalogShared.ts` so storefront and backend checkout stay aligned.
 */
export function resolveBundleDisplayPricing(
  b: Bundle,
  options: BundlePricingOptions = {},
): ProcessedBundle {
  const {
    agentContext = null,
    isAgentMode = false,
    isAgentUser = false,
    isDiscountActive = false,
    bundleAliasIds,
  } = options;

  const originalPrice = Number(b.price) || 0;
  const computedWholesale = resolveBundleWholesalePrice(b);
  const wholesalePrice = computedWholesale !== null ? computedWholesale : 0;

  let discountedPrice = originalPrice;

  if (agentContext) {
    const aliasMap =
      Array.isArray(bundleAliasIds) && bundleAliasIds.length > 0
        ? { [b.id]: bundleAliasIds }
        : undefined;
    const saved = resolveAgentSavedPriceWithConflicts(
      agentContext.prices,
      b.id,
      aliasMap,
    );
    discountedPrice =
      saved.price !== undefined && saved.price >= wholesalePrice
        ? roundMoney(saved.price)
        : wholesalePrice;
  } else if (isAgentMode || isAgentUser) {
    discountedPrice = wholesalePrice;
  } else if (isDiscountActive) {
    const deduction = originalPrice < 10 ? 1 : 2;
    discountedPrice = roundMoney(Math.max(0, originalPrice - deduction));
  }

  return {
    ...b,
    originalPrice: roundMoney(originalPrice),
    wholesalePrice,
    price: roundMoney(discountedPrice),
    isDiscounted:
      !agentContext &&
      Boolean(isAgentMode || isAgentUser || isDiscountActive) &&
      discountedPrice < originalPrice,
  };
}
