/**
 * Billing math shared by the invoice, payment and report screens.
 *
 * Must stay in sync with public.create_invoice() and
 * public.create_purchase_invoice() in
 * supabase/migrations/20261215000000_fixed_discounts.sql,
 * which recompute these amounts on the server and are authoritative.
 *
 * Customer bills made from 2026-12-19 on (invoices.prices_include_gst) treat
 * the selling price as INCLUDING GST (MRP style): after its discounts the line
 * amount is what the customer pays, and GST is taken out of it
 * (see public.create_invoice() in 20261219000000_gst_inclusive_prices.sql).
 * Older bills and all purchase invoices add GST on top of each line after its
 * discounts. Within the shop's state the GST is CGST + SGST at half the rate
 * each, each rounded to paise, so the two halves are always equal; across
 * states it is IGST at the full rate.
 */

/**
 * Bill lines in the order they were entered: numbered lines (line_no, newer
 * bills) by number, after any older unnumbered lines in the order given.
 */
export function inLineOrder<T extends { line_no?: number | null }>(lines: T[]): T[] {
  return lines
    .map((l, i) => ({ l, i }))
    .sort((a, b) => {
      const x = a.l.line_no ?? null;
      const y = b.l.line_no ?? null;
      if (x === null || y === null) return x === y ? a.i - b.i : x === null ? -1 : 1;
      return x - y || a.i - b.i;
    })
    .map((p) => p.l);
}

/**
 * Printed title of a customer bill. A GST-registered shop (GSTIN in Settings)
 * prints "TAX INVOICE" when the bill charges GST and "BILL OF SUPPLY" when
 * nothing on it is taxed; a shop without a GSTIN prints "INVOICE".
 */
export function billTitle(isDraft: boolean, hasGst: boolean, shopGstin: string | null | undefined): string {
  if (isDraft) return "DRAFT";
  if (hasGst) return "TAX INVOICE";
  return shopGstin && shopGstin.trim() ? "BILL OF SUPPLY" : "INVOICE";
}

/** Rounds to 2 decimals (half away from zero), cancelling float noise first. */
export function round2(value: number): number {
  const cents = Number((Math.abs(value) * 100).toPrecision(12));
  return (Math.sign(value) * Math.round(cents)) / 100;
}

/** Converts a rupee amount to integer paise for exact comparisons. */
export function toPaise(value: number): number {
  return Math.round(round2(value) * 100);
}

/**
 * Round off on a purchase invoice: at most ±₹0.99 with 2 decimals, as
 * private.check_round_off() in 20261231000000_purchases_records.sql allows.
 * Returns the problem, or null when the value is fine.
 */
export function roundOffProblem(value: number): string | null {
  if (!Number.isFinite(value)) return "Enter the round off as a number, e.g. -0.20.";
  if (toPaise(value) / 100 !== value) return "The round off can have at most 2 decimals.";
  if (Math.abs(value) >= 1) return "The round off must be between -0.99 and 0.99.";
  return null;
}

/** The round off that brings a total to the nearest rupee (e.g. 1,180.21 → -0.21). */
export function roundToRupee(total: number): number {
  return round2(Math.round(round2(total)) - round2(total));
}

/** Clamps a numeric input into [min, max], mapping NaN to min. */
export function clampNumber(value: number, min: number, max = Infinity): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** A discount entered as a percentage or as a fixed rupee amount. */
export type DiscountType = "percent" | "amount";

export interface LineInput {
  quantity: number;
  unit_price: number;
  /** used when discount_type is "percent" (the default) */
  discount_percentage: number;
  /** "percent" (default) or "amount" (₹ off this line) */
  discount_type?: DiscountType;
  /** ₹ off this line, used when discount_type is "amount" */
  discount_value?: number;
  /** GST % added on top (0 for non-GST items) */
  tax_rate?: number;
}

/**
 * The line's own discount in ₹. A ₹ discount is rounded to paise and kept
 * within 0 … gross (the server refuses more than the line amount, so the
 * screen checks that before saving). Mirrors private.line_discount().
 */
export function lineDiscountAmount(gross: number, line: Pick<LineInput, "discount_type" | "discount_percentage" | "discount_value">): number {
  if (line.discount_type === "amount") {
    return round2(clampNumber(Number(line.discount_value), 0, gross));
  }
  return round2(gross * (Number(line.discount_percentage) / 100));
}

/**
 * Taxable value and GST of a line amount (after all its discounts).
 * GST on top: taxable = amount, GST = amount × rate.
 * Price includes GST: GST = amount × rate / (100 + rate), taxable = amount − GST.
 * Mirrors private.line_gst() in the database.
 */
