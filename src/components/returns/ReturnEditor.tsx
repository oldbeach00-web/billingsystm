"use client";

/**
 * Record a Sales Return (credit note) against a customer bill or a Purchase
 * Return (debit note) against a purchase invoice. The original invoice is
 * not changed. The preview uses the same maths as the database, which does
 * the actual work in create_sales_return() / create_purchase_return().
 */
import { useCallback, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Loader2, Undo2 } from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { localDateString, round2, toPaise, APP_TIME_ZONE, type SupplyType } from "@/lib/billing";
import { db } from "@/lib/db";
import { fdb, initialAccountId, loadAll, modeLabel, type FinanceAccount, type PaymentMode } from "@/lib/finance";
import { remainingQty, returnLineValue, settleReturn, type ReturnableLine, type ReturnKind } from "@/lib/returns";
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

interface Doc {
  number: string;
  party: string;
  date: string;
  status: string;
  supply: SupplyType;
  /** sales bill whose price includes GST */
  inclusive?: boolean;
  total: number;
  owed: number;
  stockUpdated: boolean;
}

const sumBy = <T,>(rows: T[], key: (r: T) => string, val: (r: T) => number) => {
  const m = new Map<string, number>();
  for (const r of rows) m.set(key(r), round2((m.get(key(r)) ?? 0) + val(r)));
  return m;
};

/** Lines already returned on earlier notes against this invoice. */
async function returnedLines(kind: ReturnKind, id: string) {
  const notes = await loadAll<{ id: string }>(kind === "sales" ? "sales_returns" : "purchase_returns", "id", true, (q) =>
    q.select("id").eq(kind === "sales" ? "invoice_id" : "bill_id", id)
  );
  if (notes.length === 0) return [];
  const rows = await loadAll<{ id: string; invoice_item_id?: string; purchase_item_id?: string; quantity: number; taxable_amount: number; tax_amount: number }>(
    kind === "sales" ? "sales_return_items" : "purchase_return_items", "id", true, (q) =>
      q.select(`id, ${kind === "sales" ? "invoice_item_id" : "purchase_item_id"}, quantity, taxable_amount, tax_amount`).in("return_id", notes.map((n) => n.id))
  );
  return rows.map((r) => ({ ...r, line_id: (kind === "sales" ? r.invoice_item_id : r.purchase_item_id) as string }));
}

