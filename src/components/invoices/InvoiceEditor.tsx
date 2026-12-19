"use client";

/**
 * Edit a saved customer bill or purchase invoice: add a forgotten item,
 * change quantity / price / discount / GST, remove an item, change the
 * overall discount. The preview uses the same maths as the database; the
 * edit itself is done by edit_invoice() / edit_purchase_invoice(), which
 * recalculate everything, move stock only by the difference and keep all
 * payments (a refund is recorded if the new total is below what was paid).
 */
import { asPriceType, PRICE_TYPE_LABEL, productPrice, type PriceType } from "@/lib/priceType";
import { useCallback, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, History, Loader2, Plus, Search, Trash2 } from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { exactCodeMatch, matchesProductSearch, productForCode } from "@/lib/barcode";
import {
  clampNumber,
  lineNet,
  priceLines,
  productGstRate,
  round2,
  roundOffProblem,
  roundToRupee,
  splitGst,
  toPaise,
  type DiscountType,
  type SupplyType,
} from "@/lib/billing";
import { db } from "@/lib/db";
import { fdb, initialAccountId, loadAll, modeLabel, type FinanceAccount, type PaymentMode } from "@/lib/finance";
import { reportDateTime } from "@/lib/dailyReport";
import { GstRateInput } from "@/components/GstRateInput";
import { DiscountInput } from "@/components/DiscountInput";
import {
  AccountSelect,
  accountProblem,
  ErrorBanner,
  Field,
  Loading,
  ModeSelect,
  cardClass,
  inputClass,
  primaryButton,
  secondaryButton,
} from "@/components/finance/ui";
import { useLoad } from "@/components/finance/useLoad";

type Kind = "sales" | "purchase";

interface ProductLite {
  id: string;
  sku: string;
  barcode?: string | null;
  name: string;
  hsn_sac: string | null;
  unit_of_measure: string | null;
  unit_price: number;
  wholesale_price?: number | null;
  cost_price: number | null;
  stock_quantity: number;
  gst_applicable: boolean | null;
  tax_rate: number | null;
}

interface EditLine {
  key: string;
  /** set for a line already on the invoice */
  item_id: string | null;
  product_id: string | null;
  description: string;
  hsn_sac: string;
  unit: string;
  quantity: string;
  price: string;
  discount_type: DiscountType;
  discount: string;
  tax_rate: number;
  /** a sales product line's GST is fixed (billed rate / product's rate) */
  gstLocked: boolean;
  /** quantity saved on the invoice (0 for new lines), for the stock preview */
  savedQty: number;
}

interface Doc {
  number: string;
  party: string;
  date: string;
  dueDate: string;
  notes: string;
  supply: SupplyType;
  total: number;
  tax: number;
  paid: number;
  overallType: DiscountType;
  overallValue: number;
  /** purchase only: round off (±₹0.99) kept in the total */
  roundOff?: number;
  /** purchase only: did this invoice add its items to stock? */
  stockUpdated: boolean;
  /** customer bill whose prices include GST (purchase invoices: GST on top) */
  inclusive?: boolean;
  /** customer bill: Retail or Wholesale (decides the price of added products) */
  priceType?: PriceType;
}

interface HistoryRow {
  id: string;
  edited_at: string;
  note: string | null;
  summary: {
    total_before: number;
    total_after: number;
    refund?: number;
    added: { description: string; quantity: number }[];
    removed: { description: string; quantity: number }[];
    changed: { description: string; quantity_before: number; quantity_after: number; price_before: number; price_after: number }[];
  };
}

let keySeq = 0;
const nextKey = () => `e${++keySeq}`;
const num = (v: string) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : 0);
const qtyText = (n: number) => String(Number(n));

