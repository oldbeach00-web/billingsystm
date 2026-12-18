/**
 * Retail and Wholesale bills. A bill is one or the other (invoices.price_type);
 * each product has a retail price (products.unit_price) and a wholesale price
 * (products.wholesale_price, null until it is entered). Both include GST.
 */
export type PriceType = "retail" | "wholesale";

export const PRICE_TYPE_LABEL: Record<PriceType, string> = {
  retail: "Retail",
  wholesale: "Wholesale",
};

export function asPriceType(value: unknown): PriceType {
  return String(value ?? "").toLowerCase() === "wholesale" ? "wholesale" : "retail";
}

/** The product's price for this kind of bill; null when it has no wholesale price. */
export function productPrice(
  product: { unit_price?: number | null; wholesale_price?: number | null } | null | undefined,
  type: PriceType
): number | null {
  if (!product) return null;
  if (type === "wholesale") {
    return product.wholesale_price === null || product.wholesale_price === undefined
      ? null
      : Number(product.wholesale_price);
  }
  return Number(product.unit_price ?? 0);
}