async function load(kind: ReturnKind, id: string): Promise<{ doc: Doc; lines: ReturnableLine[]; accounts: FinanceAccount[] }> {
  const accounts = await loadAll<FinanceAccount>("finance_accounts", "name");
  if (kind === "sales") {
    const [{ data: inv, error: e1 }, { data: items, error: e2 }, returned] = await Promise.all([
      db.from("invoices").select("invoice_number, status, issue_date, supply_type, total_amount, amount_paid, prices_include_gst, customer:customers(name)").eq("id", id).single(),
      db.from("invoice_items").select("id, product_id, description, quantity, unit_price, tax_rate, tax_amount, total_amount, product:products(unit_of_measure)").eq("invoice_id", id).order("line_no", { ascending: true, nullsFirst: true }).order("created_at").order("id"),
      returnedLines("sales", id),
    ]);
    if (e1 || e2 || !inv) throw new Error((e1 || e2)?.message || "Could not load the invoice.");
    const i = inv as unknown as { invoice_number: string; status: string; issue_date: string; supply_type: string | null; total_amount: number; amount_paid: number; prices_include_gst: boolean | null; customer: { name: string } | null };
    const rows = items as unknown as { id: string; product_id: string | null; description: string; quantity: number; unit_price: number; tax_rate: number; tax_amount: number; total_amount: number; product: { unit_of_measure: string } | null }[];
    const lineIds = new Set(rows.map((r) => r.id));
    const ret = returned.filter((r) => lineIds.has(r.line_id));
    const rq = sumBy(ret, (r) => r.line_id, (r) => Number(r.quantity));
    const rt = sumBy(ret, (r) => r.line_id, (r) => Number(r.taxable_amount));
    const rx = sumBy(ret, (r) => r.line_id, (r) => Number(r.tax_amount));
    return {
      accounts,
      doc: {
        number: i.invoice_number, party: i.customer?.name ?? "", date: i.issue_date, status: i.status,
        supply: i.supply_type === "inter" ? "inter" : "intra",
        // bills from 2026-12-19 on: the price includes GST
        inclusive: Boolean(i.prices_include_gst),
        total: Number(i.total_amount), owed: round2(Number(i.total_amount) - Number(i.amount_paid)), stockUpdated: true,
      },
      lines: rows.map((r) => ({
        id: r.id, product_id: r.product_id, description: r.description, unit: r.product?.unit_of_measure ?? "",
        quantity: Number(r.quantity), unit_price: Number(r.unit_price),
        taxable: round2(Number(r.total_amount) - Number(r.tax_amount || 0)), tax: Number(r.tax_amount || 0), tax_rate: Number(r.tax_rate || 0),
        returned_qty: rq.get(r.id) ?? 0, returned_taxable: rt.get(r.id) ?? 0, returned_tax: rx.get(r.id) ?? 0,
      })),
    };
  }
  const [{ data: bill, error: e1 }, { data: items, error: e2 }, returned] = await Promise.all([
    fdb("supplier_bills").select("bill_number, status, bill_date, supply_type, amount, amount_paid, stock_updated, is_purchase_invoice, supplier:suppliers(name)").eq("id", id).single(),
    fdb("purchase_invoice_items").select("id, product_id, description, unit, quantity, unit_cost, taxable_amount, tax_rate, tax_amount").eq("bill_id", id).order("line_no"),
    returnedLines("purchase", id),
  ]);
  if (e1 || e2 || !bill) throw new Error((e1 || e2)?.message || "Could not load the purchase invoice.");
  const rows = items as { id: string; product_id: string | null; description: string; unit: string | null; quantity: number; unit_cost: number; taxable_amount: number; tax_rate: number; tax_amount: number }[];
  const lineIds = new Set(rows.map((r) => r.id));
  const ret = returned.filter((r) => lineIds.has(r.line_id));
  const rq = sumBy(ret, (r) => r.line_id, (r) => Number(r.quantity));
  const rt = sumBy(ret, (r) => r.line_id, (r) => Number(r.taxable_amount));
  const rx = sumBy(ret, (r) => r.line_id, (r) => Number(r.tax_amount));
  return {
    accounts,
    doc: {
      number: bill.bill_number ?? "(no number)", party: bill.supplier?.name ?? "", date: bill.bill_date,
      status: bill.is_purchase_invoice ? bill.status : "not-purchase-invoice",
      supply: bill.supply_type === "inter" ? "inter" : "intra",
      total: Number(bill.amount), owed: round2(Number(bill.amount) - Number(bill.amount_paid)), stockUpdated: Boolean(bill.stock_updated),
    },
    lines: rows.map((r) => ({
      id: r.id, product_id: r.product_id, description: r.description, unit: r.unit ?? "",
      quantity: Number(r.quantity), unit_price: Number(r.unit_cost),
      taxable: Number(r.taxable_amount), tax: Number(r.tax_amount), tax_rate: Number(r.tax_rate),
      returned_qty: rq.get(r.id) ?? 0, returned_taxable: rt.get(r.id) ?? 0, returned_tax: rx.get(r.id) ?? 0,
    })),
  };
}

export function ReturnEditor({ kind, id }: { kind: ReturnKind; id: string }) {
  const loader = useCallback(() => load(kind, id), [kind, id]);
  const { data, error, setError, isLoading } = useLoad(loader, null as Awaited<ReturnType<typeof load>> | null);
  if (isLoading) return <Loading />;
  if (!data) return <ErrorBanner message={error || "Could not load the invoice."} />;
  return <ReturnForm kind={kind} id={id} loaded={data} error={error} setError={setError} />;
}

