/**
 * Customer and shop details saved on a bill when it was made (invoices.buyer_details and
 * invoices.seller_details). A reprint uses them, so a later change to a customer's GSTIN or
 * address, or to the shop's own details, doesn't change bills already given out. Bills made
 * before these details were saved have none and print with the current details.
 */
export interface SavedBuyer {
  name?: string | null;
  phone?: string | null;
  billing_address?: string | null;
  gstin?: string | null;
  state?: string | null;
}

export type SavedSeller = Partial<Record<"shop_name" | "shop_address" | "shop_phone" | "shop_email" | "shop_gstin" | "shop_state", unknown>>;

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());

/** The bill's customer as it was when the bill was made (falls back to the current record). */
export function withSavedBuyer<T extends { buyer_details?: SavedBuyer | null; customer?: unknown }>(invoice: T): T {
  const saved = invoice.buyer_details;
  if (!saved || typeof saved !== "object") return invoice;
  const current = (invoice.customer ?? {}) as Record<string, unknown>;
  return {
    ...invoice,
    customer: {
      ...current,
      name: text(saved.name) || current.name,
      phone: saved.phone ?? null,
      billing_address: saved.billing_address ?? null,
      gstin: saved.gstin ?? null,
      state: saved.state ?? null,
    },
  };
}

/** The shop's details as they were when the bill was made, over the current ones. */
export function withSavedSeller<S extends { name: string; address: string; phone: string; email: string; gstin?: string }>(
  current: S,
  saved: SavedSeller | null | undefined
): S {
  if (!saved || typeof saved !== "object") return current;
  return {
    ...current,
    name: text(saved.shop_name) || current.name,
    address: text(saved.shop_address) || current.address,
    phone: text(saved.shop_phone) || current.phone,
    email: text(saved.shop_email) || current.email,
    gstin: "shop_gstin" in saved ? text(saved.shop_gstin) : current.gstin,
  };
}
