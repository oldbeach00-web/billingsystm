"use client";

import { Suspense, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, Loader2, Plus, Search, Trash2 } from "lucide-react";
import { cn, formatCurrency } from "@/lib/utils";
import { matchesProductSearch, productForCode } from "@/lib/barcode";
import { GstRateInput } from "@/components/GstRateInput";
import { DiscountInput } from "@/components/DiscountInput";
import {
  APP_TIME_ZONE,
  clampNumber,
  type DiscountType,
  lineNet,
  localDateString,
  priceLines,
  productGstRate,
  round2,
  roundOffProblem,
  roundToRupee,
  splitGst,
  toPaise,
  type SupplyType,
} from "@/lib/billing";
import { db } from "@/lib/db";
import {
  initialAccountId,
  loadAll,
  modeLabel,
  type FinanceAccount,
  type PaymentMode,
  type Supplier,
} from "@/lib/finance";
import {
  AccountSelect,
  ErrorBanner,
  Field,
  Loading,
  ModeSelect,
  PageHeader,
  accountProblem,
  cardClass,
  inputClass,
  primaryButton,
  secondaryButton,
} from "@/components/finance/ui";
import { useLoad } from "@/components/finance/useLoad";

interface ProductLite {
  id: string;
  sku: string;
  barcode?: string | null;
  name: string;
  hsn_sac: string | null;
  unit_of_measure: string | null;
  cost_price: number | null;
  stock_quantity: number;
  gst_applicable: boolean | null;
  tax_rate: number | null;
  is_active: boolean;
}

interface Line {
  key: string;
  product_id: string | null;
  description: string;
  hsn_sac: string;
  unit: string;
  quantity: string;
  unit_cost: string;
  /** "percent": discount is a %; "amount": discount is ₹ off the line */
  discount_type: DiscountType;
  /** the % or ₹ typed */
  discount: string;
  tax_rate: number;
}

interface PaymentRow {
  key: string;
  mode: PaymentMode;
  account_id: string;
  amount: string;
  reference: string;
  /** Day the money was paid (shop's time zone); defaults to today */
  paid_on: string;
}

let keySeq = 0;
const nextKey = () => `k${++keySeq}`;
const num = (v: string) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : 0);

const loadPage = async () => {
  const [suppliers, products, accounts, settings] = await Promise.all([
    loadAll<Supplier>("suppliers", "name"),
    loadAll<ProductLite>("products", "name", true, (q) => q.eq("is_active", true)),
    loadAll<FinanceAccount>("finance_accounts", "name"),
    loadAll<{ id: string; key: string; value: unknown }>("settings", "key", true, (q) => q.eq("key", "shop_gstin")),
  ]);
  const shopGstin = typeof settings[0]?.value === "string" ? (settings[0].value as string) : "";
  return { suppliers, products, accounts, shopGstin };
};

/** GSTINs start with the 2-digit state code; different codes → inter-state (IGST). */
function supplyFromGstin(shopGstin: string, supplierGstin: string | null | undefined): SupplyType {
  const a = shopGstin.trim().slice(0, 2);
  const b = String(supplierGstin ?? "").trim().slice(0, 2);
  return /^\d\d$/.test(a) && /^\d\d$/.test(b) && a !== b ? "inter" : "intra";
}