export function lineGst(
  amount: number,
  rate: number,
  supplyType: SupplyType = "intra",
  pricesIncludeGst = false
): { taxable: number; tax: number } {
  const r = Number(rate) || 0;
  const a = round2(amount);
  let tax: number;
  if (pricesIncludeGst) {
    tax =
      supplyType === "inter"
        ? round2((a * r) / (100 + r))
        : round2(2 * round2((a * r) / (2 * (100 + r))));
    return { taxable: round2(a - tax), tax };
  }
  tax = supplyType === "inter" ? round2(a * (r / 100)) : round2(2 * round2(a * (r / 200)));
  return { taxable: a, tax };
}

/**
 * New customer bills: the selling price includes GST. Matches
 * create_invoice() (invoices.prices_include_gst = true). Purchase invoices
 * still add GST on top.
 */
export const NEW_INVOICES_INCLUDE_GST = true;

export interface LineAmounts {
  /** quantity × unit_price */
  gross_amount: number;
  /** line-level discount */
  discount_amount: number;
  /** this line's share of the overall (invoice-level) discount */
  overall_discount_share: number;
  /** value before GST: gross − discounts (GST on top), or that amount less
   *  the GST inside it (price includes GST) */
  taxable_amount: number;
  /** GST % applied to this line */
  tax_rate: number;
  /** GST on this line: taxable × rate */
  tax_amount: number;
  /** taxable + GST (with GST-inclusive prices: gross − all discounts) */
  total_amount: number;
}

/**
 * Computes one line: line discount first, then its share of the overall
 * discount: `overallDiscountPct` of the line, or a ₹ share given directly
 * (see priceLines, which splits a ₹ overall discount across lines).
 */
export function computeLineAmounts(
  line: LineInput,
  overallDiscountPct = 0,
  supplyType: SupplyType = "intra",
  overallShare?: number,
  pricesIncludeGst = false
): LineAmounts {
  const gross_amount = round2(line.quantity * line.unit_price);
  const discount_amount = lineDiscountAmount(gross_amount, line);
  const net = round2(gross_amount - discount_amount);
  const overall_discount_share =
    overallShare !== undefined
      ? round2(clampNumber(overallShare, 0, net))
      : round2(net * (overallDiscountPct / 100));
  const tax_rate = Number(line.tax_rate) || 0;
  // CGST = SGST = half the GST, each rounded; IGST = the full GST
  const { taxable: taxable_amount, tax: tax_amount } = lineGst(
    round2(net - overall_discount_share),
    tax_rate,
    supplyType,
    pricesIncludeGst
  );
  const total_amount = round2(taxable_amount + tax_amount);

  return {
    gross_amount,
    discount_amount,
    overall_discount_share,
    taxable_amount,
    tax_rate,
    tax_amount,
    total_amount,
  };
}

/**
 * Splits a ₹ amount across lines in proportion to their values, in paise.
 * The shares add up exactly to the amount and no share is above its line:
 * each line gets the floor of its exact share, and the paise left over go
 * to the lines with the largest remainders (earlier line on a tie).
 * Mirrors private.allocate_discount() in the database. The amount is capped
 * at the lines' total (the screen refuses more before saving).
 */
export function allocateDiscount(nets: number[], amount: number): number[] {
  const paise = nets.map((n) => BigInt(Math.max(0, toPaise(n))));
  const total = paise.reduce((a, b) => a + b, BigInt(0));
  let d = BigInt(Math.max(0, toPaise(amount)));
  if (d > total) d = total;
  if (total === BigInt(0) || d === BigInt(0)) return nets.map(() => 0);
  const floors = paise.map((n) => (d * n) / total);
  const rems = paise.map((n) => (d * n) % total);
  let left = Number(d - floors.reduce((a, b) => a + b, BigInt(0)));
  const order = rems
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (const { i } of order) {
    if (left <= 0) break;
    floors[i] += BigInt(1);
    left--;
  }
  return floors.map((f) => Number(f) / 100);
}

export interface OverallDiscount {
  type: DiscountType;
  /** % (0–100) or ₹ */
  value: number;
}

/** Line value after its own discount, before the overall discount. */
export function lineNet(line: LineInput): number {
  const gross = round2(line.quantity * line.unit_price);
  return round2(gross - lineDiscountAmount(gross, line));
}

/**
 * Prices every line of a bill with its own discount (% or ₹) and the overall
 * discount (% of each line, or ₹ split across the lines). Same maths as
 * create_invoice() / create_purchase_invoice() in the database.
 */
