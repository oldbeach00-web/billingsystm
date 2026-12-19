/**
 * Sales Returns (credit notes) and Purchase Returns (debit notes).
 * The value maths mirrors private.return_line_value() and (bills whose price
 * includes GST) private.sales_return_line_value() in
 * supabase/migrations/20261218000000_returns.sql and 20261219000000_gst_inclusive_prices.sql,
 * which are authoritative.
 */
import { lineGst, round2, toPaise, type SupplyType } from "@/lib/billing";

export type ReturnKind = "sales" | "purchase";

export interface ReturnableLine {
  /** invoice_items.id / purchase_invoice_items.id */
  id: string;
  product_id: string | null;
  description: string;
  unit: string;
  /** quantity on the invoice */
  quantity: number;
  /** price / cost per unit as invoiced (before discounts) */
  unit_price: number;
  /** line value after all discounts, before GST */
  taxable: number;
  tax: number;
  tax_rate: number;
  /** already returned on earlier notes */
  returned_qty: number;
  returned_taxable: number;
  returned_tax: number;
}

export const remainingQty = (l: ReturnableLine) => round2(l.quantity - l.returned_qty);

/**
 * Value of returning `qty` units of a line: its share of the line's value
 * after discounts, GST at the invoiced rate. The last units take exactly
 * what is left, so all returns of a line add up to the line.
 */
export function returnLineValue(
  l: ReturnableLine,
  qty: number,
  supply: SupplyType,
  pricesIncludeGst = false
): { taxable: number; tax: number; total: number } {
  if (!(qty > 0)) return { taxable: 0, tax: 0, total: 0 };
  const isRest = toPaise(qty) === toPaise(remainingQty(l));
  if (pricesIncludeGst && !isRest) {
    // a bill whose price includes GST: the units' share of what was paid,
    // with the GST inside it taken out (private.sales_return_line_value)
    const { taxable, tax } = lineGst(round2(((l.taxable + l.tax) * qty) / l.quantity), l.tax_rate, supply, true);
    return { taxable, tax, total: round2(taxable + tax) };
  }
  const share = round2((l.taxable * qty) / l.quantity);
  const taxable = isRest ? round2(l.taxable - l.returned_taxable) : share;
  const tax = isRest
    ? round2(l.tax - l.returned_tax)
    : supply === "inter"
    ? round2((share * l.tax_rate) / 100)
    : round2(2 * round2((share * l.tax_rate) / 200));
  return { taxable, tax, total: round2(taxable + tax) };
}

/** How a return of `total` is settled: against the amount still owed first. */
export function settleReturn(total: number, owed: number): { applied: number; refund: number } {
  const applied = round2(Math.min(total, Math.max(owed, 0)));
  return { applied, refund: round2(total - applied) };
}

/**
 * How much of each bill was settled by returns (and the returns' total).
 * A return's settled part is counted in the bill's amount_paid, so screens
 * that show "paid" subtract it to show only money actually paid. Returns
 * nothing for bills without returns, or before the returns migration.
 */
export async function returnSettlements(
  kind: ReturnKind,
  ids: string[]
): Promise<Record<string, { settled: number; total: number; refunded: number; numbers: string[] }>> {
  const out: Record<string, { settled: number; total: number; refunded: number; numbers: string[] }> = {};
  const unique = [...new Set(ids.filter(Boolean))];
  const { db } = await import("@/lib/db");
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    const { data, error } = await (db as unknown as {
      from: (t: string) => { select: (c: string) => { in: (col: string, v: string[]) => Promise<{ data: unknown; error: unknown }> } };
    })
      .from(kind === "sales" ? "sales_returns" : "purchase_returns")
      .select(`${kind === "sales" ? "invoice_id" : "bill_id"}, return_number, total_amount, applied_to_due, refund_amount`)
      .in(kind === "sales" ? "invoice_id" : "bill_id", chunk);
    if (error) return out;
    for (const r of (data ?? []) as { invoice_id?: string; bill_id?: string; return_number: string; total_amount: number; applied_to_due: number; refund_amount?: number | null }[]) {
      const id = (r.invoice_id ?? r.bill_id) as string;
      const e = out[id] ?? { settled: 0, total: 0, refunded: 0, numbers: [] };
      e.settled = round2(e.settled + Number(r.applied_to_due));
      // money given back to the customer (or by the supplier) for the return
      e.refunded = round2(e.refunded + Number(r.refund_amount || 0));
      e.total = round2(e.total + Number(r.total_amount));
      e.numbers.push(r.return_number);
      out[id] = e;
    }
  }
  return out;
}
