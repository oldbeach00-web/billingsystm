"use client";

import { useCallback, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { ArrowLeft, Ban, CheckCircle2, Loader2, Pencil, Printer, Undo2, Wallet } from "lucide-react";
import { CorrectPricesModal } from "@/components/finance/CorrectPricesModal";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { gstByRate, localDateString, round2, splitGst, toPaise } from "@/lib/billing";
import { db } from "@/lib/db";
import {
  fdb,
  initialAccountId,
  loadAll,
  modeLabel,
  type FinanceAccount,
  type PaymentMode,
  type PurchaseInvoiceItem,
  type Supplier,
  type SupplierBill,
  type SupplierPayment,
} from "@/lib/finance";
import {
  AccountSelect,
  BillStatusBadge,
  ErrorBanner,
  Field,
  Loading,
  Modal,
  ModeBadge,
  ModeSelect,
  PageHeader,
  accountProblem,
  cardClass,
  inputClass,
  primaryButton,
  secondaryButton,
} from "@/components/finance/ui";
import { useLoad } from "@/components/finance/useLoad";
import { PaperChoiceToggle, usePaperChoice } from "@/components/invoices/PaperChoice";
import { PurchaseThermalReceipt } from "@/components/invoices/PurchaseThermalReceipt";
import { printThermalReceipt } from "@/components/invoices/ThermalReceipt";

export default function PurchaseInvoicePage() {
  const { id } = useParams<{ id: string }>();
  const justSaved = useSearchParams().get("saved") === "1";

  const loader = useCallback(async () => {
    const { data: bill, error: billErr } = await fdb("supplier_bills").select("*").eq("id", id).maybeSingle();
    if (billErr) throw new Error(billErr.message);
    if (!bill) throw new Error("Purchase invoice not found.");
    const b = bill as SupplierBill;
    const [items, payments, accounts, supplier, shop, returns] = await Promise.all([
      loadAll<PurchaseInvoiceItem>("purchase_invoice_items", "line_no", true, (q) => q.eq("bill_id", id)),
      loadAll<SupplierPayment>("supplier_payments", "payment_date", true, (q) => q.eq("supplier_bill_id", id)),
      loadAll<FinanceAccount>("finance_accounts", "name"),
      fdb("suppliers").select("*").eq("id", b.supplier_id).maybeSingle(),
      loadAll<{ id: string; key: string; value: unknown }>("settings", "key", true, (q) => q.in("key", ["shop_name", "shop_gstin", "shop_address", "shop_phone"])),
      // Purchase returns (debit notes) against this invoice; none if the table is not there yet
      loadAll<{ id: string; return_number: string; return_date: string; total_amount: number; applied_to_due: number; refund_amount: number }>(
        "purchase_returns", "return_date", true, (q) => q.select("id, return_number, return_date, total_amount, applied_to_due, refund_amount").eq("bill_id", id)
      ).catch(() => []),
    ]);
    const setting = (k: string) => {
      const v = shop.find((s) => s.key === k)?.value;
      return typeof v === "string" ? v : "";
    };
    return {
      bill: b,
      items,
      payments,
      accounts,
      supplier: (supplier.data ?? null) as Supplier | null,
      shop: { name: setting("shop_name"), gstin: setting("shop_gstin"), address: setting("shop_address"), phone: setting("shop_phone") },
      returns,
    };
  }, [id]);

  const { data, error, setError, isLoading, reload } = useLoad(loader, {
    bill: null as SupplierBill | null,
    items: [] as PurchaseInvoiceItem[],
    payments: [] as SupplierPayment[],
    accounts: [] as FinanceAccount[],
    supplier: null as Supplier | null,
    shop: { name: "", gstin: "", address: "", phone: "" },
    returns: [] as { id: string; return_number: string; return_date: string; total_amount: number; applied_to_due: number; refund_amount: number }[],
  });
  const { bill, items, payments, accounts, supplier, shop, returns } = data;
  const hasReturns = returns.length > 0;
  const returnedApplied = Math.round(returns.reduce((s, r) => s + Number(r.applied_to_due), 0) * 100) / 100;

  const [pay, setPay] = useState<{ mode: PaymentMode; account_id: string; amount: string; date: string; reference: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [correcting, setCorrecting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // Print paper: the full page (as before) or a 3-inch (80mm) receipt
  const [paper, setPaper] = usePaperChoice("purchase_print_paper_size");
  const receiptRef = useRef<HTMLDivElement>(null);

  if (isLoading) return <Loading />;
  if (!bill) return <ErrorBanner message={error || "Purchase invoice not found."} />;

  const gst = splitGst(Number(bill.tax_amount || 0), bill.supply_type ?? "intra");
  const rates = gstByRate(items);
  const accountName = (accId: string | null) => accounts.find((a) => a.id === accId)?.name ?? "—";
  const open = bill.status === "unpaid" || bill.status === "partially_paid";

  const openPay = () => {
    setFormError(null);
    setPay({ mode: "cash", account_id: initialAccountId(accounts, "cash"), amount: String(bill.amount_due), date: localDateString(), reference: "" });
  };
  const submitPay = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pay) return;
    const amount = round2(parseFloat(pay.amount));
    if (!(amount > 0)) return setFormError("Enter an amount greater than 0.");
    if (toPaise(amount) > toPaise(bill.amount_due)) return setFormError(`The balance is only ${formatCurrency(bill.amount_due)}.`);
    const accErr = accountProblem(accounts, pay.mode, pay.account_id);
    if (accErr) return setFormError(accErr);
    setBusy(true);
    const { error: err } = await db.rpc("pay_supplier", {
      p_supplier_id: bill.supplier_id,
      p_bill_id: bill.id,
      p_amount: amount,
      p_payment_mode: pay.mode,
      p_account_id: pay.account_id,
      p_payment_date: pay.date,
      p_reference: pay.reference,
      p_notes: `Payment for purchase invoice ${bill.bill_number || ""}`.trim(),
    });
    setBusy(false);
    if (err) return setFormError((err as { message?: string }).message || "Could not record the payment.");
    setPay(null);
    await reload();
  };
  const print = () => {
    if (paper === "80mm" && receiptRef.current) {
      printThermalReceipt(receiptRef.current.innerHTML, `Purchase_${bill.bill_number || ""}`);
    } else {
      window.print();
    }
  };
  const cancel = async () => {
    const stockNote = bill.stock_updated ? "\n\nThe items it added to stock will be taken back out." : "";
    if (!window.confirm(`Cancel purchase invoice ${bill.bill_number || ""} of ${formatCurrency(bill.amount)}?${stockNote}`)) return;
    setBusy(true);
    const { error: err } = await db.rpc("cancel_supplier_bill", { p_bill_id: bill.id });
    setBusy(false);
    if (err) setError((err as { message?: string }).message || "Could not cancel the invoice.");
    else await reload();
  };

  return (
    <div className="space-y-6">
      {/* Print only the invoice: hide the app sidebar/header and let the page grow */}
      <style>{`@media print {
        aside, header { display: none !important; }
        .h-screen { height: auto !important; }
        .overflow-hidden, .overflow-y-auto { overflow: visible !important; }
      }`}</style>
      <div className="print:hidden">
        <PageHeader title={`Purchase Invoice ${bill.bill_number || ""}`.trim()} subtitle={`${supplier?.name ?? "Supplier"} · ${formatDate(bill.bill_date)}`}>
          <Link href="/dashboard/suppliers/purchases" className={secondaryButton}><ArrowLeft className="w-4 h-4" /> All purchases</Link>
          <PaperChoiceToggle value={paper} onChange={setPaper} />
          <button onClick={print} className={secondaryButton}><Printer className="w-4 h-4" /> Print</button>
          {bill.status !== "cancelled" && !hasReturns && (
            <>
              <Link href={`/dashboard/suppliers/purchases/${id}/edit`} className={primaryButton}><Pencil className="w-4 h-4" /> Edit invoice</Link>
              <button onClick={() => setCorrecting(true)} className={secondaryButton}><Pencil className="w-4 h-4" /> Correct prices</button>
            </>
          )}
          {bill.status !== "cancelled" && bill.is_purchase_invoice && (
            <Link href={`/dashboard/suppliers/purchases/${id}/return`} className={cn(secondaryButton, "text-rose-700")}><Undo2 className="w-4 h-4" /> Purchase return</Link>
          )}
          {open && <button onClick={openPay} className={primaryButton}><Wallet className="w-4 h-4" /> Pay balance</button>}
          {bill.status === "unpaid" && !hasReturns && (
            <button onClick={cancel} disabled={busy} className={cn(secondaryButton, "text-red-600")}><Ban className="w-4 h-4" /> Cancel invoice</button>
          )}
        </PageHeader>
      </div>

      {justSaved && (
        <div className="print:hidden p-3 rounded-lg border border-emerald-300 bg-emerald-50 text-emerald-800 text-sm flex items-center gap-2 dark:bg-emerald-900/20 dark:text-emerald-300">
          <CheckCircle2 className="w-4 h-4" /> Purchase invoice saved{bill.stock_updated ? " and stock updated" : ""}.
        </div>
      )}
      <ErrorBanner message={error} />

      <div className={cn(cardClass, "p-6 space-y-6 print:border-0 print:shadow-none")} id="purchase-invoice">
        <div className="flex flex-col sm:flex-row justify-between gap-4">
          <div>
            <p className="text-xs uppercase text-gray-500">Supplier</p>
            <p className="text-lg font-semibold text-gray-900 dark:text-white">{supplier?.name}</p>
            {supplier?.address && <p className="text-sm text-gray-600 dark:text-gray-300 whitespace-pre-line">{supplier.address}</p>}
            {supplier?.gstin && <p className="text-sm text-gray-600 dark:text-gray-300">GSTIN: {supplier.gstin}</p>}
            {supplier?.phone && <p className="text-sm text-gray-600 dark:text-gray-300">Phone: {supplier.phone}</p>}
          </div>
          <div className="sm:text-right text-sm text-gray-700 dark:text-gray-300 space-y-0.5">
            <p className="text-xs uppercase text-gray-500">Bought by</p>
            <p className="font-semibold text-gray-900 dark:text-white">{shop.name || "—"}</p>
            {shop.gstin && <p>GSTIN: {shop.gstin}</p>}
            <p className="pt-2">Invoice no.: <b>{bill.bill_number || "—"}</b></p>
            <p>Invoice date: {formatDate(bill.bill_date)}</p>
            {bill.due_date && <p>Due: {formatDate(bill.due_date)}</p>}
            <p>GST: {bill.supply_type === "inter" ? "Inter-state (IGST)" : "Intra-state (CGST + SGST)"}</p>
            <p className="pt-1"><BillStatusBadge status={bill.status} /></p>
            {(bill as { price_corrected_at?: string | null }).price_corrected_at && (
              <p className="text-xs text-amber-700 dark:text-amber-400">Prices corrected on {formatDate((bill as { price_corrected_at?: string }).price_corrected_at as string)}</p>
            )}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead className="bg-gray-50 dark:bg-gray-900/50 text-xs uppercase text-gray-500 dark:text-gray-400">
              <tr>
                <th className="px-3 py-2 text-left">#</th>
                <th className="px-3 py-2 text-left">Item</th>
                <th className="px-3 py-2 text-left">HSN</th>
                <th className="px-3 py-2 text-right">Qty</th>
                <th className="px-3 py-2 text-right">Cost</th>
                <th className="px-3 py-2 text-right">Disc</th>
                <th className="px-3 py-2 text-right">Taxable</th>
                <th className="px-3 py-2 text-right">GST</th>
                <th className="px-3 py-2 text-right">Total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-700 text-gray-700 dark:text-gray-300">
              {items.map((it) => (
                <tr key={it.id}>
                  <td className="px-3 py-2">{it.line_no}</td>
                  <td className="px-3 py-2">{it.description}{!it.product_id && <span className="block text-xs text-gray-500">not a stock item</span>}</td>
                  <td className="px-3 py-2">{it.hsn_sac || "—"}</td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">{Number(it.quantity)} {it.unit || ""}</td>
                  <td className="px-3 py-2 text-right">{formatCurrency(it.unit_cost)}</td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    {it.discount_amount > 0 ? formatCurrency(it.discount_amount) : "—"}
                    {it.discount_amount > 0 && it.discount_type !== "amount" && (
                      <span className="block text-xs text-gray-500">{Number(it.discount_percentage)}%</span>
                    )}
                    {Number(it.overall_discount_share || 0) > 0 && (
                      <span className="block text-xs text-gray-500">+ {formatCurrency(Number(it.overall_discount_share))} overall</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right">{formatCurrency(it.taxable_amount)}</td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">{it.tax_rate > 0 ? `${formatCurrency(it.tax_amount)} (${Number(it.tax_rate)}%)` : "—"}</td>
                  <td className="px-3 py-2 text-right font-semibold">{formatCurrency(it.total_amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="text-sm">
            {rates.length > 0 && (
              <>
                <p className="text-xs uppercase text-gray-500 mb-1">GST by rate</p>
                <table className="w-full text-sm">
                  <tbody>
                    {rates.map((r) => (
                      <tr key={r.rate}>
                        <td className="py-1">{r.rate}% on {formatCurrency(r.taxable_amount)}</td>
                        <td className="py-1 text-right">{formatCurrency(r.tax_amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
            {bill.notes && <p className="mt-3 text-gray-600 dark:text-gray-300">Notes: {bill.notes}</p>}
            <p className="mt-3 text-xs text-gray-500">
              {bill.stock_updated ? "Items were added to stock when this invoice was saved." : "Stock was not changed by this invoice."}
            </p>
          </div>
          <div className="text-sm text-gray-700 dark:text-gray-300" data-totals>
            <Line label="Items value" value={Number(bill.subtotal ?? bill.amount)} />
            {round2(Number(bill.discount_amount) - Number(bill.overall_discount_amount || 0)) > 0 && (
              <Line label="Less: item discounts" value={-round2(Number(bill.discount_amount) - Number(bill.overall_discount_amount || 0))} />
            )}
            {Number(bill.overall_discount_amount || 0) > 0 && (
              <Line
                label={`Less: overall discount${bill.overall_discount_type === "percent" && bill.overall_discount_value ? ` (${Number(bill.overall_discount_value)}%)` : ""}`}
                value={-Number(bill.overall_discount_amount)}
              />
            )}
            <Line label="Taxable value" value={round2(bill.amount - Number(bill.tax_amount || 0) - Number(bill.round_off || 0))} />
            {bill.supply_type === "inter" ? <Line label="IGST" value={gst.igst} /> : (<><Line label="CGST" value={gst.cgst} /><Line label="SGST" value={gst.sgst} /></>)}
            {Number(bill.round_off || 0) !== 0 && <Line label="Round off" value={Number(bill.round_off)} />}
            <Line label="Invoice total" value={bill.amount} strong />
            <Line label="Paid" value={Math.round((bill.amount_paid - returnedApplied) * 100) / 100} />
            {returnedApplied > 0 && <Line label="Settled by purchase returns" value={returnedApplied} />}
            <Line label="Balance owed" value={bill.status === "cancelled" ? 0 : bill.amount_due} strong />
          </div>
        </div>

        {hasReturns && (
          <div data-purchase-returns>
            <p className="text-xs uppercase text-gray-500 mb-1">Purchase returns (debit notes)</p>
            <table className="w-full text-sm">
              <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                {returns.map((r) => (
                  <tr key={r.id}>
                    <td className="py-2"><Link href={`/dashboard/returns/purchase/${r.id}`} className="text-indigo-600 hover:underline">{r.return_number}</Link></td>
                    <td className="py-2 whitespace-nowrap">{formatDate(r.return_date)}</td>
                    <td className="py-2 text-xs text-gray-500">
                      {Number(r.applied_to_due) > 0 ? `owed −${formatCurrency(Number(r.applied_to_due))}` : ""}
                      {Number(r.refund_amount) > 0 ? ` refund ${formatCurrency(Number(r.refund_amount))}` : ""}
                    </td>
                    <td className="py-2 text-right font-semibold">{formatCurrency(Number(r.total_amount))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="text-xs text-gray-500 mt-1">This invoice has returns, so it can no longer be edited, price-corrected or cancelled.</p>
          </div>
        )}

        <div>
          <p className="text-xs uppercase text-gray-500 mb-1">Payments</p>
          {payments.length === 0 ? (
            <p className="text-sm text-gray-500">No payments yet.</p>
          ) : (
            <table className="w-full text-sm">
              <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                {payments.map((p) => (
                  <tr key={p.id}>
                    <td className="py-2 whitespace-nowrap">{formatDate(p.payment_date)}</td>
                    <td className="py-2"><ModeBadge mode={p.payment_mode} /> {accountName(p.account_id)}{p.reference ? ` · ${p.reference}` : ""}</td>
                    <td className="py-2 text-right font-semibold">{formatCurrency(p.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* The 80mm receipt, kept off screen; Print sends it to the thermal printer */}
      {paper === "80mm" && (
        <div ref={receiptRef} className="hidden" aria-hidden="true" data-thermal-source>
          <PurchaseThermalReceipt
            bill={bill}
            items={items}
            payments={payments}
            supplier={supplier}
            shop={shop}
            returnInfo={{
              settled: returnedApplied,
              numbers: returns.filter((r) => Number(r.applied_to_due) > 0).map((r) => r.return_number),
            }}
          />
        </div>
      )}

      {correcting && (
        <CorrectPricesModal
          kind="purchase"
          docId={bill.id}
          docLabel={`Purchase invoice ${bill.bill_number || ""} · ${supplier?.name ?? ""} · ${formatDate(bill.bill_date)}`}
          accounts={accounts}
          onClose={() => setCorrecting(false)}
          onSaved={reload}
        />
      )}

      {pay && (
        <Modal title="Pay supplier" onClose={() => setPay(null)}>
          <form onSubmit={submitPay} className="space-y-4">
            <ErrorBanner message={formError} />
            <Field label="Payment mode">
              <ModeSelect value={pay.mode} onChange={(mode) => setPay({ ...pay, mode, account_id: initialAccountId(accounts, mode) })} />
            </Field>
            <Field label={`${modeLabel(pay.mode)} account`}>
              <AccountSelect accounts={accounts} mode={pay.mode} value={pay.account_id} onChange={(accId) => setPay({ ...pay, account_id: accId })} outgoing={parseFloat(pay.amount) || 0} />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Amount (₹)"><input type="number" min="0.01" step="0.01" value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} className={inputClass} /></Field>
              <Field label="Paid on"><input type="date" value={pay.date} onChange={(e) => setPay({ ...pay, date: e.target.value })} className={inputClass} /></Field>
            </div>
            <Field label="Reference (UPI ref / cheque no.)"><input value={pay.reference} onChange={(e) => setPay({ ...pay, reference: e.target.value })} className={inputClass} /></Field>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setPay(null)} className={secondaryButton}>Cancel</button>
              <button type="submit" disabled={busy} className={primaryButton}>{busy && <Loader2 className="w-4 h-4 animate-spin" />} Record payment</button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}

function Line({ label, value, strong }: { label: string; value: number; strong?: boolean }) {
  return (
    <div className={cn("flex justify-between py-1", strong && "font-semibold border-t border-gray-200 dark:border-gray-700 mt-1 pt-2")}>
      <span>{label}</span>
      <span>{formatCurrency(value)}</span>
    </div>
  );
}
