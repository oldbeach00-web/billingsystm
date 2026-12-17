"use client";

import { useCallback, useRef } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft, Printer } from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { splitGst, round2 } from "@/lib/billing";
import { fdb, loadAll, modeLabel } from "@/lib/finance";
import { ErrorBanner, Loading, cardClass, secondaryButton } from "@/components/finance/ui";
import { useLoad } from "@/components/finance/useLoad";
import { PaperChoiceToggle, usePaperChoice } from "@/components/invoices/PaperChoice";
import { printThermalReceipt } from "@/components/invoices/ThermalReceipt";
import { ReturnThermalReceipt } from "@/components/returns/ReturnThermalReceipt";

interface NoteItem { id: string; description: string; quantity: number; unit_value: number; taxable_amount: number; tax_rate: number; tax_amount: number; total_amount: number }

export default function ReturnNotePage() {
  const { kind, id } = useParams<{ kind: string; id: string }>();
  const isSales = kind === "sales";
  const loader = useCallback(async () => {
    const [{ data: note, error: e1 }, items, settings] = await Promise.all([
      isSales
        ? fdb("sales_returns").select("*, invoice:invoices(invoice_number, issue_date, supply_type), customer:customers(name, phone, billing_address, gstin)").eq("id", id).single()
        : fdb("purchase_returns").select("*, bill:supplier_bills(bill_number, bill_date, supply_type), supplier:suppliers(name, phone, address, gstin), account:finance_accounts!refund_account_id(name)").eq("id", id).single(),
      loadAll<NoteItem>(isSales ? "sales_return_items" : "purchase_return_items", "id", true, (q) => q.eq("return_id", id)),
      loadAll<{ id: string; key: string; value: unknown }>("settings", "key", true, (q) => q.in("key", ["shop_name", "shop_address", "shop_phone", "shop_gstin"])),
    ]);
    if (e1 || !note) throw new Error(e1?.message || "Return not found.");
    const shop = (k: string) => {
      const v = settings.find((s) => s.key === k)?.value;
      return typeof v === "string" ? v : "";
    };
    return { note, items, shop: { name: shop("shop_name"), address: shop("shop_address"), phone: shop("shop_phone"), gstin: shop("shop_gstin") } };
  }, [id, isSales]);
  const { data, error, isLoading } = useLoad(loader, null as Awaited<ReturnType<typeof loader>> | null);
  // Sales returns can also print as a 3-inch (80mm) receipt
  const [paper, setPaper] = usePaperChoice("return_print_paper_size");
  const receiptRef = useRef<HTMLDivElement>(null);
  const thermal = isSales && paper === "80mm";

  if (isLoading) return <Loading />;
  if (!data) return <ErrorBanner message={error || "Return not found."} />;
  const { note, items, shop } = data;
  const doc = isSales ? note.invoice : note.bill;
  const party = isSales ? note.customer : note.supplier;
  const supply = doc?.supply_type === "inter" ? "inter" : "intra";
  const gst = splitGst(Number(note.tax_amount), supply);
  const refundHow = isSales
    ? modeLabel(note.refund_method === "bank_transfer" ? "bank" : note.refund_method ?? "")
    : `${modeLabel(note.refund_mode ?? "")}${note.account?.name ? ` · ${note.account.name}` : ""}`;
  const print = () => {
    if (thermal && receiptRef.current) {
      printThermalReceipt(receiptRef.current.innerHTML, `Return_${note.return_number}`);
    } else {
      window.print();
    }
  };

  return (
    <div className="space-y-6">
      <style>{`@media print {
        aside, header { display: none !important; }
        .h-screen { height: auto !important; }
        .overflow-hidden, .overflow-y-auto { overflow: visible !important; }
      }`}</style>
      <div className="print:hidden flex flex-wrap gap-2 justify-between">
        <Link href="/dashboard/returns" className={secondaryButton}><ArrowLeft className="w-4 h-4" /> All returns</Link>
        <div className="flex flex-wrap gap-2">
          {isSales && <PaperChoiceToggle value={paper} onChange={setPaper} />}
          <button onClick={print} className={secondaryButton}><Printer className="w-4 h-4" /> Print</button>
        </div>
      </div>

      <div className={cn(cardClass, "p-6 space-y-5 print:border-0 print:shadow-none")} data-note-view>
        <div className="flex flex-col sm:flex-row justify-between gap-4 border-b-2 border-indigo-600 pb-4">
          <div>
            {shop.name && <p className="text-xl font-bold text-gray-900 dark:text-white">{shop.name}</p>}
            {shop.address && <p className="text-sm text-gray-600 dark:text-gray-300">{shop.address}</p>}
            {shop.phone && <p className="text-sm text-gray-600 dark:text-gray-300">Phone: {shop.phone}</p>}
            {shop.gstin && <p className="text-sm text-gray-600 dark:text-gray-300">GSTIN: {shop.gstin}</p>}
          </div>
          <div className="sm:text-right">
            <p className="text-2xl font-bold text-indigo-700 dark:text-indigo-300 uppercase tracking-wide">{isSales ? "Credit Note" : "Debit Note"}</p>
            <p className="text-sm text-gray-600 dark:text-gray-300">{isSales ? "Sales return" : "Purchase return"} <span className="font-semibold">{note.return_number}</span></p>
            <p className="text-sm text-gray-600 dark:text-gray-300">Date: {formatDate(note.return_date)}</p>
            <p className="text-sm text-gray-600 dark:text-gray-300">Against {isSales ? "invoice" : "supplier invoice"} {isSales ? doc?.invoice_number : doc?.bill_number || "(no number)"} of {doc ? formatDate(isSales ? doc.issue_date : doc.bill_date) : ""}</p>
          </div>
        </div>

        <div className="text-sm">
          <p className="text-xs uppercase text-gray-500">{isSales ? "Customer" : "Supplier"}</p>
          <p className="font-semibold text-gray-900 dark:text-white">{party?.name}</p>
          {(party?.billing_address || party?.address) && <p className="text-gray-600 dark:text-gray-300">{party?.billing_address || party?.address}</p>}
          {party?.phone && <p className="text-gray-600 dark:text-gray-300">Phone: {party.phone}</p>}
          {party?.gstin && <p className="text-gray-600 dark:text-gray-300">GSTIN: {party.gstin}</p>}
        </div>

        <table className="min-w-full text-sm">
          <thead className="bg-gray-50 dark:bg-gray-900/50 text-xs uppercase text-gray-500">
            <tr>
              <th className="px-3 py-2 text-left">#</th>
              <th className="px-3 py-2 text-left">Item returned</th>
              <th className="px-3 py-2 text-right">Qty</th>
              <th className="px-3 py-2 text-right">Value / unit</th>
              <th className="px-3 py-2 text-right">Taxable</th>
              <th className="px-3 py-2 text-right">GST</th>
              <th className="px-3 py-2 text-right">Total</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-gray-700 text-gray-700 dark:text-gray-300">
            {items.map((it, i) => (
              <tr key={it.id}>
                <td className="px-3 py-2">{i + 1}</td>
                <td className="px-3 py-2">{it.description}</td>
                <td className="px-3 py-2 text-right">{Number(it.quantity)}</td>
                <td className="px-3 py-2 text-right">{formatCurrency(round2(Number(it.unit_value)))}</td>
                <td className="px-3 py-2 text-right">{formatCurrency(Number(it.taxable_amount))}</td>
                <td className="px-3 py-2 text-right whitespace-nowrap">{Number(it.tax_rate) > 0 ? `${formatCurrency(Number(it.tax_amount))} (${Number(it.tax_rate)}%)` : "—"}</td>
                <td className="px-3 py-2 text-right font-semibold">{formatCurrency(Number(it.total_amount))}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 text-sm">
          <div className="text-gray-600 dark:text-gray-300 space-y-1">
            {note.reason && <p>Reason: {note.reason}</p>}
            <p className="text-xs text-gray-500">
              {isSales ? "Values are what the customer was charged for these items after discounts; GST is reversed at the invoiced rate." : "Values are what was paid for these items after discounts; input GST is reversed at the invoiced rate."}
            </p>
          </div>
          <div className="space-y-1 text-gray-700 dark:text-gray-300" data-note-totals>
            <Line label="Taxable value" value={Number(note.taxable_amount)} />
            {supply === "inter" ? <Line label="IGST" value={gst.igst} /> : (<><Line label="CGST" value={gst.cgst} /><Line label="SGST" value={gst.sgst} /></>)}
            <Line label={`${isSales ? "Credit" : "Debit"} note total`} value={Number(note.total_amount)} strong />
            {Number(note.applied_to_due) > 0 && <Line label={isSales ? "Adjusted against the customer's balance" : "Adjusted against the amount owed"} value={Number(note.applied_to_due)} />}
            {Number(note.refund_amount) > 0 && <Line label={`${isSales ? "Refunded to customer" : "Refunded by supplier"} (${refundHow})`} value={Number(note.refund_amount)} />}
          </div>
        </div>
      </div>

      {/* The 80mm receipt, kept off screen; Print sends it to the thermal printer */}
      {thermal && (
        <div ref={receiptRef} className="hidden" aria-hidden="true" data-thermal-source>
          <ReturnThermalReceipt
            note={note}
            invoice={doc}
            customer={party}
            items={items}
            shop={shop}
            refundMethod={refundHow}
          />
        </div>
      )}
    </div>
  );
}

function Line({ label, value, strong = false }: { label: string; value: number; strong?: boolean }) {
  return (
    <div className={cn("flex justify-between", strong && "font-semibold text-gray-900 dark:text-white border-t border-gray-200 dark:border-gray-700 pt-1")}>
      <span>{label}</span>
      <span className="tabular-nums">{formatCurrency(value)}</span>
    </div>
  );
}
