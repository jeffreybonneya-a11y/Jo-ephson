export type OrderProductCategory =
  | "stream"
  | "agent_unlock"
  | "free_data"
  | "airtime"
  | "results_checker"
  | "booking_code"
  | "efootball"
  | "pc_game"
  | "gaming_fc"
  | "data"
  | "other";

function normalizeText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).toLowerCase().trim().replace(/\s+/g, " ");
}

const TELECOM_NETWORKS = new Set([
  "mtn",
  "telecel",
  "vodafone",
  "airteltigo",
  "at",
  "at bigtime",
  "at ishare",
]);

/**
 * Returns true only for networks/products that genuinely collect
 * a Player/User ID and Username (FC Mobile Points/Silver, PUBG Mobile UC).
 */
export function isFcDetailsNetwork(network: unknown): boolean {
  const net = normalizeText(network);
  if (!net) return false;
  if (TELECOM_NETWORKS.has(net)) return false;
  if (
    net.includes("result") ||
    net.includes("checker") ||
    net.includes("booking") ||
    net.includes("airtime") ||
    net.includes("free data") ||
    net.includes("agent") ||
    net.includes("stream") ||
    net.includes("pc game") ||
    net.includes("premium app") ||
    net.includes("efootball")
  ) {
    return false;
  }

  return (
    net.includes("fc mobile") ||
    net.includes("fc point") ||
    net.includes("fc silver") ||
    net.includes("fifa") ||
    net.includes("pubg") ||
    net === "game coins"
  );
}

/**
 * Strictly classifies an order into its actual purchased product category
 * based ONLY on product/service fields — NEVER on presence of fcUserId/fcUsername.
 */
export function getOrderProductCategory(order: any): OrderProductCategory {
  if (!order || typeof order !== "object") return "other";

  const type = normalizeText(order.type);
  const serviceType = normalizeText(order.serviceType);
  const network = normalizeText(order.network || order.recipientNetwork);
  const category = normalizeText(order.category);
  const bundle = normalizeText(order.bundle || order.bundleName || order.productName || order.title);
  const examType = normalizeText(order.examType);

  if (type === "stream") {
    return "stream";
  }

  if (
    serviceType === "agent_unlock" ||
    bundle === "agent access unlock" ||
    network === "agent access"
  ) {
    return "agent_unlock";
  }

  if (
    order.isFreeDataWin === true ||
    serviceType === "free data win" ||
    network === "free data"
  ) {
    return "free_data";
  }

  if (
    serviceType === "airtime" ||
    category === "airtime" ||
    (bundle.includes("airtime") && !bundle.includes("data"))
  ) {
    return "airtime";
  }

  if (
    serviceType === "results_checker" ||
    serviceType === "result_checker" ||
    network.includes("results checker") ||
    network.includes("result checker") ||
    category.includes("results checker") ||
    category.includes("result checker") ||
    examType === "wassce" ||
    examType === "bece" ||
    examType === "novdec"
  ) {
    return "results_checker";
  }

  if (
    serviceType === "booking_code" ||
    serviceType === "booking_codes" ||
    network.includes("booking code") ||
    category.includes("booking code") ||
    Boolean(order.bookingCodeId)
  ) {
    return "booking_code";
  }

  if (
    serviceType === "pc_games" ||
    serviceType === "pc_game" ||
    network === "pc games" ||
    network === "pc game" ||
    network === "pc_games" ||
    category === "pc games" ||
    category === "pc game" ||
    category === "fc 26" ||
    bundle.includes("pc game") ||
    normalizeText(order.bundleId) === "fc_26_pc_game"
  ) {
    return "pc_game";
  }

  if (
    serviceType === "efootball" ||
    category.includes("efootball") ||
    bundle.includes("efootball") ||
    network.includes("efootball") ||
    Boolean(order.konamiId) ||
    Boolean(order.accountIdentifier && (order.coinAmount != null || order.platform))
  ) {
    return "efootball";
  }

  // Ordinary telecom data bundles MUST never be misclassified as FC/gaming orders
  if (TELECOM_NETWORKS.has(network)) {
    return "data";
  }

  if (
    isFcDetailsNetwork(network) ||
    isFcDetailsNetwork(category) ||
    bundle.includes("fc mobile") ||
    bundle.includes("fc point") ||
    bundle.includes("fc silver") ||
    bundle.includes("fifa") ||
    bundle.includes("pubg")
  ) {
    return "gaming_fc";
  }

  if (
    bundle.includes("gb") ||
    bundle.includes("mb") ||
    category.includes("data")
  ) {
    return "data";
  }

  return "other";
}

