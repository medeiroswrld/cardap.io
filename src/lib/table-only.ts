// Products the restaurant only serves at the table (products.table_only, migration 032): the menu hides them
// from whoever orders for pickup or delivery, and place_guest_order refuses them (TABLE_ONLY).
import type { BagItem, Product } from "./types";

/** What this customer can order. At the table is a QR code link, a table picked by hand, or a restaurant without pickup and delivery. */
export function menuProducts(products: Product[], atTable: boolean): Product[] {
  return atTable ? products : products.filter((p) => !p.tableOnly);
}

/** The names of what only goes to a table and is already in the bag. */
export function tableOnlyNames(bag: BagItem[], products: Product[]): string[] {
  const inBag = new Set(bag.map((item) => item.productId));
  return products.filter((p) => p.tableOnly && inBag.has(p.id)).map((p) => p.name);
}

/** What is left of the bag for pickup or delivery. */
export function withoutTableOnly(bag: BagItem[], products: Product[]): BagItem[] {
  return bag.filter((item) => !products.some((p) => p.id === item.productId && p.tableOnly));
}

/** The table in a QR code's address (?mesa=), or null. */
export function tableNumber(value: string | string[] | null | undefined): number | null {
  const table = Number([value].flat()[0]);
  return Number.isInteger(table) && table > 0 ? table : null;
}

// The QR code's address (?mesa=) is lost when the customer opens an order and comes back to the menu.
const tableKey = (slug: string) => `fp:mesa:${slug}`;
const VISIT_MS = 3 * 60 * 60 * 1000;

/** Null forgets it: "Não estou na mesa". */
export function rememberTable(slug: string, table: number | null) {
  try {
    if (table === null) sessionStorage.removeItem(tableKey(slug));
    else sessionStorage.setItem(tableKey(slug), JSON.stringify([table, Date.now()]));
  } catch {}
}

/** The table of this visit, or null: after a few hours the same tab may be ordering from home. */
export function rememberedTable(slug: string): number | null {
  try {
    const [table, at] = JSON.parse(sessionStorage.getItem(tableKey(slug)) ?? "[]");
    return Number.isInteger(table) && table > 0 && Date.now() - at >= 0 && Date.now() - at < VISIT_MS ? table : null;
  } catch {
    return null;
  }
}