async function loadDoc(kind: Kind, id: string) {
  const [products, accounts, history] = await Promise.all([
    loadAll<ProductLite>("products", "name", true, (q) => q.eq("is_active", true)),
    loadAll<FinanceAccount>("finance_accounts", "name"),
    loadAll<HistoryRow>("invoice_edit_history", "edited_at", false, (q) =>
      q.eq("entity_type", kind === "sales" ? "sales_invoice" : "purchase_invoice").eq("entity_id", id)
    ),
  ]);

  if (kind === "sales") {
    const [{ data: inv, error: e1 }, { data: items, error: e2 }] = await Promise.all([
      db
        .from("invoices")
        .select("invoice_number, status, issue_date, due_date, notes, supply_type, total_amount, tax_amount, amount_paid, overall_discount_type, overall_discount_value, subtotal, discount_amount, prices_include_gst, price_type, customer:customers(name)")
        .eq("id", id)
        .single(),
      db
        .from("invoice_items")
        .select("id, product_id, hsn_sac, description, quantity, unit_price, discount_type, discount_percentage, discount_amount, tax_rate, product:products(unit_of_measure)")
        .eq("invoice_id", id)
        .order("line_no", { ascending: true, nullsFirst: true })
        .order("created_at")
        .order("id"),
    ]);
    if (e1 || e2 || !inv) throw new Error((e1 || e2)?.message || "Could not load the invoice.");
    const i = inv as unknown as {
      invoice_number: string; status: string; issue_date: string; due_date: string; notes: string | null;
      supply_type: string | null; total_amount: number; tax_amount: number; amount_paid: number;
      overall_discount_type: string | null; overall_discount_value: number | null; subtotal: number;
      discount_amount: number; prices_include_gst: boolean | null; price_type: string | null; customer: { name: string } | null;
    };
    const overallType: DiscountType = i.overall_discount_type === "amount" ? "amount" : "percent";
    const doc: Doc & { status: string } = {
      status: i.status,
      number: i.invoice_number,
      party: i.customer?.name ?? "",
      date: i.issue_date,
      dueDate: i.due_date,
      notes: i.notes ?? "",
      supply: i.supply_type === "inter" ? "inter" : "intra",
      total: Number(i.total_amount),
      tax: Number(i.tax_amount || 0),
      paid: Number(i.amount_paid),
      overallType,
      // bills from before ₹ discounts stored only the amount: turn it back into a %
      overallValue:
        i.overall_discount_value !== null && i.overall_discount_value !== undefined
          ? Number(i.overall_discount_value)
          : Number(i.subtotal) > 0
          ? clampNumber(round2((Number(i.discount_amount || 0) / Number(i.subtotal)) * 100), 0, 100)
          : 0,
      stockUpdated: true,
      // bills from 2026-12-19 on: the price includes GST
      inclusive: Boolean(i.prices_include_gst),
      priceType: asPriceType(i.price_type),
    };
    const lines: EditLine[] = (items as unknown as {
      id: string; product_id: string | null; hsn_sac: string | null; description: string; quantity: number;
      unit_price: number; discount_type: string | null; discount_percentage: number; discount_amount: number;
      tax_rate: number; product: { unit_of_measure: string } | null;
    }[]).map((x) => ({
      key: nextKey(),
      item_id: x.id,
      product_id: x.product_id,
      description: x.description,
      hsn_sac: x.hsn_sac ?? "",
      unit: x.product?.unit_of_measure ?? "",
      quantity: qtyText(x.quantity),
      price: String(Number(x.unit_price)),
      discount_type: x.discount_type === "amount" ? "amount" : "percent",
      discount: String(x.discount_type === "amount" ? Number(x.discount_amount) : Number(x.discount_percentage)),
      tax_rate: Number(x.tax_rate || 0),
      gstLocked: Boolean(x.product_id),
      savedQty: Number(x.quantity),
    }));
    return { doc, lines, products, accounts, history };
  }

  const [{ data: bill, error: e1 }, { data: items, error: e2 }] = await Promise.all([
    fdb("supplier_bills")
      .select("bill_number, status, bill_date, due_date, notes, supply_type, amount, tax_amount, amount_paid, overall_discount_type, overall_discount_value, round_off, stock_updated, is_purchase_invoice, supplier:suppliers(name)")
      .eq("id", id)
      .single(),
    fdb("purchase_invoice_items")
      .select("id, product_id, hsn_sac, unit, description, quantity, unit_cost, discount_type, discount_percentage, discount_amount, tax_rate")
      .eq("bill_id", id)
      .order("line_no"),
  ]);
  if (e1 || e2 || !bill) throw new Error((e1 || e2)?.message || "Could not load the purchase invoice.");
  const doc: Doc & { status: string } = {
    status: bill.is_purchase_invoice ? bill.status : "not-purchase-invoice",
    number: bill.bill_number ?? "",
    party: bill.supplier?.name ?? "",
    date: bill.bill_date,
    dueDate: bill.due_date ?? "",
    notes: bill.notes ?? "",
    supply: bill.supply_type === "inter" ? "inter" : "intra",
    total: Number(bill.amount),
    tax: Number(bill.tax_amount || 0),
    paid: Number(bill.amount_paid),
    overallType: bill.overall_discount_type === "amount" ? "amount" : "percent",
    overallValue: Number(bill.overall_discount_value || 0),
    roundOff: Number(bill.round_off || 0),
    stockUpdated: Boolean(bill.stock_updated),
  };
  const lines: EditLine[] = (items as {
    id: string; product_id: string | null; hsn_sac: string | null; unit: string | null; description: string;
    quantity: number; unit_cost: number; discount_type: string | null; discount_percentage: number;
    discount_amount: number; tax_rate: number;
  }[]).map((x) => ({
    key: nextKey(),
    item_id: x.id,
    product_id: x.product_id,
    description: x.description,
    hsn_sac: x.hsn_sac ?? "",
    unit: x.unit ?? "",
    quantity: qtyText(x.quantity),
    price: String(Number(x.unit_cost)),
    discount_type: x.discount_type === "amount" ? "amount" : "percent",
    discount: String(x.discount_type === "amount" ? Number(x.discount_amount) : Number(x.discount_percentage)),
    tax_rate: Number(x.tax_rate || 0),
    gstLocked: false,
    savedQty: Number(x.quantity),
  }));
  return { doc, lines, products, accounts, history };
}

