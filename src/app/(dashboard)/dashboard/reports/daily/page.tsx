"use client";

import { useState } from "react";
import { Download, FileText, Loader2, RefreshCw } from "lucide-react";
import { cn, formatCurrency } from "@/lib/utils";
import { modeLabel, type PaymentMode } from "@/lib/finance";
import { generateDailyReport, reportDateTime, shopToday, type DailyReport } from "@/lib/dailyReport";
import {
  cardClass,
  ErrorBanner,
  inputClass,
  PageHeader,
  primaryButton,
  secondaryButton,
  StatCard,
} from "@/components/finance/ui";

function Line({
  label,
  value,
  strong = false,
  muted = false,
}: {
  label: string;
  value: string;
  strong?: boolean;
  muted?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex justify-between gap-4 py-1.5 text-sm",
        strong && "font-semibold border-t border-gray-200 dark:border-gray-700",
        muted && "pl-4 text-gray-500 dark:text-gray-400"
      )}
    >
      <span>{label}</span>
      <span className="tabular-nums whitespace-nowrap">{value}</span>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className={cn(cardClass, "p-5")}>
      <h3 className="text-base font-semibold text-gray-900 dark:text-white mb-3">{title}</h3>
      {children}
    </section>
  );
}

const money = (v: number) => formatCurrency(Math.abs(v) < 0.005 ? 0 : v);

const RECON_LINES: { key: keyof DailyReport["accounts"][number]; label: string }[] = [
  { key: "opening", label: "Opening balance" },
  { key: "customerReceipts", label: "+ Customer payments" },
  { key: "otherIncome", label: "+ Other income" },
  { key: "supplierRefunds", label: "+ Refunds from suppliers" },
  { key: "transfersIn", label: "+ Transfers in" },
  { key: "investments", label: "+ Investments received" },
  { key: "supplierPayments", label: "− Paid to suppliers" },
  { key: "expenses", label: "− Expenses" },
  { key: "salaries", label: "− Salaries" },
  { key: "customerRefunds", label: "− Refunds to customers" },
  { key: "transfersOut", label: "− Transfers out" },
  { key: "closing", label: "= Expected closing" },
];