function ReturnForm({
  kind, id, loaded, error, setError,
}: {
  kind: ReturnKind;
  id: string;
  loaded: Awaited<ReturnType<typeof load>>;
  error: string | null;
  setError: (e: string | null) => void;
}) {
  const router = useRouter();
  const { doc, lines, accounts } = loaded;
  const [qty, setQty] = useState<Record<string, string>>({});
  const [date, setDate] = useState(() => localDateString(new Date(), APP_TIME_ZONE));
  const [reason, setReason] = useState("");
  const [mode, setMode] = useState<PaymentMode>("cash");
  const [account, setAccount] = useState(() => initialAccountId(accounts, "cash"));
  const [saving, setSaving] = useState(false);

  const title = kind === "sales" ? "Sales Return" : "Purchase Return";
  const backHref = kind === "sales" ? "/dashboard/invoices" : `/dashboard/suppliers/purchases/${id}`;
  const blocked =
    doc.status === "draft" ? "A draft cannot have a return." :
    doc.status === "cancelled" ? "A cancelled invoice cannot have a return." :
    doc.status === "not-purchase-invoice" ? "Only purchase invoices with items can have a purchase return." :
    lines.every((l) => remainingQty(l) <= 0) ? "Everything on this invoice has already been returned." : null;

  const num = (k: string) => {
    const v = parseFloat(qty[k] ?? "");
    return Number.isFinite(v) ? v : 0;
  };
  const rows = lines.map((l) => ({ line: l, q: num(l.id), value: returnLineValue(l, num(l.id), doc.supply, Boolean(doc.inclusive)) }));
  const chosen = rows.filter((r) => r.q > 0);
  const taxable = round2(chosen.reduce((s, r) => s + r.value.taxable, 0));
  const tax = round2(chosen.reduce((s, r) => s + r.value.tax, 0));
  const total = round2(taxable + tax);
  const { applied, refund } = settleReturn(total, doc.owed);

  const problem = (() => {
    if (blocked) return blocked;
    if (chosen.length === 0) return "Enter the quantity returned for at least one item.";
    for (const r of rows) {
      if (r.q < 0) return `"${r.line.description}": quantity cannot be negative.`;
      if (toPaise(r.q) > toPaise(remainingQty(r.line))) return `"${r.line.description}": only ${remainingQty(r.line)} can still be returned.`;
      if (r.q > 0 && Math.abs(r.q * 100 - Math.round(r.q * 100)) > 1e-9) return `"${r.line.description}": at most 2 decimals.`;
    }
    if (!date || date < doc.date) return "The return date cannot be before the invoice date.";
    if (refund > 0 && kind === "purchase") {
      const p = accountProblem(accounts, mode, account);
      if (p) return p;
    }
    return null;
  })();

  const save = async () => {
    if (problem) return setError(problem);
    const msg = [
      `${title} against ${kind === "sales" ? "invoice" : "purchase invoice"} ${doc.number}`,
      ...chosen.map((r) => `• ${r.line.description} × ${r.q} = ${formatCurrency(r.value.total)}`),
      `Total ${formatCurrency(total)} (GST ${formatCurrency(tax)})`,
      applied > 0 ? `${formatCurrency(applied)} reduces what ${kind === "sales" ? "the customer owes" : "you owe the supplier"}.` : "",
      refund > 0 ? `${formatCurrency(refund)} ${kind === "sales" ? "refunded to the customer" : "refunded by the supplier"} by ${modeLabel(mode)}.` : "",
      kind === "sales" || doc.stockUpdated ? `Stock ${kind === "sales" ? "goes up" : "goes down"} by the returned quantities.` : "",
      "",
      "Record this return?",
    ].filter((x) => x !== "").join("\n");
    if (!window.confirm(msg)) return;
    setSaving(true);
    setError(null);
    const { data: res, error: err } =
      kind === "sales"
        ? await db.rpc("create_sales_return", {
            p_invoice_id: id,
            p_return_date: date,
            p_items: chosen.map((r) => ({ invoice_item_id: r.line.id, quantity: r.q })),
            p_refund_method: refund > 0 ? (mode === "bank" ? "bank_transfer" : mode) : null,
            p_reason: reason.trim() || null,
          })
        : await db.rpc("create_purchase_return", {
            p_bill_id: id,
            p_return_date: date,
            p_items: chosen.map((r) => ({ item_id: r.line.id, quantity: r.q })),
            p_refund: refund > 0 ? { mode, account_id: account } : null,
            p_reason: reason.trim() || null,
          });
    setSaving(false);
    if (err) {
      const e = err as { code?: string; message?: string };
      setError(e.code === "PGRST202" ? "The database is missing the returns functions. Run supabase/migrations/20261218000000_returns.sql first." : e.message || "Could not record the return.");
      return;
    }
    const created = res as { id?: string } | null;
    router.push(created?.id ? `/dashboard/returns/${kind}/${created.id}` : "/dashboard/returns");
  };

  return (
    <div className="space-y-6" data-return-editor>
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2"><Undo2 className="w-6 h-6" /> {title}</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            Against {kind === "sales" ? "invoice" : "purchase invoice"} {doc.number} · {doc.party} · {formatDate(doc.date)} · total {formatCurrency(doc.total)}, {kind === "sales" ? "customer owes" : "you owe"} {formatCurrency(doc.owed)}
          </p>
        </div>
        <Link href={backHref} className={secondaryButton}><ArrowLeft className="w-4 h-4" /> Back</Link>
      </div>

      <ErrorBanner message={error} />
      {blocked ? <ErrorBanner message={blocked} /> : (
        <>
          <div className={cn(cardClass, "overflow-x-auto")}>
            <table className="min-w-full text-sm">
              <thead className="bg-gray-50 dark:bg-gray-900/50 text-xs uppercase text-gray-500 dark:text-gray-400">
                <tr>
                  <th className="px-3 py-2 text-left">Item</th>
                  <th className="px-3 py-2 text-right">{kind === "sales" ? "Sold" : "Bought"}</th>
                  <th className="px-3 py-2 text-right">Already returned</th>
                  <th className="px-3 py-2 text-right">Can return</th>
                  <th className="px-3 py-2 text-right">Return qty</th>
                  <th className="px-3 py-2 text-right">Value (after discount)</th>
                  <th className="px-3 py-2 text-right">GST</th>
                  <th className="px-3 py-2 text-right">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-700 text-gray-700 dark:text-gray-300">
                {rows.map(({ line: l, q, value }) => {
                  const left = remainingQty(l);
                  return (
                    <tr key={l.id} data-line={l.description} className={cn(left <= 0 && "opacity-50")}>
                      <td className="px-3 py-2">
                        <span className="font-medium text-gray-900 dark:text-white">{l.description}</span>
                        <span className="block text-xs text-gray-500">{formatCurrency(l.unit_price)} each{l.tax_rate ? ` · GST ${l.tax_rate}%` : ""}{!l.product_id ? " · not a stock item" : ""}</span>
                      </td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">{l.quantity} {l.unit}</td>
                      <td className="px-3 py-2 text-right">{l.returned_qty || "—"}</td>
                      <td className="px-3 py-2 text-right">{left}</td>
                      <td className="px-3 py-2 w-40">
                        <div className="flex gap-1">
                          <input type="number" min="0" max={left} step="0.01" disabled={left <= 0} value={qty[l.id] ?? ""} onChange={(e) => setQty({ ...qty, [l.id]: e.target.value })}
                            className={cn(inputClass, "text-right", toPaise(q) > toPaise(left) && "border-red-500")} aria-label={`Return quantity for ${l.description}`} placeholder="0" />
                          <button type="button" disabled={left <= 0} onClick={() => setQty({ ...qty, [l.id]: String(left) })} className="px-2 text-xs font-semibold text-indigo-600 hover:underline disabled:opacity-40">All</button>
                        </div>
                      </td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">{q > 0 ? formatCurrency(value.taxable) : "—"}</td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">{q > 0 ? formatCurrency(value.tax) : "—"}</td>
                      <td className="px-3 py-2 text-right whitespace-nowrap font-semibold">{q > 0 ? formatCurrency(value.total) : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className={cn(cardClass, "p-5 space-y-3")}>
              <Field label="Return date">
                <input type="date" value={date} min={doc.date} onChange={(e) => setDate(e.target.value)} className={inputClass} aria-label="Return date" />
              </Field>
              <Field label="Reason (printed on the note)">
                <input value={reason} onChange={(e) => setReason(e.target.value)} className={inputClass} placeholder={kind === "sales" ? "e.g. damaged pack returned by customer" : "e.g. expired stock sent back"} aria-label="Reason" />
              </Field>
              {refund > 0 && (
                <div className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-900/20 p-3 space-y-2 text-sm" data-refund>
                  <p className="text-amber-900 dark:text-amber-200">
                    {formatCurrency(refund)} is more than {kind === "sales" ? "the customer still owes" : "you still owe"} on this invoice. It will be recorded as {kind === "sales" ? "refunded to the customer from:" : "refunded by the supplier into:"}
                  </p>
                  <ModeSelect value={mode} onChange={(m) => { setMode(m); setAccount(initialAccountId(accounts, m)); }} />
                  {kind === "purchase" && <AccountSelect accounts={accounts} mode={mode} value={account} onChange={setAccount} />}
                </div>
              )}
            </div>
            <div className={cn(cardClass, "p-5 text-sm text-gray-700 dark:text-gray-300")} data-summary>
              <Row label="Value of returned items" value={taxable} />
              <Row label="GST reversed" value={tax} />
              <Row label={`${title} total`} value={total} strong />
              <Row label={kind === "sales" ? "Reduces what the customer owes" : "Reduces what you owe the supplier"} value={applied} />
              <Row label={kind === "sales" ? "Refund to customer" : "Refund from supplier"} value={refund} />
              <p className="text-xs text-gray-500 mt-2">
                The original invoice is not changed. {kind === "sales" ? "Returned products go back into stock." : doc.stockUpdated ? "Returned products leave stock." : "This invoice did not add stock, so stock is not changed."}
              </p>
              {problem && chosen.length > 0 && <p className="mt-3 text-xs text-amber-700 dark:text-amber-300">{problem}</p>}
              <button type="button" onClick={save} disabled={saving || !!problem} className={cn(primaryButton, "w-full justify-center mt-4")}>
                {saving && <Loader2 className="w-4 h-4 animate-spin" />} Record {title}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function Row({ label, value, strong = false }: { label: string; value: number; strong?: boolean }) {
  return (
    <div className={cn("flex justify-between py-1", strong && "font-semibold text-gray-900 dark:text-white border-t border-gray-200 dark:border-gray-700 mt-1 pt-2")}>
      <span>{label}</span>
      <span className="tabular-nums">{formatCurrency(value)}</span>
    </div>
  );
}