export function priceLines(
  lines: LineInput[],
  overall: OverallDiscount,
  supplyType: SupplyType = "intra",
  pricesIncludeGst = false,
  /** sales bills: GST worked out per rate on the total (see spreadGstByRate) */
  gstPerRate = false
): LineAmounts[] {
  let priced: LineAmounts[];
  if (overall.type === "amount") {
    const shares = allocateDiscount(lines.map(lineNet), overall.value);
    priced = lines.map((l, i) => computeLineAmounts(l, 0, supplyType, shares[i], pricesIncludeGst));
  } else {
    priced = lines.map((l) => computeLineAmounts(l, overall.value, supplyType, undefined, pricesIncludeGst));
  }
  return gstPerRate ? spreadGstByRate(priced, supplyType, pricesIncludeGst) : priced;
}

/**
 * Sales bills: the GST for each rate is worked out once on that rate's total
 * (so many cheap lines don't each round up) and spread back over its lines a
 * paisa at a time, 2 paise for CGST + SGST so the halves stay equal: larger
 * lines first, the earlier line on a tie. With GST-inclusive prices only the
 * split between taxable value and GST moves; each line's total stays the same.
 * Mirrors private.spread_gst_by_rate() in the database.
 */
export function spreadGstByRate(
  lines: LineAmounts[],
  supplyType: SupplyType = "intra",
  pricesIncludeGst = false
): LineAmounts[] {
  const out = lines.map((l) => ({ ...l }));
  if (out.length < 2) return out;
  const unit = supplyType === "inter" ? 1 : 2; // paise
  const base = (l: LineAmounts) =>
    pricesIncludeGst ? toPaise(l.total_amount) : toPaise(l.total_amount) - toPaise(l.tax_amount);
  const rates = [...new Set(out.map((l) => Number(l.tax_rate) || 0))].filter((r) => r > 0);
  for (const rate of rates) {
    const idx = out.map((_, i) => i).filter((i) => (Number(out[i].tax_rate) || 0) === rate);
    const sumBase = idx.reduce((s, i) => s + base(out[i]), 0) / 100;
    const current = idx.reduce((s, i) => s + toPaise(out[i].tax_amount), 0);
    const target = toPaise(lineGst(sumBase, rate, supplyType, pricesIncludeGst).tax);
    let steps = Math.round((target - current) / unit);
    const dir = Math.sign(steps);
    steps = Math.abs(steps);
    const order = [...idx].sort((a, b) => base(out[b]) - base(out[a]) || a - b);
    while (steps > 0) {
      let moved = false;
      for (const i of order) {
        if (steps === 0) break;
        const l = out[i];
        const tax = toPaise(l.tax_amount);
        const tot = toPaise(l.total_amount);
        const next = tax + dir * unit;
        if ((pricesIncludeGst ? tot : tot - tax) <= 0 || next < 0 || (pricesIncludeGst && next > tot)) continue;
        l.tax_amount = next / 100;
        if (pricesIncludeGst) l.taxable_amount = (tot - next) / 100;
        else l.total_amount = (tot + dir * unit) / 100;
        steps--;
        moved = true;
      }
      if (!moved) break;
    }
  }
  return out;
}

export interface InvoiceTotals {
  /** sum of (gross − line discount), before the overall discount */
  subtotal: number;
  /** total overall discount */
  discount_amount: number;
  /** value before GST (GST on top: subtotal − overall discount;
   *  price includes GST: total − GST) */
  taxable_amount: number;
  /** total GST */
  tax_amount: number;
  total_amount: number;
}

export function computeInvoiceTotals(lines: LineAmounts[]): InvoiceTotals {
  const sum = (pick: (l: LineAmounts) => number) =>
    round2(lines.reduce((s, l) => s + pick(l), 0));

  return {
    subtotal: sum((l) => l.gross_amount - l.discount_amount),
    discount_amount: sum((l) => l.overall_discount_share),
    taxable_amount: sum((l) => l.taxable_amount),
    tax_amount: sum((l) => l.tax_amount),
    total_amount: sum((l) => l.total_amount),
  };
}

// ─── GST ──────────────────────────────────────────────────────────────────

/** Common GST rates offered as suggestions; any rate from 0 to 100% with up
 *  to two decimals can be typed (matches private.valid_gst_rate in the DB). */
export const GST_RATE_SUGGESTIONS = [0.1, 0.25, 1, 1.5, 3, 5, 12, 18, 28, 40] as const;

