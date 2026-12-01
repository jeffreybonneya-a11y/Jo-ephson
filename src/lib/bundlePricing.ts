import { Bundle } from "@/src/types";

export interface BundlePricingOptions {
  agentContext?: any;
  isAgentMode?: boolean;
  isAgentUser?: boolean;
  isDiscountActive?: boolean;
}

export type ProcessedBundle = Bundle & {
  originalPrice: number;
  wholesalePrice: number;
  price: number;
  isDiscounted: boolean;
};

/**
 * Resolves customer-facing retail price, agent wholesale price, and agent storefront price
 * from the authoritative Firestore bundle record (`bundle.price`).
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
  } = options;

  const originalPrice = Number(b.price) || 0;
  const network = b.network || b.category || "";

  const isFCPackage =
    b.category === "FC Mobile Points" ||
    b.category === "FC Mobile Silver" ||
    b.network === "FC Mobile Points" ||
    b.network === "FC Mobile Silver";

  const amountStr = String(b.dataAmount || b.name || "");
  const gbMatch = amountStr.match(/(\d+(?:\.\d+)?)\s*GB/i);
  const gbValue = gbMatch ? parseFloat(gbMatch[1]) : 0;

  const isTelecelReduced =
    network === "Telecel" &&
    ((gbValue >= 1 && gbValue <= 5) || (gbValue >= 10 && gbValue <= 100));

  const wholesaleDeduction = isFCPackage ? 1.0 : isTelecelReduced ? 1.0 : 2.0;
  let wholesalePrice = Math.max(0, originalPrice - wholesaleDeduction);

  // Add +2Ghc to the fallback wholesale prices of MTN (1GB-6GB) in the agent store
  if (network === "MTN" && gbValue >= 1 && gbValue <= 6) {
    wholesalePrice += 2.0;
  }

  // Deduct 0.30 Ghc from fallback agent wholesale prices for MTN
  if (network === "MTN") {
    wholesalePrice = Math.max(0, wholesalePrice - 0.3);
  }

  // Manual wholesale price override if explicitly set in Admin Dashboard
  if (
    b.wholesalePrice != null &&
    !isNaN(Number(b.wholesalePrice)) &&
    Number(b.wholesalePrice) > 0
  ) {
    wholesalePrice = Number(b.wholesalePrice);
  }

  let discountedPrice = originalPrice;

  if (agentContext) {
    discountedPrice =
      agentContext.prices?.[b.id] != null
        ? Number(agentContext.prices[b.id])
        : wholesalePrice;
  } else if (isAgentMode || isAgentUser) {
    discountedPrice = wholesalePrice;
  } else if (isDiscountActive) {
    const deduction = originalPrice < 10 ? 1 : 2;
    discountedPrice = Math.max(0, originalPrice - deduction);
  }

  return {
    ...b,
    originalPrice,
    wholesalePrice,
    price: discountedPrice,
    isDiscounted:
      !agentContext &&
      Boolean(isAgentMode || isAgentUser || isDiscountActive) &&
      discountedPrice < originalPrice,
  };
}