export function InvoiceEditor({ kind, id }: { kind: Kind; id: string }) {
  const loader = useCallback(() => loadDoc(kind, id), [kind, id]);
  const { data, error, setError, isLoading } = useLoad(loader, null as Awaited<ReturnType<typeof loadDoc>> | null);

  if (isLoading) return <Loading />;
  if (!data) return <ErrorBanner message={error || "Could not load the invoice."} />;
  return <EditorForm kind={kind} id={id} loaded={data} error={error} setError={setError} />;
}

function EditorForm({
  kind,
  id,
  loaded,
  error,
  setError,
}: {
  kind: Kind;
  id: string;
  loaded: Awaited<ReturnType<typeof loadDoc>>;
  error: string | null;
  setError: (e: string | null) => void;
}) {
  const router = useRouter();
  const { doc, products, accounts, history } = loaded;
  const backHref = kind === "sales" ? "/dashboard/invoices" : `/dashboard/suppliers/purchases/${id}`;
  const label = kind === "sales" ? `Invoice ${doc.number}` : `Purchase invoice ${doc.number || "(no number)"}`;

  const [lines, setLines] = useState<EditLine[]>(loaded.lines);
  const [overallType, setOverallType] = useState<DiscountType>(doc.overallType);
  const [overallInput, setOverallInput] = useState(String(doc.overallValue));
  const [roundInput, setRoundInput] = useState(doc.roundOff ? String(doc.roundOff) : "");
  const [dueDate, setDueDate] = useState(doc.dueDate);
  const [notes, setNotes] = useState(doc.notes);
  const [billNumber, setBillNumber] = useState(doc.number);
  const [billDate, setBillDate] = useState(doc.date);
  const [supply, setSupply] = useState<SupplyType>(doc.supply);
  const [search, setSearch] = useState("");
  // (+) under the last line: an inline product search that adds one line
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickSearch, setQuickSearch] = useState("");
  const [quickActive, setQuickActive] = useState(0);
  const [note, setNote] = useState("");
  const [refundMode, setRefundMode] = useState<PaymentMode>("cash");
  const [refundAccount, setRefundAccount] = useState(() => initialAccountId(accounts, "cash"));
  const [saving, setSaving] = useState(false);

  const editable = (doc as Doc & { status: string }).status;
  const blocked =
    editable === "cancelled"
      ? "This invoice is cancelled and cannot be edited."
      : editable === "draft"
      ? "This is a draft. Open it with \"Make bill\" to change it."
      : editable === "not-purchase-invoice"
      ? "Only purchase invoices with items can be edited here."
      : null;

  // ── maths (same as the database) ──
  const asInput = (l: EditLine) => ({
    quantity: num(l.quantity),
    unit_price: num(l.price),
    discount_type: l.discount_type,
    discount_percentage: l.discount_type === "percent" ? num(l.discount) : 0,
    discount_value: l.discount_type === "amount" ? num(l.discount) : 0,
    tax_rate: l.tax_rate,
  });
  const overallValue = num(overallInput);
  // sales bills: GST per rate, as edit_invoice() does; purchase bills keep GST per line
  const priced = priceLines(lines.map(asInput), { type: overallType, value: overallValue }, supply, Boolean(doc.inclusive), kind === "sales");
  const linesTotal = round2(priced.reduce((s, a) => s + a.total_amount, 0));
  // purchase invoices: round off (±₹0.99) on top of the lines
  const roundOff = kind === "purchase" ? num(roundInput) : 0;
  const roundErr = kind === "purchase" ? roundOffProblem(roundOff) : null;
  const total = round2(linesTotal + roundOff);
  const tax = round2(priced.reduce((s, a) => s + a.tax_amount, 0));
  const taxable = round2(priced.reduce((s, a) => s + a.taxable_amount, 0));
  const netBeforeOverall = round2(lines.reduce((s, l) => s + lineNet(asInput(l)), 0));
  const gst = splitGst(tax, supply);
  const excess = round2(Math.max(0, doc.paid - total));
  const newPaid = round2(doc.paid - excess);

  // Stock that will move: per product, new quantity − saved quantity
  const stockChanges = useMemo(() => {
    if (!doc.stockUpdated) return [];
    const map = new Map<string, { name: string; unit: string; delta: number }>();
    for (const l of loaded.lines) {
      if (!l.product_id) continue;
      const e = map.get(l.product_id) ?? { name: l.description, unit: l.unit, delta: 0 };
      e.delta = round2(e.delta - l.savedQty);
      map.set(l.product_id, e);
    }
    for (const l of lines) {
      if (!l.product_id) continue;
      const e = map.get(l.product_id) ?? { name: l.description, unit: l.unit, delta: 0 };
      e.delta = round2(e.delta + num(l.quantity));
      map.set(l.product_id, e);
    }
    return [...map.values()]
      .filter((e) => Math.abs(e.delta) > 1e-9)
      // a sale takes stock out, a purchase puts it in
      .map((e) => ({ ...e, stock: kind === "sales" ? -e.delta : e.delta }));
  }, [lines, loaded.lines, doc.stockUpdated, kind]);

  const matches = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (q.length < 2) return [];
    return products.filter((p) => matchesProductSearch(p, q)).slice(0, 8);
  }, [search, products]);
  const quickMatches = useMemo(() => {
    const q = quickSearch.trim().toLowerCase();
    if (!q) return [];
    return products.filter((p) => matchesProductSearch(p, q)).slice(0, 8);
  }, [quickSearch, products]);

  const setLine = (key: string, patch: Partial<EditLine>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const setLineDiscountType = (key: string, type: DiscountType) =>
    setLines((ls) =>
      ls.map((l) => {
        if (l.key !== key || l.discount_type === type) return l;
        const gross = round2(num(l.quantity) * num(l.price));
        const off = round2(gross - lineNet(asInput(l)));
        return type === "amount"
          ? { ...l, discount_type: "amount", discount: String(off) }
          : { ...l, discount_type: "percent", discount: String(gross > 0 ? clampNumber(round2((off / gross) * 100), 0, 100) : 0) };
      })
    );

  const addProduct = (p: ProductLite) => {
    const salePrice = kind === "sales" ? productPrice(p, doc.priceType ?? "retail") : null;
    if (kind === "sales" && salePrice === null) {
      setError(`"${p.name}" has no wholesale price yet. Add it under Products → Edit first.`);
      setSearch("");
      return;
    }
    setLines((ls) => [
      ...ls,
      {
        key: nextKey(),
        item_id: null,
        product_id: p.id,
        description: p.name,
        hsn_sac: p.hsn_sac ?? "",
        unit: p.unit_of_measure ?? "",
        quantity: "1",
        price: kind === "sales" ? String(Number(salePrice)) : p.cost_price ? String(Number(p.cost_price)) : "",
        discount_type: "percent",
        discount: "0",
        tax_rate: productGstRate(p),
        gstLocked: kind === "sales",
        savedQty: 0,
      },
    ]);
    setSearch("");
  };
  const closeQuickAdd = () => {
    setQuickOpen(false);
    setQuickSearch("");
    setQuickActive(0);
  };
  const quickAdd = (p: ProductLite) => {
    addProduct(p);
    closeQuickAdd();
  };
  const addCustom = () =>
    setLines((ls) => [
      ...ls,
      {
        key: nextKey(), item_id: null, product_id: null, description: "", hsn_sac: "", unit: "",
        quantity: "1", price: "", discount_type: "percent", discount: "0", tax_rate: 0, gstLocked: false, savedQty: 0,
      },
    ]);

  const switchOverallType = (type: DiscountType) => {
    if (type === overallType) return;
    const current = round2(priced.reduce((s, a) => s + a.overall_discount_share, 0));
    setOverallInput(
      type === "amount"
        ? String(current)
        : String(netBeforeOverall > 0 ? clampNumber(round2((current / netBeforeOverall) * 100), 0, 100) : 0)
    );
    setOverallType(type);
  };

  const problem = (() => {
    if (blocked) return blocked;
    if (lines.length === 0) return "An invoice needs at least one item.";
    for (const [i, l] of lines.entries()) {
      if (!l.description.trim()) return `Line ${i + 1}: enter a description.`;
      if (!(num(l.quantity) > 0)) return `Line ${i + 1}: quantity must be more than 0.`;
      if (l.price.trim() === "" || num(l.price) < 0) return `Line ${i + 1}: enter the ${kind === "sales" ? "price" : "cost"}.`;
      const d = num(l.discount);
      if (d < 0) return `Line ${i + 1}: discount cannot be negative.`;
      if (l.discount_type === "percent" && d > 100) return `Line ${i + 1}: discount must be 0–100%.`;
      if (l.discount_type === "amount" && toPaise(d) > toPaise(round2(num(l.quantity) * num(l.price))))
        return `Line ${i + 1}: the ₹ discount is more than the line amount.`;
    }
    if (overallValue < 0) return "Overall discount cannot be negative.";
    if (overallType === "percent" && overallValue > 100) return "Overall discount must be 0–100%.";
    if (overallType === "amount" && toPaise(overallValue) > toPaise(netBeforeOverall))
      return `Overall discount cannot be more than ${formatCurrency(netBeforeOverall)}.`;
    if (roundErr) return roundErr;
    // a sales bill may come to ₹0 (e.g. a free item), as a new bill can; purchases must be above ₹0
    if (kind === "sales" ? !(total >= 0) : !(total > 0)) return kind === "sales" ? "The total can't be below ₹0." : "The total must be more than ₹0.";
    if (kind === "sales" && !dueDate) return "Enter the due date.";
    if (kind === "purchase" && !billDate) return "Enter the invoice date.";
    if (kind === "purchase" && dueDate && dueDate < billDate) return "The due date cannot be before the invoice date.";
    if (excess > 0 && kind === "purchase") {
      const p = accountProblem(accounts, refundMode, refundAccount);
      if (p) return p;
    }
    return null;
  })();

  const save = async () => {
    if (problem) return setError(problem);
    const parts = [
      `${label}`,
      `Total: ${formatCurrency(doc.total)} → ${formatCurrency(total)}`,
      ...(stockChanges.length
        ? ["Stock: " + stockChanges.map((s) => `${s.name} ${s.stock > 0 ? "+" : ""}${s.stock}${s.unit ? " " + s.unit : ""}`).join(", ")]
        : []),
      ...(excess > 0
        ? [`${formatCurrency(excess)} already paid above the new total will be recorded as refunded ${kind === "sales" ? "to the customer" : "by the supplier"} (${modeLabel(refundMode)}).`]
        : []),
      "Payments already recorded are not changed.",
      "",
      "Save these changes?",
    ];
    if (!window.confirm(parts.join("\n"))) return;

    setSaving(true);
    setError(null);
    const items = lines.map((l) => ({
      ...(l.item_id ? { item_id: l.item_id } : { product_id: l.product_id }),
      description: l.description.trim(),
      quantity: num(l.quantity),
      ...(kind === "sales" ? { unit_price: round2(num(l.price)) } : { unit_cost: round2(num(l.price)), hsn_sac: l.hsn_sac.trim() || null }),
      tax_rate: l.tax_rate,
      discount_type: l.discount_type,
      discount_percentage: l.discount_type === "percent" ? num(l.discount) : 0,
      discount_amount: l.discount_type === "amount" ? round2(num(l.discount)) : 0,
    }));
    const { error: err } =
      kind === "sales"
        ? await db.rpc("edit_invoice", {
            p_invoice_id: id,
            p_due_date: dueDate,
            p_notes: notes.trim() || null,
            p_items: items,
            p_overall_discount_type: overallType,
            p_overall_discount_value: round2(overallValue),
            p_refund_method: excess > 0 ? (refundMode === "bank" ? "bank_transfer" : refundMode) : null,
            p_note: note.trim() || null,
          })
        : await db.rpc("edit_purchase_invoice", {
            p_bill_id: id,
            p_bill_number: billNumber.trim() || null,
            p_bill_date: billDate,
            p_due_date: dueDate || null,
            p_supply_type: supply,
            p_notes: notes.trim() || null,
            p_items: items,
            p_overall_discount_type: overallType,
            p_overall_discount_value: round2(overallValue),
            p_refund: excess > 0 ? { mode: refundMode, account_id: refundAccount } : null,
            p_note: note.trim() || null,
            p_round_off: round2(roundOff),
          });
    setSaving(false);
    if (err) {
      const e = err as { code?: string; message?: string };
      setError(
        e.code === "PGRST202"
          ? "The database is missing the invoice edit functions. Run supabase/migrations/20261217000000_invoice_editing.sql first."
          : e.message || "Could not save the changes."
      );
      return;
    }
    router.push(kind === "sales" ? "/dashboard/invoices?edited=1" : `/dashboard/suppliers/purchases/${id}?edited=1`);
  };

  return (
    <div className="space-y-6" data-invoice-editor>
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-gray-900 dark:text-white">
            Edit {label}
            {kind === "sales" && (
              <span
                data-bill-type
                className={cn(
                  "ml-3 align-middle px-2 py-0.5 rounded-full text-xs font-bold uppercase",
                  doc.priceType === "wholesale" ? "bg-amber-100 text-amber-800" : "bg-indigo-50 text-indigo-700"
                )}
              >
                {PRICE_TYPE_LABEL[doc.priceType ?? "retail"]}
              </span>
            )}
          </h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            {doc.party} · {formatDate(doc.date)} · saved total {formatCurrency(doc.total)}, paid {formatCurrency(doc.paid)}
          </p>
        </div>
        <Link href={backHref} className={secondaryButton}><ArrowLeft className="w-4 h-4" /> Back</Link>
      </div>

      <ErrorBanner message={error} />
      {blocked ? (
        <ErrorBanner message={blocked} />
      ) : (
        <>
          <div className={cn(cardClass, "p-5 grid grid-cols-1 md:grid-cols-4 gap-4")}>
            {kind === "purchase" && (
              <>
                <Field label="Supplier invoice number">
                  <input value={billNumber} onChange={(e) => setBillNumber(e.target.value)} className={inputClass} aria-label="Supplier invoice number" />
                </Field>
                <Field label="Invoice date">
                  <input type="date" value={billDate} onChange={(e) => setBillDate(e.target.value)} className={inputClass} aria-label="Invoice date" />
                </Field>
              </>
            )}
            <Field label="Due date">
              <input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className={inputClass} aria-label="Due date" />
            </Field>
            {kind === "purchase" && (
              <Field label="GST type">
                <select value={supply} onChange={(e) => setSupply(e.target.value as SupplyType)} className={inputClass} aria-label="GST type">
                  <option value="intra">Same state – CGST + SGST</option>
                  <option value="inter">Other state – IGST</option>
                </select>
              </Field>
            )}
            <div className={kind === "purchase" ? "md:col-span-4" : "md:col-span-3"}>
              <Field label="Notes">
                <input value={notes} onChange={(e) => setNotes(e.target.value)} className={inputClass} aria-label="Notes" />
              </Field>
            </div>
          </div>

          <div className={cn(cardClass, "p-5 space-y-4")}>
            <div className="flex flex-col sm:flex-row gap-3">
              <div className="relative flex-1">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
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
                  placeholder="Scan a barcode, or search products to add the missing item…"
                  className={cn(inputClass, "pl-9")}
                  aria-label="Scan a barcode or search products"
                />
                {matches.length > 0 && (
                  <div className="absolute z-10 mt-1 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-lg max-h-72 overflow-y-auto">
                    {matches.map((p) => (
                      <button key={p.id} type="button" onClick={() => addProduct(p)} className="w-full text-left px-3 py-2 text-sm hover:bg-gray-50 dark:hover:bg-gray-700 flex justify-between gap-3">
                        <span>{p.name} <span className="text-xs text-gray-500">{p.sku}</span></span>
                        <span className="text-xs text-gray-500">Stock {Number(p.stock_quantity)} {p.unit_of_measure}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <button type="button" onClick={addCustom} className={secondaryButton}><Plus className="w-4 h-4" /> {kind === "sales" ? "Custom item" : "Other charge / item"}</button>
            </div>

            <div className="overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead className="text-xs uppercase text-gray-500 dark:text-gray-400">
                  <tr>
                    <th className="px-2 py-2 text-left">Item</th>
                    {kind === "purchase" && <th className="px-2 py-2 text-left">HSN</th>}
                    <th className="px-2 py-2 text-right">Qty</th>
                    <th className="px-2 py-2 text-right">{kind === "sales" ? "Price" : "Cost / unit"}</th>
                    <th className="px-2 py-2 text-right">Disc (% / ₹)</th>
                    <th className="px-2 py-2 text-right">GST %</th>
                    <th className="px-2 py-2 text-right">Total</th>
                    <th className="px-2 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                  {lines.map((l, i) => {
                    const a = priced[i];
                    return (
                      <tr key={l.key} data-line={l.description} className={cn(!l.item_id && "bg-emerald-50/50 dark:bg-emerald-900/10")}>
                        <td className="px-2 py-2 min-w-[180px]">
                          {l.product_id ? (
                            <span className="font-medium text-gray-900 dark:text-white">{l.description}</span>
                          ) : (
                            <input value={l.description} onChange={(e) => setLine(l.key, { description: e.target.value })} className={inputClass} placeholder="Description" aria-label="Description" />
                          )}
                          <span className="block text-xs text-gray-500">
                            {l.item_id ? `saved qty ${l.savedQty}` : "new line"}
                            {!l.product_id && (kind === "purchase" ? " · not a stock item" : " · custom item")}
                          </span>
                        </td>
                        {kind === "purchase" && (
                          <td className="px-2 py-2 w-24"><input value={l.hsn_sac} onChange={(e) => setLine(l.key, { hsn_sac: e.target.value })} className={inputClass} aria-label="HSN" /></td>
                        )}
                        <td className="px-2 py-2 w-32">
                          <div className="relative">
                            <input type="number" min="0" step="0.01" value={l.quantity} onChange={(e) => setLine(l.key, { quantity: e.target.value })} className={cn(inputClass, "text-right", l.unit && "pr-10")} aria-label="Quantity" />
                            {l.unit && <span className="pointer-events-none absolute inset-y-0 right-2 flex items-center text-xs text-gray-500">{l.unit}</span>}
                          </div>
                        </td>
                        <td className="px-2 py-2 w-28"><input type="number" min="0" step="0.01" value={l.price} onChange={(e) => setLine(l.key, { price: e.target.value })} className={cn(inputClass, "text-right")} aria-label="Price" /></td>
                        <td className="px-2 py-2 w-32">
                          <DiscountInput
                            type={l.discount_type}
                            value={l.discount}
                            invalid={num(l.discount) < 0 || (l.discount_type === "percent" && num(l.discount) > 100) || (l.discount_type === "amount" && toPaise(num(l.discount)) > toPaise(a.gross_amount))}
                            onValueChange={(v) => setLine(l.key, { discount: v })}
                            onTypeChange={(t) => setLineDiscountType(l.key, t)}
                            ariaLabel="Discount"
                          />
                        </td>
                        <td className="px-2 py-2 w-24 text-right">
                          {l.gstLocked ? (
                            <span title={l.item_id ? "GST rate billed on this invoice" : "Product's GST rate"}>{l.tax_rate > 0 ? `${l.tax_rate}%` : "No GST"}</span>
                          ) : (
                            <GstRateInput value={l.tax_rate} onChange={(rate) => setLine(l.key, { tax_rate: rate })} className={inputClass} ariaLabel="GST percent" />
                          )}
                        </td>
                        <td className="px-2 py-2 text-right whitespace-nowrap font-semibold">{formatCurrency(a.total_amount)}</td>
                        <td className="px-2 py-2 text-right">
                          <button type="button" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))} className="text-red-600 hover:text-red-800" title="Remove line" aria-label={`Remove ${l.description || "line"}`}>
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex justify-end items-start gap-2" data-quick-add>
              {quickOpen && (
                <div className="relative w-full sm:w-96">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                  <input
                    autoFocus
                    value={quickSearch}
                    onChange={(e) => {
                      setQuickSearch(e.target.value);
                      setQuickActive(0);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        closeQuickAdd();
                      } else if (e.key === "ArrowDown" && quickMatches.length) {
                        e.preventDefault();
                        setQuickActive((i) => (i + 1) % quickMatches.length);
                      } else if (e.key === "ArrowUp" && quickMatches.length) {
                        e.preventDefault();
                        setQuickActive((i) => (i - 1 + quickMatches.length) % quickMatches.length);
                      } else if (e.key === "Enter") {
                        // Enter adds the highlighted product instead of submitting the form;
                        // a scanned code that is exactly a barcode or SKU wins over a partial match
                        e.preventDefault();
                        const exact = quickActive === 0 ? exactCodeMatch(products, quickSearch) : null;
                        const pick = exact ?? quickMatches[quickActive];
                        if (pick) quickAdd(pick);
                      }
                    }}
                    placeholder="Type a product name to add…"
                    className={cn(inputClass, "pl-9")}
                    aria-label="Type to search a product to add"
                  />
                  {quickSearch.trim() !== "" && (
                    <div role="listbox" className="absolute right-0 z-20 mt-1 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-lg max-h-72 overflow-y-auto">
                      {quickMatches.length === 0 ? (
                        <p className="px-3 py-2 text-sm text-gray-500">No product matches “{quickSearch.trim()}”.</p>
                      ) : (
                        quickMatches.map((p, i) => (
                          <button
                            key={p.id}
                            type="button"
                            role="option"
                            aria-selected={i === quickActive}
                            onMouseEnter={() => setQuickActive(i)}
                            onClick={() => quickAdd(p)}
                            className={cn("w-full text-left px-3 py-2 text-sm flex justify-between gap-3", i === quickActive ? "bg-indigo-50 dark:bg-gray-700" : "hover:bg-gray-50 dark:hover:bg-gray-700")}
                          >
                            <span>{p.name} <span className="text-xs text-gray-500">{p.sku}</span></span>
                            <span className="text-xs text-gray-500 whitespace-nowrap">Stock {Number(p.stock_quantity)} {p.unit_of_measure}</span>
                          </button>
                        ))
                      )}
                    </div>
                  )}
                </div>
              )}
              <button
                type="button"
                onClick={() => (quickOpen ? closeQuickAdd() : setQuickOpen(true))}
                className={cn(
                  "shrink-0 inline-flex items-center justify-center w-10 h-10 rounded-full border transition-colors",
                  quickOpen
                    ? "border-gray-300 text-gray-600 hover:bg-gray-100 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
                    : "border-indigo-600 bg-indigo-600 text-white hover:bg-indigo-700"
                )}
                title={quickOpen ? "Close product search" : "Add a product line"}
                aria-label={quickOpen ? "Close product search" : "Add a product line"}
                aria-expanded={quickOpen}
              >
                <Plus className={cn("w-5 h-5 transition-transform", quickOpen && "rotate-45")} />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className={cn(cardClass, "p-5 space-y-3 text-sm")}>
              <h3 className="font-semibold text-gray-900 dark:text-white">What will change</h3>
              {stockChanges.length > 0 ? (
                <div data-stock-changes>
                  <p className="text-gray-500 mb-1">Stock (only the difference is moved):</p>
                  <ul className="space-y-0.5">
                    {stockChanges.map((s) => (
                      <li key={s.name} className={s.stock > 0 ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400"}>
                        {s.name}: {s.stock > 0 ? "+" : ""}{s.stock} {s.unit}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="text-gray-500">{doc.stockUpdated ? "No stock change." : "This invoice did not add its items to stock, so stock is not changed."}</p>
              )}
              <p className="text-gray-500">Payments already recorded ({formatCurrency(doc.paid)}) stay as they are.</p>
              {excess > 0 && (
                <div className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-900/20 p-3 space-y-2" data-refund>
                  <p className="text-amber-900 dark:text-amber-200">
                    {formatCurrency(excess)} has been paid above the new total. It will be recorded as refunded{" "}
                    {kind === "sales" ? "to the customer from:" : "by the supplier into:"}
                  </p>
                  <ModeSelect value={refundMode} onChange={(m) => { setRefundMode(m); setRefundAccount(initialAccountId(accounts, m)); }} />
                  {kind === "purchase" && <AccountSelect accounts={accounts} mode={refundMode} value={refundAccount} onChange={setRefundAccount} />}
                </div>
              )}
              <Field label="Reason for the edit (kept in the history)">
                <input value={note} onChange={(e) => setNote(e.target.value)} className={inputClass} placeholder="e.g. forgot to add the oil" aria-label="Reason for the edit" />
              </Field>
            </div>

            <div className={cn(cardClass, "p-5 text-sm text-gray-700 dark:text-gray-300")} data-summary>
              <div className="flex items-center justify-between gap-3 py-1">
                <span>Overall discount</span>
                <DiscountInput
                  type={overallType}
                  value={overallInput}
                  invalid={overallValue < 0 || (overallType === "percent" && overallValue > 100) || (overallType === "amount" && toPaise(overallValue) > toPaise(netBeforeOverall))}
                  onValueChange={setOverallInput}
                  onTypeChange={switchOverallType}
                  ariaLabel="Overall discount"
                  className="w-32"
                />
              </div>
              <Row label={doc.inclusive ? "Taxable value (excl. GST)" : "Taxable value"} value={taxable} />
              {supply === "inter" ? <Row label="IGST" value={gst.igst} /> : (<><Row label="CGST" value={gst.cgst} /><Row label="SGST" value={gst.sgst} /></>)}
              {kind === "purchase" && (
                <>
                  <div className="flex items-center justify-between gap-3 py-1" data-round-off>
                    <span>Round off</span>
                    <span className="flex items-center gap-2">
                      <button type="button" onClick={() => setRoundInput(String(roundToRupee(linesTotal)))} className="text-xs text-indigo-600 hover:underline dark:text-indigo-400">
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
                </>
              )}
              <Row label="Saved total" value={doc.total} muted />
              <Row label="New total" value={total} strong />
              <Row label="Paid" value={newPaid} />
              <Row label={kind === "sales" ? "Customer still owes" : "Still owed to supplier"} value={round2(total - newPaid)} strong />
              {problem && <p className="mt-3 text-xs text-amber-700 dark:text-amber-300">{problem}</p>}
              <button type="button" onClick={save} disabled={saving || !!problem} className={cn(primaryButton, "w-full justify-center mt-4")}>
                {saving && <Loader2 className="w-4 h-4 animate-spin" />} Save changes
              </button>
            </div>
          </div>
        </>
      )}

      <div className={cn(cardClass, "p-5 text-sm")} data-edit-history>
        <h3 className="font-semibold text-gray-900 dark:text-white flex items-center gap-2"><History className="w-4 h-4" /> Edit history</h3>
        {history.length === 0 ? (
          <p className="text-gray-500 mt-2">This invoice has not been edited.</p>
        ) : (
          <ul className="mt-2 divide-y divide-gray-100 dark:divide-gray-700">
            {history.map((h) => (
              <li key={h.id} className="py-2">
                <div className="flex justify-between gap-3">
                  <span className="font-medium text-gray-900 dark:text-white">{reportDateTime(new Date(h.edited_at))}</span>
                  <span>{formatCurrency(Number(h.summary.total_before))} → {formatCurrency(Number(h.summary.total_after))}</span>
                </div>
                <p className="text-gray-600 dark:text-gray-300">
                  {[
                    ...h.summary.added.map((x) => `Added ${x.description} × ${Number(x.quantity)}`),
                    ...h.summary.removed.map((x) => `Removed ${x.description} × ${Number(x.quantity)}`),
                    ...h.summary.changed.map((x) =>
                      `${x.description}: ` +
                      [
                        Number(x.quantity_before) !== Number(x.quantity_after) ? `qty ${Number(x.quantity_before)} → ${Number(x.quantity_after)}` : "",
                        Number(x.price_before) !== Number(x.price_after) ? `price ${formatCurrency(Number(x.price_before))} → ${formatCurrency(Number(x.price_after))}` : "",
                      ].filter(Boolean).join(", ") || "discount / GST changed"
                    ),
                  ].join(" · ") || "Details changed (dates, notes or discount)"}
                  {Number(h.summary.refund || 0) > 0 && ` · refund ${formatCurrency(Number(h.summary.refund))}`}
                </p>
                {h.note && <p className="text-xs text-gray-500">Reason: {h.note}</p>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function Row({ label, value, strong = false, muted = false }: { label: string; value: number; strong?: boolean; muted?: boolean }) {
  return (
    <div className={cn("flex justify-between py-1", strong && "font-semibold text-gray-900 dark:text-white", muted && "text-gray-500")}>
      <span>{label}</span>
      <span className="tabular-nums">{formatCurrency(value)}</span>
    </div>
  );
}
