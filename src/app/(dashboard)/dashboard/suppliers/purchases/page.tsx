"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Eye, Plus } from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { returnSettlements } from "@/lib/returns";
import { localDateString, round2 } from "@/lib/billing";
import { inRange, loadAll, type Supplier, type SupplierBill } from "@/lib/finance";
import {
  BillStatusBadge,
  DateRange,
  ErrorBanner,
  Field,
  Loading,
  PageHeader,
  StatCard,
  cardClass,
  inputClass,
  primaryButton,
} from "@/components/finance/ui";
import { useLoad } from "@/components/finance/useLoad";

const loadPage = async () => {
  const [bills, suppliers, items] = await Promise.all([
    loadAll<SupplierBill>("supplier_bills", "bill_date", false, (q) => q.eq("is_purchase_invoice", true)),
    loadAll<Supplier>("suppliers", "name"),
    loadAll<{ id: string; bill_id: string }>("purchase_invoice_items", "bill_id", true, (q) => q.select("id, bill_id")),
  ]);
  const itemCount = new Map<string, number>();
  for (const i of items) itemCount.set(i.bill_id, (itemCount.get(i.bill_id) ?? 0) + 1);
  // Purchase returns: the part that settled a bill is not a payment
  const returned = await returnSettlements("purchase", bills.map((b) => b.id));
  return { bills, suppliers, itemCount, returned };
};

export default function PurchaseInvoicesPage() {
  const { data, error, isLoading } = useLoad(loadPage, {
    bills: [] as SupplierBill[],
    suppliers: [] as Supplier[],
    itemCount: new Map<string, number>(),
    returned: {} as Awaited<ReturnType<typeof returnSettlements>>,
  });
  const [from, setFrom] = useState(() => {
    const d = new Date();
    return localDateString(new Date(d.getFullYear(), d.getMonth(), 1));
  });
  const [to, setTo] = useState(() => localDateString());
  const [supplierId, setSupplierId] = useState("");
  const [status, setStatus] = useState("");

  const supplierName = (id: string) => data.suppliers.find((s) => s.id === id)?.name ?? "—";
  const rows = useMemo(
    () =>
      data.bills.filter(
        (b) =>
          inRange(b.bill_date, from, to) &&
          (!supplierId || b.supplier_id === supplierId) &&
          (!status || b.status === status)
      ),
    [data.bills, from, to, supplierId, status]
  );
  const live = rows.filter((b) => b.status !== "cancelled");
  const sum = (f: (b: SupplierBill) => number) => round2(live.reduce((s, b) => s + f(b), 0));
  const totals = {
    total: sum((b) => b.amount),
    gst: sum((b) => Number(b.tax_amount || 0)),
    paid: sum((b) => b.amount_paid - (data.returned[b.id]?.settled ?? 0)),
    returned: sum((b) => data.returned[b.id]?.total ?? 0),
    due: sum((b) => b.amount_due),
  };

  return (
    <div className="space-y-6">
      <PageHeader title="Purchase Invoices" subtitle="Goods bought from suppliers, with GST, stock received and payments">
        <Link href="/dashboard/suppliers/purchases/new" className={primaryButton}>
          <Plus className="w-4 h-4" /> New Purchase Invoice
        </Link>
      </PageHeader>

      <ErrorBanner message={error} />

      <div className={cn(cardClass, "p-4 flex flex-wrap items-end gap-3")}>
        <DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />
        <Field label="Supplier">
          <select value={supplierId} onChange={(e) => setSupplierId(e.target.value)} className={inputClass} aria-label="Filter supplier">
            <option value="">All suppliers</option>
            {data.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </Field>
        <Field label="Status">
          <select value={status} onChange={(e) => setStatus(e.target.value)} className={inputClass} aria-label="Filter status">
            <option value="">All</option>
            <option value="unpaid">Unpaid</option>
            <option value="partially_paid">Partly paid</option>
            <option value="paid">Paid</option>
            <option value="cancelled">Cancelled</option>
          </select>
        </Field>
      </div>

      {isLoading ? (
        <Loading />
      ) : (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <StatCard label="Purchases (incl. GST)" value={totals.total} />
            <StatCard label="Input GST" value={totals.gst} hint="Claimable as input tax credit" />
            <StatCard label="Paid" value={totals.paid} tone="good" hint={totals.returned > 0 ? `Purchase returns ${formatCurrency(totals.returned)}` : undefined} />
            <StatCard label="Still owed" value={totals.due} tone={totals.due > 0 ? "bad" : "good"} />
          </div>

          <div className={cn(cardClass, "overflow-x-auto")}>
            <table className="min-w-full text-sm divide-y divide-gray-200 dark:divide-gray-700">
              <thead className="bg-gray-50 dark:bg-gray-900/50 text-xs uppercase text-gray-500 dark:text-gray-400">
                <tr>
                  <th className="px-4 py-3 text-right w-px whitespace-nowrap">No.</th>
                  <th className="px-4 py-3 text-left">Date</th>
                  <th className="px-4 py-3 text-left">Supplier</th>
                  <th className="px-4 py-3 text-left">Invoice no.</th>
                  <th className="px-4 py-3 text-right">Items</th>
                  <th className="px-4 py-3 text-right">Taxable</th>
                  <th className="px-4 py-3 text-right">GST</th>
                  <th className="px-4 py-3 text-right">Total</th>
                  <th className="px-4 py-3 text-right">Owed</th>
                  <th className="px-4 py-3 text-center">Status</th>
                  <th className="px-4 py-3" />
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-700 text-gray-700 dark:text-gray-300">
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={11} className="px-4 py-8 text-center text-gray-500">
                      No purchase invoices in this period.{" "}
                      <Link href="/dashboard/suppliers/purchases/new" className="text-indigo-600 underline">Record one</Link>
                    </td>
                  </tr>
                )}
                {rows.map((b, i) => (
                  <tr key={b.id} className={cn(b.status === "cancelled" && "opacity-60")}>
                    <td className="px-4 py-3 text-right tabular-nums text-gray-500 dark:text-gray-400 whitespace-nowrap">{i + 1}</td>
                    <td className="px-4 py-3 whitespace-nowrap">{formatDate(b.bill_date)}</td>
                    <td className="px-4 py-3">{supplierName(b.supplier_id)}</td>
                    <td className="px-4 py-3 font-medium">{b.bill_number || "—"}</td>
                    <td className="px-4 py-3 text-right">{data.itemCount.get(b.id) ?? 0}</td>
                    <td className="px-4 py-3 text-right">{formatCurrency(round2(b.amount - Number(b.tax_amount || 0) - Number(b.round_off || 0)))}</td>
                    <td className="px-4 py-3 text-right">{formatCurrency(Number(b.tax_amount || 0))}</td>
                    <td className="px-4 py-3 text-right font-semibold">{formatCurrency(b.amount)}</td>
                    <td className="px-4 py-3 text-right">{b.status === "cancelled" ? "—" : formatCurrency(b.amount_due)}</td>
                    <td className="px-4 py-3 text-center"><BillStatusBadge status={b.status} /></td>
                    <td className="px-4 py-3 text-right">
                      <Link href={`/dashboard/suppliers/purchases/${b.id}`} className="text-indigo-600 hover:text-indigo-800 inline-flex items-center gap-1" title="View">
                        <Eye className="w-4 h-4" /> View
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