function NewPurchaseInvoice() {
  const router = useRouter();
  const params = useSearchParams();
  const { data, error, setError, isLoading } = useLoad(loadPage, {
    suppliers: [] as Supplier[],
    products: [] as ProductLite[],
    accounts: [] as FinanceAccount[],
    shopGstin: "",
  });
  const { suppliers, products, accounts, shopGstin } = data;
  const activeSuppliers = suppliers.filter((s) => s.is_active);

  const [supplierId, setSupplierId] = useState(params.get("supplier") ?? "");
  const [billNumber, setBillNumber] = useState("");
  const [billDate, setBillDate] = useState(() => localDateString());
  const [dueDate, setDueDate] = useState("");
  const [supplyOverride, setSupplyOverride] = useState<SupplyType | null>(null);
  const [notes, setNotes] = useState("");
  const [updateStock, setUpdateStock] = useState(true);
  const [updateCost, setUpdateCost] = useState(true);
  const [lines, setLines] = useState<Line[]>([]);
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  // Overall discount on the whole invoice: % of each line or ₹ split across them
  const [overallType, setOverallType] = useState<DiscountType>("percent");
  const [overallInput, setOverallInput] = useState("0");
  const [roundInput, setRoundInput] = useState("");
  const [search, setSearch] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  const supplier = suppliers.find((s) => s.id === supplierId);
  const supplyType: SupplyType = supplyOverride ?? supplyFromGstin(shopGstin, supplier?.gstin);

  // ── line maths (same as the database function) ──
  const asInput = (l: Line) => ({
    quantity: num(l.quantity),
    unit_price: num(l.unit_cost),
    discount_type: l.discount_type,
    discount_percentage: l.discount_type === "percent" ? num(l.discount) : 0,
    discount_value: l.discount_type === "amount" ? num(l.discount) : 0,
    tax_rate: l.tax_rate,
  });
  const overallValue = num(overallInput);
  const lineAmounts = priceLines(lines.map(asInput), { type: overallType, value: overallValue }, supplyType);
  const priced = lines.map((l, i) => ({ line: l, amounts: lineAmounts[i] }));
  const totals = priced.reduce(
    (t, { amounts }) => ({
      gross: round2(t.gross + amounts.gross_amount),
      discount: round2(t.discount + amounts.discount_amount),
      overall: round2(t.overall + amounts.overall_discount_share),
      taxable: round2(t.taxable + amounts.taxable_amount),
      tax: round2(t.tax + amounts.tax_amount),
      total: round2(t.total + amounts.total_amount),
    }),
    { gross: 0, discount: 0, overall: 0, taxable: 0, tax: 0, total: 0 }
  );
  // Value after item discounts: the most a ₹ overall discount can be
  const netBeforeOverall = round2(lines.reduce((s, l) => s + lineNet(asInput(l)), 0));
  const gst = splitGst(totals.tax, supplyType);
  // Round off (±₹0.99) so the total matches the supplier's rounded bill
  const roundOff = num(roundInput);
  const roundErr = roundOffProblem(roundOff);
  const grandTotal = round2(totals.total + roundOff);
  const paid = round2(payments.reduce((s, p) => s + num(p.amount), 0));
  const balance = round2(grandTotal - paid);

  const matches = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (q.length < 2) return [];
    return products
      .filter((p) => matchesProductSearch(p, q))
      .slice(0, 8);
  }, [search, products]);

  const addProduct = (p: ProductLite) => {
    setLines((ls) => [
      ...ls,
      {
        key: nextKey(),
        product_id: p.id,
        description: p.name,
        hsn_sac: p.hsn_sac ?? "",
        unit: p.unit_of_measure ?? "",
        quantity: "1",
        unit_cost: p.cost_price ? String(p.cost_price) : "",
        discount_type: "percent",
        discount: "0",
        tax_rate: productGstRate(p),
      },
    ]);
    setSearch("");
  };
  const addCustom = () =>
    setLines((ls) => [
      ...ls,
      { key: nextKey(), product_id: null, description: "", hsn_sac: "", unit: "", quantity: "1", unit_cost: "", discount_type: "percent", discount: "0", tax_rate: 0 },
    ]);
  const setLine = (key: string, patch: Partial<Line>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  // Switch a line between % and ₹, keeping the same discount in rupees
  const setLineDiscountType = (key: string, type: DiscountType) =>
    setLines((ls) =>
      ls.map((l) => {
        if (l.key !== key || l.discount_type === type) return l;
        const gross = round2(num(l.quantity) * num(l.unit_cost));
        const off = round2(gross - lineNet(asInput(l)));
        return type === "amount"
          ? { ...l, discount_type: "amount", discount: String(off) }
          : { ...l, discount_type: "percent", discount: String(gross > 0 ? clampNumber(round2((off / gross) * 100), 0, 100) : 0) };
      })
    );
  const switchOverallType = (type: DiscountType) => {
    if (type === overallType) return;
    setOverallInput(
      type === "amount"
        ? String(totals.overall)
        : String(netBeforeOverall > 0 ? clampNumber(round2((totals.overall / netBeforeOverall) * 100), 0, 100) : 0)
    );
    setOverallType(type);
  };

  const addPayment = () =>
    setPayments((ps) => [
      ...ps,
      {
        key: nextKey(),
        mode: "cash",
        account_id: initialAccountId(accounts, "cash"),
        amount: ps.length === 0 && grandTotal > 0 ? String(grandTotal) : "",
        reference: "",
        paid_on: localDateString(new Date(), APP_TIME_ZONE),
      },
    ]);
  const setPayment = (key: string, patch: Partial<PaymentRow>) =>
    setPayments((ps) => ps.map((p) => (p.key === key ? { ...p, ...patch } : p)));

  const problem = (() => {
    if (!supplierId) return "Choose the supplier.";
    if (lines.length === 0) return "Add at least one item.";
    for (const [i, l] of lines.entries()) {
      if (!l.description.trim()) return `Line ${i + 1}: enter a description.`;
      if (!(num(l.quantity) > 0)) return `Line ${i + 1}: quantity must be more than 0.`;
      if (num(l.unit_cost) < 0 || l.unit_cost.trim() === "") return `Line ${i + 1}: enter the cost.`;
      const d = num(l.discount);
      if (d < 0) return `Line ${i + 1}: discount cannot be negative.`;
      if (l.discount_type === "percent" && d > 100) return `Line ${i + 1}: discount must be 0–100%.`;
      if (l.discount_type === "amount" && toPaise(d) > toPaise(round2(num(l.quantity) * num(l.unit_cost))))
        return `Line ${i + 1}: the ₹ discount is more than the line amount.`;
    }
    if (overallValue < 0) return "Overall discount cannot be negative.";
    if (overallType === "percent" && overallValue > 100) return "Overall discount must be 0–100%.";
    if (overallType === "amount" && toPaise(overallValue) > toPaise(netBeforeOverall))
      return `Overall discount cannot be more than ${formatCurrency(netBeforeOverall)} (the value after item discounts).`;
    if (roundErr) return roundErr;
    if (!(grandTotal > 0)) return "The invoice total must be more than ₹0.";
    if (dueDate && dueDate < billDate) return "The due date cannot be before the invoice date.";
    for (const p of payments) {
      if (!(num(p.amount) > 0)) return "Enter an amount for each payment (or remove it).";
      if (!p.paid_on) return "Enter the date each payment was made.";
      if (p.paid_on > localDateString(new Date(), APP_TIME_ZONE)) return "A payment date can't be in the future.";
      const accErr = accountProblem(accounts, p.mode, p.account_id);
      if (accErr) return accErr;
    }
    if (toPaise(paid) > toPaise(grandTotal)) return "Payments cannot be more than the invoice total.";
    return null;
  })();

  const save = async () => {
    if (problem) {
      setError(problem);
      return;
    }
    setIsSaving(true);
    setError(null);
    const { data: res, error: err } = await db.rpc("create_purchase_invoice", {
      p_supplier_id: supplierId,
      p_bill_number: billNumber.trim() || null,
      p_bill_date: billDate,
      p_due_date: dueDate || null,
      p_supply_type: supplyType,
      p_notes: notes.trim() || null,
      p_update_stock: updateStock,
      p_update_cost_price: updateStock && updateCost,
      p_items: lines.map((l) => ({
        product_id: l.product_id,
        description: l.description.trim(),
        hsn_sac: l.hsn_sac.trim() || null,
        quantity: num(l.quantity),
        unit_cost: num(l.unit_cost),
        discount_type: l.discount_type,
        discount_percentage: l.discount_type === "percent" ? num(l.discount) : 0,
        discount_amount: l.discount_type === "amount" ? round2(num(l.discount)) : 0,
        tax_rate: l.tax_rate,
      })),
      p_payments: payments.map((p) => ({
        mode: p.mode,
        account_id: p.account_id,
        amount: round2(num(p.amount)),
        reference: p.reference.trim() || null,
        date: p.paid_on,
      })),
      p_overall_discount_type: overallType,
      p_overall_discount_value: round2(overallValue),
      p_round_off: round2(roundOff),
    });
    setIsSaving(false);
    if (err) {
      const e = err as { code?: string; message?: string };
      setError(
        e.code === "PGRST202"
          ? "The database is missing the discount-aware purchase invoice function. Run supabase/migrations/20261215000000_fixed_discounts.sql first."
          : e.code === "23505" && e.message?.includes("supplier_bills_number_unique")
            ? "This supplier already has a bill with that bill number."
            : e.message || "Could not save the purchase invoice."
      );
      return;
    }
    router.push(`/dashboard/suppliers/purchases/${(res as { id: string }).id}?saved=1`);
  };

  if (isLoading) return <Loading />;

  return (
    <div className="space-y-6">
      <PageHeader title="New Purchase Invoice" subtitle="Record goods bought from a supplier: stock goes up, the supplier is owed, and any payment made now is recorded">
        <Link href="/dashboard/suppliers/purchases" className={secondaryButton}>
          <ArrowLeft className="w-4 h-4" /> Purchase invoices
        </Link>
      </PageHeader>

      <ErrorBanner message={error} />

      {activeSuppliers.length === 0 ? (
        <div className={cn(cardClass, "p-6 text-sm text-gray-600 dark:text-gray-300")}>
          No suppliers yet. <Link href="/dashboard/suppliers" className="text-indigo-600 underline">Add a supplier</Link> first.
        </div>
      ) : (
        <>
          <div className={cn(cardClass, "p-5 grid grid-cols-1 md:grid-cols-3 gap-4")}>
            <Field label="Supplier *">
              <select value={supplierId} onChange={(e) => { setSupplierId(e.target.value); setSupplyOverride(null); }} className={inputClass} aria-label="Supplier">
                <option value="">Choose supplier…</option>
                {activeSuppliers.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}{s.gstin ? ` · ${s.gstin}` : ""}</option>
                ))}
              </select>
            </Field>
            <Field label="Supplier invoice number">
              <input value={billNumber} onChange={(e) => setBillNumber(e.target.value)} className={inputClass} placeholder="e.g. FF/2026/118" aria-label="Supplier invoice number" />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Invoice date">
                <input type="date" value={billDate} onChange={(e) => setBillDate(e.target.value)} className={inputClass} aria-label="Invoice date" />
              </Field>
              <Field label="Due date">
                <input type="date" value={dueDate} min={billDate} onChange={(e) => setDueDate(e.target.value)} className={inputClass} aria-label="Due date" />
              </Field>
            </div>
            <Field label="GST type">
              <select value={supplyType} onChange={(e) => setSupplyOverride(e.target.value as SupplyType)} className={inputClass} aria-label="GST type">
                <option value="intra">Same state – CGST + SGST</option>
                <option value="inter">Other state – IGST</option>
              </select>
            </Field>
            <Field label="Notes">
              <input value={notes} onChange={(e) => setNotes(e.target.value)} className={inputClass} placeholder="Optional" aria-label="Notes" />
            </Field>
            <div className="space-y-2 text-sm text-gray-700 dark:text-gray-300 md:pt-6">
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={updateStock} onChange={(e) => setUpdateStock(e.target.checked)} name="update_stock" />
                Add these items to stock
              </label>
              <label className={cn("flex items-center gap-2", !updateStock && "opacity-50")}>
                <input type="checkbox" checked={updateStock && updateCost} disabled={!updateStock} onChange={(e) => setUpdateCost(e.target.checked)} name="update_cost" />
                Update product cost price
              </label>
            </div>
          </div>

          <div className={cn(cardClass, "p-5 space-y-4")}>
            <div className="flex flex-col sm:flex-row gap-3">
              <div className="relative flex-1">
                <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  onKeyDown={(e) => {
                    // Barcode scanners type the code and press Enter
                    if (e.key !== "Enter") return;
                    e.preventDefault();
                    const scanned = productForCode(products, search);
                    if (scanned) addProduct(scanned);
                  }}
                  placeholder="Scan a barcode, or search products by name or SKU to add…"
                  className={cn(inputClass, "pl-9")}
                  aria-label="Scan a barcode or search products"
                />
                {matches.length > 0 && (
                  <div className="absolute z-20 mt-1 w-full bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg shadow-lg max-h-64 overflow-y-auto">
                    {matches.map((p) => (
                      <button key={p.id} type="button" onClick={() => addProduct(p)} className="w-full text-left px-4 py-2 hover:bg-gray-50 dark:hover:bg-gray-700 text-sm">
                        <span className="font-medium text-gray-900 dark:text-white">{p.name}</span>
                        <span className="block text-xs text-gray-500">
                          {p.sku} · in stock {Number(p.stock_quantity)} {p.unit_of_measure} · last cost {formatCurrency(Number(p.cost_price || 0))}
                          {productGstRate(p) ? ` · GST ${productGstRate(p)}%` : ""}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <button type="button" onClick={addCustom} className={secondaryButton}>
                <Plus className="w-4 h-4" /> Other charge / item
              </button>
            </div>

            <div className="overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead className="text-xs uppercase text-gray-500 dark:text-gray-400">
                  <tr>
                    <th className="px-2 py-2 text-left">Item</th>
                    <th className="px-2 py-2 text-left">HSN</th>
                    <th className="px-2 py-2 text-right">Qty</th>
                    <th className="px-2 py-2 text-right">Cost / unit</th>
                    <th className="px-2 py-2 text-right">Disc (% / ₹)</th>
                    <th className="px-2 py-2 text-right">GST %</th>
                    <th className="px-2 py-2 text-right">Taxable</th>
                    <th className="px-2 py-2 text-right">GST</th>
                    <th className="px-2 py-2 text-right">Total</th>
                    <th />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                  {priced.length === 0 && (
                    <tr><td colSpan={10} className="px-2 py-6 text-center text-gray-500">Search for a product above, or add another charge such as freight.</td></tr>
                  )}
                  {priced.map(({ line: l, amounts: a }) => (
                    <tr key={l.key} data-line={l.description}>
                      <td className="px-2 py-2 min-w-[180px]">
                        {l.product_id ? (
                          <span className="font-medium text-gray-900 dark:text-white">{l.description}</span>
                        ) : (
                          <input value={l.description} onChange={(e) => setLine(l.key, { description: e.target.value })} className={inputClass} placeholder="e.g. Freight" aria-label="Description" />
                        )}
                        {!l.product_id && <span className="block text-xs text-gray-500">not added to stock</span>}
                      </td>
                      <td className="px-2 py-2 w-24"><input value={l.hsn_sac} onChange={(e) => setLine(l.key, { hsn_sac: e.target.value })} className={inputClass} aria-label="HSN" /></td>
                      <td className="px-2 py-2 w-32">
                        <div className="relative">
                          <input type="number" min="0" step="0.01" value={l.quantity} onChange={(e) => setLine(l.key, { quantity: e.target.value })} className={cn(inputClass, "text-right", l.unit && "pr-10")} aria-label="Quantity" />
                          {l.unit && <span className="pointer-events-none absolute inset-y-0 right-2 flex items-center text-xs text-gray-500">{l.unit}</span>}
                        </div>
                      </td>
                      <td className="px-2 py-2 w-28"><input type="number" min="0" step="0.01" value={l.unit_cost} onChange={(e) => setLine(l.key, { unit_cost: e.target.value })} className={cn(inputClass, "text-right")} aria-label="Cost per unit" /></td>
                      <td className="px-2 py-2 w-32">
                        <DiscountInput
                          type={l.discount_type}
                          value={l.discount}
                          invalid={
                            num(l.discount) < 0 ||
                            (l.discount_type === "percent" && num(l.discount) > 100) ||
                            (l.discount_type === "amount" && toPaise(num(l.discount)) > toPaise(a.gross_amount))
                          }
                          onValueChange={(v) => setLine(l.key, { discount: v })}
                          onTypeChange={(t) => setLineDiscountType(l.key, t)}
                          ariaLabel="Discount"
                          className="py-0.5"
                        />
                        {a.discount_amount > 0 && (
                          <span className="block text-right text-[10px] text-gray-500 mt-0.5">
                            {l.discount_type === "amount"
                              ? `${a.gross_amount > 0 ? round2((a.discount_amount / a.gross_amount) * 100) : 0}%`
                              : `− ${formatCurrency(a.discount_amount)}`}
                          </span>
                        )}
                      </td>
                      <td className="px-2 py-2 w-24">
                        <GstRateInput value={l.tax_rate} onChange={(rate) => setLine(l.key, { tax_rate: rate })} className={inputClass} ariaLabel="GST percent" />
                      </td>
                      <td className="px-2 py-2 text-right whitespace-nowrap">{formatCurrency(a.taxable_amount)}</td>
                      <td className="px-2 py-2 text-right whitespace-nowrap">{formatCurrency(a.tax_amount)}</td>
                      <td className="px-2 py-2 text-right whitespace-nowrap font-semibold">{formatCurrency(a.total_amount)}</td>
                      <td className="px-2 py-2 text-right">
                        <button type="button" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))} className="text-red-600 hover:text-red-800" title="Remove line"><Trash2 className="w-4 h-4" /></button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className={cn(cardClass, "p-5 space-y-3")}>
              <div className="flex items-center justify-between">
                <h3 className="font-semibold text-gray-900 dark:text-white">Paid now</h3>
                <button type="button" onClick={addPayment} className="text-sm text-indigo-600 hover:underline inline-flex items-center gap-1">
                  <Plus className="w-4 h-4" /> Add payment
                </button>
              </div>
              {payments.length === 0 && (
                <p className="text-sm text-gray-500">Nothing paid yet: the full amount is added to what you owe this supplier. You can pay later from Suppliers.</p>
              )}
              {payments.map((p, i) => (
                <div key={p.key} className="rounded-lg border border-gray-200 dark:border-gray-700 p-3 space-y-3" data-payment={i}>
                  <div className="flex items-center justify-between text-xs font-semibold uppercase text-gray-500">
                    Payment {i + 1}
                    <button type="button" onClick={() => setPayments((ps) => ps.filter((x) => x.key !== p.key))} className="text-red-600 hover:text-red-800" title="Remove payment"><Trash2 className="w-4 h-4" /></button>
                  </div>
                  <ModeSelect value={p.mode} onChange={(mode) => setPayment(p.key, { mode, account_id: initialAccountId(accounts, mode) })} />
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label={`${modeLabel(p.mode)} account`}>
                      <AccountSelect accounts={accounts} mode={p.mode} value={p.account_id} onChange={(id) => setPayment(p.key, { account_id: id })} outgoing={num(p.amount)} />
                    </Field>
                    <Field label="Amount (₹)">
                      <input type="number" min="0.01" step="0.01" value={p.amount} onChange={(e) => setPayment(p.key, { amount: e.target.value })} className={cn(inputClass, "text-right")} aria-label="Payment amount" />
                    </Field>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Paid on">
                      <input type="date" value={p.paid_on} max={localDateString(new Date(), APP_TIME_ZONE)} onChange={(e) => setPayment(p.key, { paid_on: e.target.value })} className={inputClass} aria-label="Payment date" />
                    </Field>
                    <Field label="Reference (UPI ref / cheque no.)">
                      <input value={p.reference} onChange={(e) => setPayment(p.key, { reference: e.target.value })} className={inputClass} aria-label="Payment reference" />
                    </Field>
                  </div>
                </div>
              ))}
            </div>

            <div className={cn(cardClass, "p-5 text-sm text-gray-700 dark:text-gray-300")} data-summary>
              <h3 className="font-semibold text-gray-900 dark:text-white mb-3">Summary</h3>
              <SumRow label="Items value" value={totals.gross} />
              {totals.discount > 0 && <SumRow label="Less: item discounts" value={-totals.discount} />}
              <div className="flex items-center justify-between gap-3 py-1">
                <span>Overall discount</span>
                <DiscountInput
                  type={overallType}
                  value={overallInput}
                  invalid={
                    overallValue < 0 ||
                    (overallType === "percent" && overallValue > 100) ||
                    (overallType === "amount" && toPaise(overallValue) > toPaise(netBeforeOverall))
                  }
                  onValueChange={setOverallInput}
                  onTypeChange={switchOverallType}
                  ariaLabel="Overall discount"
                  className="w-32"
                />
              </div>
              {totals.overall > 0 && (
                <SumRow
                  label={`Less: overall discount${overallType === "percent" ? ` (${overallValue}%)` : ""}`}
                  value={-totals.overall}
                />
              )}
              <SumRow label="Taxable value" value={totals.taxable} />
              {supplyType === "inter" ? (
                <SumRow label="IGST" value={gst.igst} />
              ) : (
                <>
                  <SumRow label="CGST" value={gst.cgst} />
                  <SumRow label="SGST" value={gst.sgst} />
                </>
              )}
              <div className="flex items-center justify-between gap-3 py-1" data-round-off>
                <span>Round off</span>
                <span className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setRoundInput(String(roundToRupee(totals.total)))}
                    className="text-xs text-indigo-600 hover:underline dark:text-indigo-400"
                  >
                    To nearest ₹
                  </button>
                  <input
                    value={roundInput}
                    onChange={(e) => setRoundInput(e.target.value)}
                    inputMode="decimal"
                    placeholder="0.00"
                    aria-label="Round off"
                    className={cn(inputClass, "w-24 text-right", roundErr && "border-red-500")}
                  />
                </span>
              </div>
              {roundErr && <p className="text-xs text-red-600">{roundErr}</p>}
              <SumRow label="Invoice total" value={grandTotal} strong />
              <SumRow label="Paid now" value={paid} />
              <SumRow label="Balance owed to supplier" value={balance} strong tone={balance < 0 ? "bad" : undefined} />
              {problem && lines.length > 0 && <p className="mt-3 text-xs text-amber-700 dark:text-amber-300">{problem}</p>}
              <button type="button" onClick={save} disabled={isSaving || !!problem} className={cn(primaryButton, "w-full justify-center mt-4")}>
                {isSaving && <Loader2 className="w-4 h-4 animate-spin" />} Save Purchase Invoice
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function SumRow({ label, value, strong, tone }: { label: string; value: number; strong?: boolean; tone?: "bad" }) {
  return (
    <div className={cn("flex justify-between py-1.5", strong && "font-semibold border-t border-gray-200 dark:border-gray-700 mt-1 pt-2")}>
      <span>{label}</span>
      <span className={cn(tone === "bad" && "text-red-600")}>{formatCurrency(value)}</span>
    </div>
  );
}

export default function NewPurchaseInvoicePage() {
  return (
    <Suspense fallback={<Loading />}>
      <NewPurchaseInvoice />
    </Suspense>
  );
}
