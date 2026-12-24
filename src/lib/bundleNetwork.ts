export type TelecomNetwork = "MTN" | "Telecel" | "AirtelTigo";

/**
 * Normalizes telecom network labels (e.g. "AT", "at (airteltigo)", "vodafone")
 * while preserving non-telecom product identifiers (e.g. "PC Games", "FC Mobile Points").
 */
export function normalizeBundleNetwork(
  rawNetwork: unknown,
  fallbackCategory?: unknown,
): string {
  const pick = (val: unknown): string => {
    const trimmed = String(val ?? "").trim();
    if (!trimmed) return "";
    const lower = trimmed.toLowerCase();

    if (lower === "mtn" || lower === "mtn data") {
      return "MTN";
    }
    if (lower === "telecel" || lower === "vodafone") {
      return "Telecel";
    }
    if (
      lower === "airteltigo" ||
      lower === "airtel tigo" ||
      lower === "at" ||
      lower === "at (airteltigo)" ||
      lower === "at bigtime" ||
      lower === "at ishare"
    ) {
      return "AirtelTigo";
    }
    return trimmed;
  };

  return pick(rawNetwork) || pick(fallbackCategory);
}

/**
 * Derives the authoritative network from a selected bundle document/object.
 */
export function deriveBundleNetwork(
  bundleDoc: { network?: unknown; category?: unknown } | null | undefined,
  fallbackNetwork?: unknown,
): string {
  if (bundleDoc) {
    const fromDoc = normalizeBundleNetwork(bundleDoc.network, bundleDoc.category);
    if (fromDoc) return fromDoc;
  }
  return normalizeBundleNetwork(fallbackNetwork);
}

/**
 * Returns true if the client supplied an explicit network that conflicts with
 * the selected bundle record's authoritative network.
 */
export function hasConflictingBundleNetwork(
  bundleDoc: { network?: unknown; category?: unknown } | null | undefined,
  clientNetwork?: unknown,
): boolean {
  if (!bundleDoc) return false;
  const authoritative = deriveBundleNetwork(bundleDoc);
  const client = normalizeBundleNetwork(clientNetwork);
  if (!authoritative || !client) return false;
  return authoritative.toLowerCase() !== client.toLowerCase();
}

/**
 * Formats an order's bundle display title consistently with its network
 * without duplicating the network prefix (e.g., "AirtelTigo 1GB", never "AirtelTigo AirtelTigo 1GB").
 */
export function formatBundleOrderTitle(
  network: string,
  bundleName?: unknown,
  dataAmount?: unknown,
): string {
  const cleanNet = String(network || "").trim();
  const rawName = String(bundleName || "").trim();
  const rawAmount = String(dataAmount || "").trim();
  const preferred = rawName || rawAmount;

  if (!preferred) {
    return cleanNet ? `${cleanNet} Bundle` : "Bundle";
  }

  if (!cleanNet || cleanNet.toLowerCase() === "pc games") {
    return preferred;
  }

  const lowerNet = cleanNet.toLowerCase();
  const lowerPreferred = preferred.toLowerCase();

  if (lowerPreferred === lowerNet || lowerPreferred.startsWith(`${lowerNet} `)) {
    return preferred;
  }

  if (
    lowerNet === "airteltigo" &&
    (lowerPreferred.startsWith("at ") || lowerPreferred.startsWith("airtel tigo "))
  ) {
    const stripped = preferred.replace(/^(?:at|airtel\s*tigo)\s+/i, "").trim();
    return stripped ? `AirtelTigo ${stripped}` : "AirtelTigo Bundle";
  }

  return `${cleanNet} ${preferred}`.trim();
}