/**
 * Returns true only if the order's actual product is an FC Mobile / PUBG / Game Coins
 * product that uses Player/User ID & Username. Never trusts stray fcUserId/fcUsername fields.
 */
export function isFcDetailsProduct(order: any): boolean {
  return getOrderProductCategory(order) === "gaming_fc";
}

/**
 * Returns true only when FC/Gaming player details should actually be rendered on screen.
 */
export function shouldShowFcDetails(order: any): boolean {
  if (!isFcDetailsProduct(order)) return false;
  const fcId = String(order?.fcUserId || "").trim();
  const fcUser = String(order?.fcUsername || "").trim();
  return Boolean(fcId || fcUser);
}

/**
 * Extracts clean Result Checker metadata for display in dashboards.
 */
export function getResultsCheckerDisplay(order: any): {
  examType: string;
  quantity: number | null;
} {
  const rawExam = String(order?.examType || "").trim().toUpperCase();
  const bundleStr = String(order?.bundle || order?.bundleName || "");

  let examType = rawExam;
  if (!examType) {
    const examMatch = bundleStr.match(/\b(WASSCE|BECE|NOVDEC)\b/i);
    examType = examMatch ? examMatch[1].toUpperCase() : "CHECKER";
  }

  let quantity: number | null = null;
  if (typeof order?.quantity === "number" && Number.isFinite(order.quantity) && order.quantity > 0) {
    quantity = order.quantity;
  } else if (order?.quantity != null && /^\d+$/.test(String(order.quantity).trim())) {
    quantity = Number(order.quantity);
  } else {
    const qtyMatch = bundleStr.match(/\(x(\d+)\)|\bx(\d+)\b/i);
    const parsedQty = qtyMatch ? Number(qtyMatch[1] || qtyMatch[2]) : NaN;
    if (Number.isFinite(parsedQty) && parsedQty > 0) {
      quantity = parsedQty;
    }
  }

  return { examType, quantity };
}

/**
 * Extracts clean Booking Code metadata for display in dashboards.
 */
export function getBookingCodeDisplay(order: any): {
  bookmaker: string;
  title: string;
  bookingCodeId: string;
} {
  const bundleStr = String(order?.bundle || order?.bundleName || "").trim();
  const parts = bundleStr.split(/\s+-\s+/);
  const bookmaker = String(order?.bookmaker || (parts.length > 1 ? parts[0] : "")).trim();
  const title = String(order?.title || (parts.length > 1 ? parts.slice(1).join(" - ") : bundleStr)).trim();
  const bookingCodeId = String(order?.bookingCodeId || "").trim();
  return { bookmaker, title, bookingCodeId };
}

/**
 * Extracts clean eFootball Coin order metadata for display in dashboards.
 */
export function getEFootballDisplay(order: any): {
  identifier: string;
  identifierLabel: string;
  platform: string;
  coinAmount: number | null;
} {
  const identifier = String(order?.accountIdentifier || order?.konamiId || "").trim();
  const identifierLabel =
    order?.accountIdentifierType === "email" || identifier.includes("@")
      ? "eFootball Email"
      : "KONAMI ID";
  const platform = String(order?.platform || "").trim();
  const coinAmount =
    order?.coinAmount != null && Number.isFinite(Number(order.coinAmount))
      ? Number(order.coinAmount)
      : null;
  return { identifier, identifierLabel, platform, coinAmount };
}

/**
 * Extracts clean PC Game metadata for display in dashboards.
 */
export function getPcGameDisplay(order: any): {
  gameName: string;
  category: string;
  productId: string;
} {
  const rawName = String(order?.bundleName || order?.bundle || order?.productName || "PC Game").trim();
  const gameName = rawName.replace(/^PC Games\s+/i, "").trim() || "PC Game";
  const category = String(order?.category || "PC Games").trim();
  const productId = String(order?.bundleId || "").trim();
  return { gameName, category, productId };
}