/** True for a GST % from 0 to 100 with at most two decimals. */
export function isValidGstRate(rate: number, { allowZero = true } = {}): boolean {
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) return false;
  if (!allowZero && rate === 0) return false;
  return Math.abs(rate * 100 - Math.round(rate * 100)) < 1e-9;
}

/** GST % for a product: its rate when GST applies, otherwise 0. */
export function productGstRate(
  product: { gst_applicable?: boolean | null; tax_rate?: number | null } | null | undefined
): number {
  if (!product?.gst_applicable) return 0;
  return Number(product.tax_rate) || 0;
}

export type SupplyType = "intra" | "inter";

/** Compares state names loosely: case, spaces and punctuation are ignored. */
export function normalizeState(state: string | null | undefined): string {
  return String(state ?? "").toLowerCase().replace(/[^a-z]/g, "");
}

/**
 * Intra-state (CGST + SGST) unless both the shop's and the customer's state
 * are known and differ, in which case it's inter-state (IGST). A customer
 * without a state is treated as in the shop's state.
 */
export function supplyTypeFor(
  shopState: string | null | undefined,
  customerState: string | null | undefined
): SupplyType {
  const shop = normalizeState(shopState);
  const cust = normalizeState(customerState);
  return shop && cust && shop !== cust ? "inter" : "intra";
}

export interface GstSplit {
  cgst: number;
  sgst: number;
  igst: number;
}

/** Splits a GST amount: half CGST + half SGST within the state, else all IGST. */
export function splitGst(taxAmount: number, supplyType: SupplyType | null | undefined): GstSplit {
  const tax = round2(Number(taxAmount) || 0);
  if (supplyType === "inter") return { cgst: 0, sgst: 0, igst: tax };
  const cgst = round2(tax / 2);
  return { cgst, sgst: round2(tax - cgst), igst: 0 };
}

export interface GstRateRow {
  rate: number;
  taxable_amount: number;
  tax_amount: number;
}

/** Taxable value and GST per rate, for the GST summary on an invoice. */
export function gstByRate(
  lines: { tax_rate: number; tax_amount: number; taxable_amount: number }[],
  /** also list 0% lines, so the taxable column adds up to the bill's taxable value */
  includeZero = false
): GstRateRow[] {
  const map = new Map<number, GstRateRow>();
  for (const l of lines) {
    const rate = Number(l.tax_rate) || 0;
    if (rate <= 0 && !includeZero) continue;
    const row = map.get(rate) ?? { rate, taxable_amount: 0, tax_amount: 0 };
    row.taxable_amount = round2(row.taxable_amount + Number(l.taxable_amount));
    row.tax_amount = round2(row.tax_amount + Number(l.tax_amount));
    map.set(rate, row);
  }
  return [...map.values()].sort((a, b) => a.rate - b.rate);
}

export interface GstSummaryRow {
  hsn: string;
  rate: number;
  taxable: number;
  tax: number;
}

/**
 * GST summary for a printed bill: taxable value and GST for each HSN/SAC code
 * and rate (0% rows too, so the taxable column adds up to the bill's taxable
 * value). Sorted by rate, then HSN; lines without an HSN show "-".
 */
export function gstSummary(
  lines: { hsn_sac?: string | null; tax_rate: number; taxable: number; tax: number }[]
): GstSummaryRow[] {
  const map = new Map<string, GstSummaryRow>();
  for (const l of lines) {
    const hsn = (l.hsn_sac || "").trim() || "-";
    const rate = Number(l.tax_rate) || 0;
    const key = `${rate}|${hsn}`;
    const row = map.get(key) ?? { hsn, rate, taxable: 0, tax: 0 };
    row.taxable = round2(row.taxable + Number(l.taxable));
    row.tax = round2(row.tax + Number(l.tax));
    map.set(key, row);
  }
  return [...map.values()].sort((a, b) => a.rate - b.rate || a.hsn.localeCompare(b.hsn));
}

/** Indian states and union territories, for the shop and customer state pickers. */
export const INDIAN_STATES = [
  "Andaman and Nicobar Islands", "Andhra Pradesh", "Arunachal Pradesh", "Assam",
  "Bihar", "Chandigarh", "Chhattisgarh", "Dadra and Nagar Haveli and Daman and Diu",
  "Delhi", "Goa", "Gujarat", "Haryana", "Himachal Pradesh", "Jammu and Kashmir",
  "Jharkhand", "Karnataka", "Kerala", "Ladakh", "Lakshadweep", "Madhya Pradesh",
  "Maharashtra", "Manipur", "Meghalaya", "Mizoram", "Nagaland", "Odisha",
  "Puducherry", "Punjab", "Rajasthan", "Sikkim", "Tamil Nadu", "Telangana",
  "Tripura", "Uttar Pradesh", "Uttarakhand", "West Bengal",
] as const;

