export interface PcGameCatalogItem {
  id: string;
  network: "PC Games";
  category: string;
  serviceType: "pc_games";
  name: string;
  dataAmount: string;
  price: number;
  wholesalePrice: number;
  active: boolean;
}

/**
 * Authoritative built-in PC Games catalog registry.
 *
 * NOTE: Firestore `bundles` documents (when present) ALWAYS take precedence
 * over this registry for both price and availability. This registry ensures
 * PC Games that are listed on the storefront (and cannot be seeded by the
 * client due to Firestore bundle network rules) remain authoritatively priced
 * and validated on the server instead of failing lookup or defaulting to 0.
 */
export const PC_GAMES_CATALOG: ReadonlyArray<PcGameCatalogItem> = [
  {
    id: "fc_26_pc_game",
    network: "PC Games",
    category: "FC 26",
    serviceType: "pc_games",
    name: "FC 26 PC Game",
    dataAmount: "FC 26 PC Game",
    price: 50.0,
    wholesalePrice: 50.0,
    active: true,
  },
];

function normalizeKey(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Resolves a PC Game catalog item by exact ID, slug, or title.
 * Returns null for unknown/unregistered game identifiers.
 */
export function getPcGameCatalogItem(identifier: unknown): PcGameCatalogItem | null {
  const key = normalizeKey(identifier);
  if (!key) return null;
  const found = PC_GAMES_CATALOG.find(
    (item) =>
      normalizeKey(item.id) === key ||
      normalizeKey(item.name) === key ||
      normalizeKey(item.dataAmount) === key
  );
  return found ? { ...found } : null;
}

/**
 * Returns true if the supplied network / serviceType / bundleId represents a PC Game.
 */
export function isPcGameIdentifier(params: {
  network?: unknown;
  recipientNetwork?: unknown;
  serviceType?: unknown;
  bundleId?: unknown;
  category?: unknown;
}): boolean {
  const net = normalizeKey(params.network || params.recipientNetwork);
  const sType = normalizeKey(params.serviceType);
  const bId = normalizeKey(params.bundleId);
  const cat = normalizeKey(params.category);

  return (
    net === "pc games" ||
    net === "pc game" ||
    net === "pc_games" ||
    sType === "pc_games" ||
    sType === "pc_game" ||
    cat === "pc games" ||
    cat === "pc game" ||
    Boolean(bId && getPcGameCatalogItem(bId))
  );
}
