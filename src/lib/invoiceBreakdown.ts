/**
 * "Details | Amount" breakdown of a customer invoice, shared by the bill
 * preview and the A4 / A5 prints.
 *
 * Works from the amounts saved on each line (or priced on screen), so it
 * prints both kinds of bills correctly:
 *   • price includes GST (bills from 2026-12-19): Qty × Price − Discount =
 *     what the customer pays; the GST inside it is shown separately.
 *   • GST on top (older bills): Qty × Price − Discount = taxable value, and
 *     GST is added to it.
 */
import { round2, splitGst, type SupplyType } from "@/lib/billing";

export interface BreakdownInput {
  id?: string;
  description: string;
  hsn_sac?: string | null;
  sku?: string | null;
  unit?: string | null;
  quantity: number;
  unit_price: number;
  discount_type?: string | null;
  discount_percentage?: number | null;
  /** the line's own discount in ₹ */
  discount_amount?: number | null;
  tax_rate?: number | null;
  tax_amount?: number | null;
  total_amount: number;
}

export interface BreakdownLine {
  key: string;
  description: string;
  hsn_sac: string | null;
  sku: string | null;
  unit: string;
  quantity: number;
  unit_price: number;
  /** Qty × Price */
  gross: number;
  /** e.g. "10%" or "₹2.00"; empty when there is no line discount */
  discountLabel: string;
  /** the line's own discount in ₹ */
  lineDiscount: number;
  /** this line's share of the bill-level discount in ₹ */
  overallShare: number;
  /** value before GST */
  taxable: number;
  tax_rate: number;
  tax: number;
  cgst: number;
  sgst: number;
  igst: number;
  /** what this line adds to the bill */
  total: number;
  /** printed rows this block takes (for pagination) */
  rows: number;
}

const inr = (n: number) =>
  `₹${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function breakdownLine(
  item: BreakdownInput,
  pricesIncludeGst: boolean,
  supplyType: SupplyType | string | null | undefined,
  index = 0
): BreakdownLine {
  const quantity = Number(item.quantity) || 0;
  const unit_price = Number(item.unit_price) || 0;
  const gross = round2(quantity * unit_price);
  const lineDiscount = round2(Number(item.discount_amount) || 0);
  const tax = round2(Number(item.tax_amount) || 0);
  const total = round2(Number(item.total_amount) || 0);
  const taxable = round2(total - tax);
  // after its own discount, the line was cut to `afterOverall` by the bill discount
  const afterOverall = pricesIncludeGst ? total : taxable;
  const overallShare = Math.max(0, round2(gross - lineDiscount - afterOverall));
  const tax_rate = Number(item.tax_rate) || 0;
  const split = splitGst(tax, supplyType === "inter" ? "inter" : "intra");
  const pct = Number(item.discount_percentage) || 0;
  const discountLabel =
    lineDiscount <= 0 ? "" : item.discount_type === "amount" ? inr(lineDiscount) : `${pct}%`;

  const rows =
    2 + // item line + item total
    (lineDiscount > 0 ? 1 : 0) +
    (overallShare > 0 ? 1 : 0) +
    (tax_rate > 0 ? 2 : 0); // taxable value + GST

  return {
    key: item.id || `line-${index}`,
    description: item.description,
    hsn_sac: item.hsn_sac || null,
    sku: item.sku || null,
    unit: item.unit || "",
    quantity,
    unit_price,
    gross,
    discountLabel,
    lineDiscount,
    overallShare,
    taxable,
    tax_rate,
    tax,
    cgst: split.cgst,
    sgst: split.sgst,
    igst: split.igst,
    total,
    rows,
  };
}

export interface BreakdownTotals {
  /** Σ Qty × Price */
  subtotal: number;
  /** all discounts: lines + bill discount */
  discount: number;
  /** value before GST */
  taxable: number;
  gst: number;
  cgst: number;
  sgst: number;
  igst: number;
  /** what the customer pays */
  final: number;
}

/**
 * Bill totals. `total` and `tax` are the saved invoice amounts (authoritative);
 * the subtotal and discount come from the lines.
 */
export function breakdownTotals(
  lines: BreakdownLine[],
  total: number,
  tax: number,
  supplyType: SupplyType | string | null | undefined
): BreakdownTotals {
  const sum = (pick: (l: BreakdownLine) => number) => round2(lines.reduce((s, l) => s + pick(l), 0));
  const gst = round2(Number(tax) || 0);
  const final = round2(Number(total) || 0);
  const split = splitGst(gst, supplyType === "inter" ? "inter" : "intra");
  return {
    subtotal: sum((l) => l.gross),
    discount: sum((l) => l.lineDiscount + l.overallShare),
    taxable: round2(final - gst),
    gst,
    cgst: split.cgst,
    sgst: split.sgst,
    igst: split.igst,
    final,
  };
}

/** "5%" → CGST 2.5% + SGST 2.5%, as text for a GST row */
export function gstRateText(rate: number, supplyType: SupplyType | string | null | undefined): string {
  const r = Number(rate) || 0;
  if (supplyType === "inter") return `IGST ${r}%`;
  const half = round2(r / 2);
  return `CGST ${half}% + SGST ${half}%`;
}

export interface PageBudget<T> {
  /** space one block takes (rows, mm, px … any unit) */
  size: (block: T) => number;
  /** space for blocks on the first sheet (its header is taller) */
  first: number;
  /** space for blocks on every later sheet */
  rest: number;
  /** space the totals need under the items on the last sheet */
  totals: number;
}

/**
 * Splits item blocks into sheets. A block is never split across sheets, and
 * the last sheet keeps room for the totals (they move to a sheet of their own
 * when needed).
 */
export function paginateBlocks<T>(blocks: T[], budget: PageBudget<T>): T[][] {
  const cap = (pageIdx: number) => (pageIdx === 0 ? budget.first : budget.rest);
  const pages: T[][] = [];
  let page: T[] = [];
  let used = 0;
  for (const b of blocks) {
    const h = budget.size(b);
    if (page.length > 0 && used + h > cap(pages.length)) {
      pages.push(page);
      page = [];
      used = 0;
    }
    page.push(b);
    used += h;
  }
  // The totals must fit under the last sheet's items. If they don't, the
  // last item moves to a new sheet with the totals (or, when the sheet holds
  // a single item, the totals get a sheet of their own).
  const usedBy = (items: T[]) => items.reduce((sum, b) => sum + budget.size(b), 0);
  if (page.length > 0 && usedBy(page) + budget.totals > cap(pages.length)) {
    if (page.length > 1) {
      const last = page.pop() as T;
      pages.push(page);
      page = [last];
    } else {
      pages.push(page);
      page = [];
    }
  }
  pages.push(page);
  return pages;
}
