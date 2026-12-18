import type { CustomerKind } from "@/types/database";
import { isWalkInCustomer } from "@/lib/walkIn";

// Customers are of two kinds, kept apart in the Customers area:
// - wholesale: added on the Customers page; the only ones a Wholesale bill can use
// - retail: saved automatically from a Retail bill (name + optional phone)
// Customers saved before the kinds existed count as wholesale.

type KindRow = { name?: string | null; customer_kind?: string | null };

export function customerKindOf(c?: KindRow | null): CustomerKind {
  return c?.customer_kind === "retail" ? "retail" : "wholesale";
}

/** A saved Retail customer (never the old shared walk-in record) */
export function isRetailCustomer(c?: KindRow | null): boolean {
  return !!c && !isWalkInCustomer(c) && customerKindOf(c) === "retail";
}

/** A saved Wholesale customer (never the old shared walk-in record) */
export function isWholesaleCustomer(c?: KindRow | null): boolean {
  return !!c && !isWalkInCustomer(c) && customerKindOf(c) === "wholesale";
}

/** Postgres "unique violation": the same retailer was saved a moment earlier */
export function isDuplicateError(err?: { code?: string | null; message?: string | null } | null): boolean {
  return !!err && (err.code === "23505" || /duplicate key|unique/i.test(err.message ?? ""));
}
