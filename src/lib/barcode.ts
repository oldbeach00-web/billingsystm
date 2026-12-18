/**
 * Barcode / SKU lookup for the product search boxes, and the rules for the
 * Barcode Number saved on a product.
 *
 * A USB or Bluetooth barcode scanner types the code and presses Enter. These
 * helpers let Enter add the scanned product straight away: an exact barcode
 * match wins, then an exact SKU match (so scanning "8901" never adds "89012"),
 * otherwise the one product whose name, SKU or barcode contains the text.
 * Case and surrounding spaces are ignored.
 */

type Searchable = { sku?: string | null; name?: string | null; barcode?: string | null };

const norm = (v: string | null | undefined) => String(v ?? "").trim().toLowerCase();

/** Longest barcode accepted (same limit as the database). */
export const BARCODE_MAX_LENGTH = 64;

/** A typed or scanned barcode as it is saved: surrounding spaces removed. */
export function normaliseBarcode(raw: string | null | undefined): string {
  return String(raw ?? "").trim();
}

/**
 * Why a barcode can't be saved, or null when it is fine. An empty barcode is
 * fine (the product simply has none). Same rule as the database: 1 to 64
 * printable characters with no spaces.
 */
export function barcodeProblem(raw: string | null | undefined): string | null {
  const code = normaliseBarcode(raw);
  if (!code) return null;
  if (code.length > BARCODE_MAX_LENGTH) return `Barcode can be up to ${BARCODE_MAX_LENGTH} characters.`;
  if (/\s/.test(code)) return "Barcode can't contain spaces.";
  if (!/^[!-~]+$/.test(code)) return "Barcode can only use English letters, numbers and symbols.";
  return null;
}

/** True when the text matches an entry's name, SKU or barcode (for search lists). */
export function matchesProductSearch(p: Searchable, query: string): boolean {
  const q = norm(query);
  if (!q) return false;
  return norm(p.name).includes(q) || norm(p.sku).includes(q) || norm(p.barcode).includes(q);
}

/** The product whose barcode, or else SKU, is exactly the code, or null. */
export function exactCodeMatch<T extends Searchable>(products: readonly T[], code: string): T | null {
  const q = norm(code);
  if (!q) return null;
  return (
    products.find((p) => p.barcode != null && norm(p.barcode) === q) ??
    products.find((p) => norm(p.sku) === q) ??
    null
  );
}

/**
 * The product to add when Enter is pressed in a search box: the exact barcode
 * or SKU match, else the only product whose name, SKU or barcode contains the
 * text, else null (several or no matches: the person picks from the list).
 */
export function productForCode<T extends Searchable>(products: readonly T[], code: string): T | null {
  const exact = exactCodeMatch(products, code);
  if (exact) return exact;
  const q = norm(code);
  if (q.length < 2) return null;
  const matches = products.filter((p) => matchesProductSearch(p, q));
  return matches.length === 1 ? matches[0] : null;
}

type CodeOwner = { id: string; name?: string | null; sku?: string | null; barcode?: string | null };

/**
 * Why this barcode clashes with another product, or null. A barcode may not
 * be another product's barcode or SKU (letter case ignored), because a scan
 * would then not know which product was meant. `selfId` is the product being
 * edited (its own SKU and barcode are fine).
 */
export function barcodeClash(
  products: readonly CodeOwner[],
  raw: string | null | undefined,
  selfId?: string | null
): string | null {
  const q = norm(raw);
  if (!q) return null;
  const others = products.filter((p) => p.id !== selfId);
  const byBarcode = others.find((p) => norm(p.barcode) === q);
  if (byBarcode) {
    return `This barcode is already used by ${describe(byBarcode)}. Each product needs its own barcode.`;
  }
  const bySku = others.find((p) => norm(p.sku) === q);
  if (bySku) {
    return `This barcode is the SKU / Product Code of ${describe(bySku)}. Use a different barcode.`;
  }
  return null;
}

function describe(p: CodeOwner): string {
  const name = String(p.name ?? "").trim() || "another product";
  return p.sku ? `"${name}" (SKU ${p.sku})` : `"${name}"`;
}
