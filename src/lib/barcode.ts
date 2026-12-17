/**
 * Barcode / SKU lookup for the product search boxes.
 *
 * A USB or Bluetooth barcode scanner types the code and presses Enter. These
 * helpers let Enter add the scanned product straight away: an exact SKU match
 * wins (so scanning "8901" never adds "89012"), otherwise the one product
 * whose name or SKU contains the text. Case and surrounding spaces are ignored.
 */

type Searchable = { sku?: string | null; name?: string | null };

const norm = (v: string | null | undefined) => String(v ?? "").trim().toLowerCase();

/** The product whose SKU is exactly the code, or null. */
export function exactSkuMatch<T extends Searchable>(products: readonly T[], code: string): T | null {
  const q = norm(code);
  if (!q) return null;
  return products.find((p) => norm(p.sku) === q) ?? null;
}

/**
 * The product to add when Enter is pressed in a search box: the exact SKU
 * match, else the only product whose name or SKU contains the text, else null
 * (several or no matches: the person picks from the list).
 */
export function productForCode<T extends Searchable>(products: readonly T[], code: string): T | null {
  const exact = exactSkuMatch(products, code);
  if (exact) return exact;
  const q = norm(code);
  if (q.length < 2) return null;
  const matches = products.filter((p) => norm(p.name).includes(q) || norm(p.sku).includes(q));
  return matches.length === 1 ? matches[0] : null;
}