export default function DailyClosingReportPage() {
  const [date, setDate] = useState(() => shopToday());
  const [report, setReport] = useState<DailyReport | null>(null);
  const [busy, setBusy] = useState<"generate" | "pdf" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const today = shopToday();

  // Always read the latest records, so a report generated again after more
  // entries shows them. Nothing is saved or locked by generating.
  const run = async (kind: "generate" | "pdf") => {
    if (!date || date > today) {
      setError("Choose today or an earlier date.");
      return;
    }
    setBusy(kind);
    setError(null);
    try {
      const fresh = await generateDailyReport(date);
      setReport(fresh);
      if (kind === "pdf") {
        const { createDailyReportPdf, dailyReportFileName } = await import("@/lib/dailyReportPdf");
        const doc = await createDailyReportPdf(fresh);
        doc.save(dailyReportFileName(fresh));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the report.");
    } finally {
      setBusy(null);
    }
  };

  const shown = report && report.date === date ? report : null;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Daily Closing Report"
        subtitle="Sales, payments, purchases, expenses and closing balances for one day. Download it as a PDF for your records."
      />

      <div className={cn(cardClass, "p-5 flex flex-col sm:flex-row sm:items-end gap-4")}>
        <label className="block">
          <span className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Report date</span>
          <input
            type="date"
            className={cn(inputClass, "sm:w-48")}
            value={date}
            max={today}
            onChange={(e) => setDate(e.target.value)}
            aria-label="Report date"
          />
        </label>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={primaryButton} onClick={() => run("generate")} disabled={busy !== null}>
            {busy === "generate" ? <Loader2 className="w-4 h-4 animate-spin" /> : shown ? <RefreshCw className="w-4 h-4" /> : <FileText className="w-4 h-4" />}
            {shown ? "Generate Again" : "Generate Report"}
          </button>
          <button type="button" className={secondaryButton} onClick={() => run("pdf")} disabled={busy !== null}>
            {busy === "pdf" ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
            Download PDF
          </button>
        </div>
        <p className="text-xs text-gray-500 dark:text-gray-400 sm:ml-auto sm:max-w-xs">
          Generating or downloading does not close the day. You can keep billing and download the report again at any
          time; it always uses the latest entries.
        </p>
      </div>

      <ErrorBanner message={error} />

      {!shown && !busy && (
        <div className={cn(cardClass, "p-10 text-center text-sm text-gray-500 dark:text-gray-400")}>
          Choose a date and press <strong>Generate Report</strong> to see the day&apos;s summary.
        </div>
      )}

      {shown && <ReportView report={shown} />}
    </div>
  );
}

function ReportView({ report }: { report: DailyReport }) {
  const { sales, collections, purchases, expenses, profit, stock } = report;
  const closing = (kind: PaymentMode) => report.modeTotals.find((m) => m.kind === kind)?.closing ?? 0;

  return (
    <div className="space-y-6">
      <p className="text-sm text-gray-500 dark:text-gray-400">
        Generated{" "}
        {reportDateTime(report.generatedAt)}
      </p>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard label="Total sales" value={sales.totalSales} hint={`${sales.invoiceCount} invoice${sales.invoiceCount === 1 ? "" : "s"}`} />
        <StatCard label="Money received" value={collections.total} tone="good" />
        <StatCard label="Expected cash in hand" value={closing("cash")} />
        <StatCard label="Net profit (cash basis)" value={profit.cash.netProfit} tone={profit.cash.netProfit < 0 ? "bad" : "good"} />
      </div>

      <div className="grid lg:grid-cols-2 gap-6">
        <Section title="A. Sales Summary">
          <Line label="Number of invoices" value={String(sales.invoiceCount)} />
          <Line label="Discounts" value={money(sales.discounts)} />
          <Line label="GST collected" value={money(sales.gst)} />
          <Line label="Total sales" value={money(sales.totalSales)} strong />
          <Line label={`Retail sales (${sales.retailCount})`} value={money(sales.retailSales)} muted />
          <Line label={`Wholesale sales (${sales.wholesaleCount})`} value={money(sales.wholesaleSales)} muted />
          <Line label="Cash sales" value={money(sales.paidAtSale.cash)} muted />
          <Line label="UPI sales" value={money(sales.paidAtSale.upi)} muted />
          <Line label="Bank sales" value={money(sales.paidAtSale.bank)} muted />
          <Line label="Credit sales (unpaid)" value={money(sales.creditSales)} muted />
          <Line label={`Cancelled invoices (${sales.cancelled.length})`} value={money(sales.cancelledAmount)} />
          <Line label="Refunds paid" value={money(sales.refundTotal)} />
          {sales.returns.length > 0 && (
            <>
              <Line label={`Sales returns (${sales.returns.length})`} value={money(-sales.returnsTotal)} />
              <Line label="Net sales after returns" value={money(sales.netSales)} strong />
            </>
          )}
        </Section>

        <Section title="B. Payment Summary">
          <Line label="Customer payments received" value={money(collections.total)} />
          <Line label="Cash" value={money(collections.received.cash)} muted />
          <Line label="UPI" value={money(collections.received.upi)} muted />
          <Line label="Bank" value={money(collections.received.bank)} muted />
          <Line label="For this day's invoices" value={money(collections.againstTodaysInvoices)} />
          <Line label="For earlier invoices" value={money(collections.againstEarlierInvoices)} />
          <Line
            label={`Customer dues at end of day (${collections.outstanding.length})`}
            value={money(collections.outstandingTotal)}
            strong
          />
        </Section>

        <Section title="C. Purchase Summary">
          <Line label={`Supplier bills (${purchases.billCount})`} value={money(purchases.amount)} />
          <Line label="Purchase GST" value={money(purchases.gst)} muted />
          <Line label="Paid to suppliers" value={money(purchases.paidTotal)} />
          <Line label="Cash" value={money(purchases.paid.cash)} muted />
          <Line label="UPI" value={money(purchases.paid.upi)} muted />
          <Line label="Bank" value={money(purchases.paid.bank)} muted />
          {purchases.refundTotal !== 0 && <Line label="Refunds from suppliers" value={money(purchases.refundTotal)} />}
          {purchases.returns.length > 0 && (
            <Line label={`Purchase returns (${purchases.returns.length})`} value={money(-purchases.returnsTotal)} />
          )}
          <Line label="Owed to suppliers at end of day" value={money(purchases.outstandingTotal)} strong />
          {purchases.advancesTotal !== 0 && <Line label="Advances paid to suppliers" value={money(purchases.advancesTotal)} />}
        </Section>

        <Section title="D. Expenses and Salary">
          <Line label="Daily expenses" value={money(expenses.total)} />
          {(["cash", "upi", "bank"] as PaymentMode[]).map((m) => (
            <Line key={m} label={modeLabel(m)} value={money(expenses.byMode[m])} muted />
          ))}
          <Line label="Salary payments" value={money(expenses.salaryTotal)} />
          {(["cash", "upi", "bank"] as PaymentMode[]).map((m) => (
            <Line key={m} label={modeLabel(m)} value={money(expenses.salaryByMode[m])} muted />
          ))}
          <Line label="Other income" value={money(expenses.otherIncomeTotal)} />
          {report.investments.total !== 0 && (
            <Line label="Investments received (not income)" value={money(report.investments.total)} />
          )}
        </Section>
      </div>

      <Section title="E. Cash, UPI and Bank Closing">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-gray-500 dark:text-gray-400 border-b border-gray-200 dark:border-gray-700">
                <th className="py-2 pr-4 font-medium" />
                {report.accounts.map((a) => (
                  <th key={a.id} className="py-2 px-3 font-medium text-right whitespace-nowrap">
                    {a.name}
                    <span className="block text-xs font-normal">{modeLabel(a.kind)}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {RECON_LINES.filter(
                (l) => l.key === "opening" || l.key === "closing" || report.accounts.some((a) => Number(a[l.key]) !== 0)
              ).map((l) => (
                <tr
                  key={l.key}
                  className={cn(
                    "border-b border-gray-100 dark:border-gray-700/60",
                    (l.key === "opening" || l.key === "closing") && "font-semibold",
                    l.key === "closing" && "bg-gray-50 dark:bg-gray-700/40"
                  )}
                >
                  <td className="py-2 pr-4 whitespace-nowrap">{l.label}</td>
                  {report.accounts.map((a) => (
                    <td key={a.id} className="py-2 px-3 text-right tabular-nums whitespace-nowrap">
                      {money(Number(a[l.key]))}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {report.accounts.length === 0 && (
            <p className="text-sm text-gray-500 py-2">No accounts are set up on Bank &amp; Accounts.</p>
          )}
        </div>
        {report.unlinked.length > 0 && (
          <p className="mt-3 text-sm text-red-600 dark:text-red-400">
            {report.unlinked.length} entr{report.unlinked.length === 1 ? "y is" : "ies are"} not linked to any account and
            not included above. Link them on Bank &amp; Accounts.
          </p>
        )}
      </Section>

      <div className="grid lg:grid-cols-2 gap-6">
        <Section title="F. Stock Movements (by the time they were entered)">
          <Line label="Products with stock changes" value={String(stock.productsMoved)} />
          <Line label="Quantity received (purchases)" value={String(stock.purchasedQty)} />
          <Line label="Quantity sold" value={String(stock.soldQty)} />
          <Line label="Returned to stock" value={String(stock.returnedQty)} />
          <Line label="Adjusted" value={String(stock.adjustedQty)} />
          <Line label="Damaged" value={String(stock.damagedQty)} />
          {stock.openingQty > 0 && <Line label="Opening stock of new products" value={String(stock.openingQty)} />}
          {stock.returnedToSupplierQty > 0 && <Line label="Returned to suppliers" value={String(stock.returnedToSupplierQty)} />}
        </Section>
        <Section title="Profit & Loss for the Day">
          <Line label="Sales before GST" value={money(profit.salesExGst)} />
          {profit.returnsExGst > 0 && <Line label="Less: goods returned (before GST)" value={money(-profit.returnsExGst)} />}
          <Line label="Cost of goods sold (cost when sold)" value={money(-profit.costOfGoods)} />
          {profit.returnedCost > 0 && <Line label="Add back: cost of goods returned" value={money(profit.returnedCost)} />}
          <Line label="Gross profit on sales" value={money(profit.grossProfit)} strong />
          <Line label="Total income (cash basis)" value={money(profit.cash.totalIncome)} />
          <Line label="Total spent (cash basis)" value={money(-profit.cash.totalExpenses)} />
          <Line label="Net profit / loss (cash basis)" value={money(profit.cash.netProfit)} strong />
        </Section>
      </div>

      <p className="text-xs text-gray-500 dark:text-gray-400">
        The PDF also lists each invoice, cancelled invoice, customer and supplier balance, expense, stock movement and
        every money movement of the day.
      </p>
    </div>
  );
}
