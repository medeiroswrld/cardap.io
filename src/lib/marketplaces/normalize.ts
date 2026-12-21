import type { PlatformAddress, PlatformItem } from "./types";

// Column limits: order_addresses (011) and order_items (001/024).
const STREET_MAX = 150;
const NUMBER_MAX = 20;
const COMPLEMENT_MAX = 80;
const REFERENCE_MAX = 150;
const NEIGHBORHOOD_MAX = 80; // zone_name has no check; keep it readable
const NAME_MAX = 120; // product_name has no check; keep it readable
const DETAILS_MAX = 1000;
const MAX_QTY_PER_ROW = 20;
const FREE_TAG = "(item grátis)";

const clip = (s: string, max: number) => (s ?? "").trim().slice(0, max).trim();

/** Fits a platform address into order_addresses: short street gets a prefix, empty number becomes "s/n". */
export function normalizeAddress(a: PlatformAddress): PlatformAddress {
  const street = (a.street ?? "").trim();
  return {
    street: clip(street.length < 3 ? `Endereço: ${street}` : street, STREET_MAX),
    number: clip(a.number, NUMBER_MAX) || "s/n",
    complement: clip(a.complement, COMPLEMENT_MAX),
    reference: clip(a.reference, REFERENCE_MAX),
    neighborhood: clip(a.neighborhood, NEIGHBORHOOD_MAX),
  };
}

/**
 * Fits platform items into order_items: quantities above 20 are split into rows of at most 20,
 * a zero price becomes 1 cent tagged "(item grátis)". Prices are never recomputed; the platform total wins.
 */
export function normalizeItems(items: PlatformItem[]): PlatformItem[] {
  const out: PlatformItem[] = [];
  for (const it of items) {
    const free = it.unitPriceCents <= 0;
    let details = clip(it.details, DETAILS_MAX);
    if (free) {
      const head = clip(details, DETAILS_MAX - FREE_TAG.length - 1);
      details = head ? `${head} ${FREE_TAG}` : FREE_TAG;
    }
    let left = Math.max(1, Math.floor(it.quantity));
    while (left > 0) {
      const quantity = Math.min(left, MAX_QTY_PER_ROW);
      out.push({
        name: clip(it.name, NAME_MAX),
        externalCode: it.externalCode,
        quantity,
        unitPriceCents: free ? 1 : it.unitPriceCents,
        details,
      });
      left -= quantity;
    }
  }
  return out;
}
