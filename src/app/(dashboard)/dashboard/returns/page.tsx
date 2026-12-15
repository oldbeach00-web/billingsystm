"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Eye } from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { round2 } from "@/lib/billing";
import { inRange, loadAll, modeLabel } from "@/lib/finance";
import { DateRange, ErrorBanner, Loading, PageHeader, StatCard, cardClass } from "@/components/finance/ui";
import { useLoad } from "@/components/finance/useLoad";

interface SalesReturnRow {
  id: string; return_number: string; return_date: string; reason: string | null;
  total_amount: number; tax_amount: number; applied_to_due: number; refund_amount: number; refund_method: string | null;
  invoice: { invoice_number: string } | null; customer: { name: string } | null;
}
interface PurchaseReturnRow {
  id: string; return_number: string; return_date: string; reason: string | null;
  total_amount: number; tax_amount: number; applied_to_due: number; refund_amount: number; refund_mode: string | null;
  bill: { bill_number: string | null } | null; supplier: { name: string } | null;
}

const num = (v: unknown) => Number(v ?? 0);

const loadPage = async () => {
  const [sales, purchases] = await Promise.all([
    loadAll<SalesReturnRow>("sales_returns", "return_date", false, (q) =>
      q.select("id, return_number, return_date, reason, total_amount, tax_amount, applied_to_due, refund_amount, refund_method, invoice:invoices(invoice_number), customer:customers(name)")
    ),
    loadAll<PurchaseReturnRow>("purchase_returns", "return_date", false, (q) =>
      q.select("id, return_number, return_date, reason, total_amount, tax_amount, applied_to_due, refund_amount, refund_mode, bill:supplier_bills(bill_number), supplier:suppliers(name)")
    ),
  ]);
  return { sales, purchases };
};