/** State for the first two digits of a GSTIN (as spelt in INDIAN_STATES). Mirrors private.gstin_state(). */
const GSTIN_STATE_CODES: Record<string, (typeof INDIAN_STATES)[number]> = {
  "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh",
  "05": "Uttarakhand", "06": "Haryana", "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh",
  "10": "Bihar", "11": "Sikkim", "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur",
  "15": "Mizoram", "16": "Tripura", "17": "Meghalaya", "18": "Assam", "19": "West Bengal",
  "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh", "24": "Gujarat",
  "25": "Dadra and Nagar Haveli and Daman and Diu", "26": "Dadra and Nagar Haveli and Daman and Diu",
  "27": "Maharashtra", "28": "Andhra Pradesh", "29": "Karnataka", "30": "Goa", "31": "Lakshadweep",
  "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry", "35": "Andaman and Nicobar Islands",
  "36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh",
};

/** The state a GSTIN belongs to, or "" when it has no known state code. */
export function stateFromGstin(gstin: string | null | undefined): string {
  return GSTIN_STATE_CODES[String(gstin ?? "").trim().slice(0, 2)] ?? "";
}

export type PaymentStatus = "paid" | "partially_paid" | "due";

/** Status from amounts, compared in paise so float noise can't leave ₹0.00 due. */
export function computePaymentStatus(total: number, paid: number): PaymentStatus {
  const totalP = toPaise(total);
  const paidP = toPaise(paid);
  if (paidP >= totalP) return "paid";
  if (paidP > 0) return "partially_paid";
  return "due";
}

/** Timezone used where there's no browser (server rendering). */
export const APP_TIME_ZONE = process.env.NEXT_PUBLIC_APP_TIMEZONE || "Asia/Kolkata";

/**
 * YYYY-MM-DD for a calendar date. With no date it is today in the shop's time
 * zone (APP_TIME_ZONE), whatever the browser's clock is set to; a given date
 * is read in the browser's local timezone, or in `timeZone` when given. Never
 * UTC (toISOString would shift dates before 05:30 IST to the previous day).
 */
/** A YYYY-MM-DD date moved by whole days (calendar maths, the same in every time zone). */
export function addDaysIso(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** The first day of the month of a YYYY-MM-DD date. */
export function firstOfMonthIso(date: string): string {
  return `${date.slice(0, 8)}01`;
}

export function localDateString(date?: Date, timeZone?: string): string {
  if (!date) {
    date = new Date();
    timeZone = timeZone ?? APP_TIME_ZONE;
  }
  if (timeZone) {
    // en-CA formats as YYYY-MM-DD
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  }

  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

const ONES = [
  "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
  "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen",
  "Seventeen", "Eighteen", "Nineteen",
];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function belowHundred(n: number): string {
  if (n < 20) return ONES[n];
  return `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ""}`;
}

function belowThousand(n: number): string {
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  return [hundreds ? `${ONES[hundreds]} Hundred` : "", rest ? belowHundred(rest) : ""]
    .filter(Boolean)
    .join(" ");
}

/** Whole number in Indian numbering words (crore / lakh / thousand). */
function integerToWords(n: number): string {
  if (n === 0) return "Zero";
  const parts: string[] = [];
  const crore = Math.floor(n / 10000000);
  const lakh = Math.floor((n % 10000000) / 100000);
  const thousand = Math.floor((n % 100000) / 1000);
  const rest = n % 1000;
  if (crore) parts.push(`${integerToWords(crore)} Crore`);
  if (lakh) parts.push(`${belowHundred(lakh)} Lakh`);
  if (thousand) parts.push(`${belowHundred(thousand)} Thousand`);
  if (rest) parts.push(belowThousand(rest));
  return parts.join(" ");
}

/** e.g. 1062.5 → "Rupees One Thousand Sixty Two and Fifty Paise Only" */
export function amountInWords(amount: number): string {
  const paiseTotal = Math.round(round2(Math.abs(amount)) * 100);
  const rupees = Math.floor(paiseTotal / 100);
  const paise = paiseTotal % 100;
  return `Rupees ${integerToWords(rupees)}${
    paise ? ` and ${belowHundred(paise)} Paise` : ""
  } Only`;
}