export default function ReturnsPage() {
  const { data, error, isLoading } = useLoad(loadPage, { sales: [] as SalesReturnRow[], purchases: [] as PurchaseReturnRow[] });
  const [tab, setTab] = useState<"sales" | "purchase">("sales");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const sales = useMemo(() => data.sales.filter((r) => inRange(r.return_date, from, to)), [data.sales, from, to]);
  const purchases = useMemo(() => data.purchases.filter((r) => inRange(r.return_date, from, to)), [data.purchases, from, to]);
  const sum = (rows: { total_amount: number }[]) => round2(rows.reduce((s, r) => s + num(r.total_amount), 0));
  const sumTax = (rows: { tax_amount: number }[]) => round2(rows.reduce((s, r) => s + num(r.tax_amount), 0));

  return (
    <div className="space-y-6">
      <PageHeader title="Returns" subtitle="Sales returns (credit notes) and purchase returns (debit notes). To record one, open the invoice and choose Return." />
      <ErrorBanner
        message={error && /returns/.test(error) && /exist|schema cache|not find/i.test(error)
          ? "The returns tables are missing. Run supabase/migrations/20261218000000_returns.sql first." : error}
      />
      <div className={cn(cardClass, "p-4")}>
        <DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard label="Sales returns" value={sum(sales)} hint={`${sales.length} credit note${sales.length === 1 ? "" : "s"} · GST ${formatCurrency(sumTax(sales))}`} />
        <StatCard label="Refunded to customers" value={round2(sales.reduce((s, r) => s + num(r.refund_amount), 0))} />
        <StatCard label="Purchase returns" value={sum(purchases)} hint={`${purchases.length} debit note${purchases.length === 1 ? "" : "s"} · GST ${formatCurrency(sumTax(purchases))}`} />
        <StatCard label="Refunded by suppliers" value={round2(purchases.reduce((s, r) => s + num(r.refund_amount), 0))} />
      </div>

      <div className="flex border-b border-gray-200 dark:border-gray-700">
        {(["sales", "purchase"] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)}
            className={cn("px-4 py-2 text-sm font-medium border-b-2", tab === t ? "border-indigo-600 text-indigo-600 dark:text-indigo-400" : "border-transparent text-gray-500 hover:text-gray-700")}>
            {t === "sales" ? `Sales returns (${sales.length})` : `Purchase returns (${purchases.length})`}
          </button>
        ))}
      </div>

      {isLoading ? <Loading /> : (
        <div className={cn(cardClass, "overflow-x-auto")} data-returns={tab}>
          <table className="min-w-full text-sm divide-y divide-gray-200 dark:divide-gray-700">
            <thead className="bg-gray-50 dark:bg-gray-900/50 text-xs uppercase text-gray-500 dark:text-gray-400">
              <tr>
                <th className="px-4 py-3 text-left">Note</th>
                <th className="px-4 py-3 text-left">Date</th>
                <th className="px-4 py-3 text-left">{tab === "sales" ? "Customer" : "Supplier"}</th>
                <th className="px-4 py-3 text-left">Against invoice</th>
                <th className="px-4 py-3 text-right">Total (GST)</th>
                <th className="px-4 py-3 text-right">Settled</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-700 text-gray-700 dark:text-gray-300">
              {(tab === "sales" ? sales : purchases).length === 0 && (
                <tr><td colSpan={7} className="px-4 py-8 text-center text-gray-500">No {tab === "sales" ? "sales" : "purchase"} returns{from || to ? " in this period" : " yet"}.</td></tr>
              )}
              {tab === "sales" && sales.map((r) => (
                <tr key={r.id} data-note={r.return_number}>
                  <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">{r.return_number}</td>
                  <td className="px-4 py-3 whitespace-nowrap">{formatDate(r.return_date)}</td>
                  <td className="px-4 py-3">{r.customer?.name}</td>
                  <td className="px-4 py-3">{r.invoice?.invoice_number}</td>
                  <td className="px-4 py-3 text-right whitespace-nowrap font-semibold">{formatCurrency(num(r.total_amount))} <span className="text-xs font-normal text-gray-500">({formatCurrency(num(r.tax_amount))})</span></td>
                  <td className="px-4 py-3 text-right text-xs whitespace-nowrap">
                    {num(r.applied_to_due) > 0 && <span className="block">Due −{formatCurrency(num(r.applied_to_due))}</span>}
                    {num(r.refund_amount) > 0 && <span className="block">Refund {formatCurrency(num(r.refund_amount))} ({modeLabel(r.refund_method === "bank_transfer" ? "bank" : r.refund_method ?? "")})</span>}
                  </td>
                  <td className="px-4 py-3 text-right"><Link href={`/dashboard/returns/sales/${r.id}`} className="inline-flex items-center gap-1 text-indigo-600 hover:underline"><Eye className="w-4 h-4" /> View</Link></td>
                </tr>
              ))}
              {tab === "purchase" && purchases.map((r) => (
                <tr key={r.id} data-note={r.return_number}>
                  <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">{r.return_number}</td>
                  <td className="px-4 py-3 whitespace-nowrap">{formatDate(r.return_date)}</td>
                  <td className="px-4 py-3">{r.supplier?.name}</td>
                  <td className="px-4 py-3">{r.bill?.bill_number || "(no number)"}</td>
                  <td className="px-4 py-3 text-right whitespace-nowrap font-semibold">{formatCurrency(num(r.total_amount))} <span className="text-xs font-normal text-gray-500">({formatCurrency(num(r.tax_amount))})</span></td>
                  <td className="px-4 py-3 text-right text-xs whitespace-nowrap">
                    {num(r.applied_to_due) > 0 && <span className="block">Owed −{formatCurrency(num(r.applied_to_due))}</span>}
                    {num(r.refund_amount) > 0 && <span className="block">Refund {formatCurrency(num(r.refund_amount))} ({modeLabel(r.refund_mode ?? "")})</span>}
                  </td>
                  <td className="px-4 py-3 text-right"><Link href={`/dashboard/returns/purchase/${r.id}`} className="inline-flex items-center gap-1 text-indigo-600 hover:underline"><Eye className="w-4 h-4" /> View</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
