"use client";

import { useMemo, useState } from "react";
import { cn, formatCurrency } from "@/lib/utils";
import { localDateString, round2 } from "@/lib/billing";
import {
  PAYMENT_MODES,
  computeProfitAndLoss,
  inRange,
  loadAll,
  modeLabel,
  type FinanceEntry,
  type LedgerRow,
  type PaymentMode,
  type SalaryPayment,
  type SupplierBill,
} from "@/lib/finance";
import {
  DateRange,
  ErrorBanner,
  Field,
  Loading,
  ModeBadge,
  PageHeader,
  StatCard,
  cardClass,
  inputClass,
} from "@/components/finance/ui";
import { useLoad } from "@/components/finance/useLoad";

interface BilledInvoice {
  id: string;
  issue_date: string;
  total_amount: number;
  /** GST on the bill: collected for the government, so not income */
  tax_amount: number;
  status: string;
}

interface SupplierPaymentTax {
  id: string;
  bill: { amount: number; tax_amount: number | null } | null;
}

interface PaymentTax {
  id: string;
  invoice: { total_amount: number; tax_amount: number } | null;
}

/** A return's value and GST, by return date */
interface ReturnTax {
  id: string;
  return_number: string;
  return_date: string;
  taxable_amount: number;
  tax_amount: number;
  total_amount: number;
}
interface SalesReturnTax extends ReturnTax { invoice_id: string }
interface PurchaseReturnTax extends ReturnTax { bill_id: string }

/** Money given back: to a customer (after a return, an edit or a price correction) or by a supplier */
interface CustomerRefundTax {
  id: string;
  invoice_id: string;
  note: string | null;
  invoice: { total_amount: number; tax_amount: number } | null;
}
interface SupplierRefundTax {
  id: string;
  supplier_bill_id: string | null;
  note: string | null;
  bill: { amount: number; tax_amount: number | null } | null;
}

const share = (tax: number, total: number) => (total > 0 && tax > 0 ? tax / total : 0);

const loadPage = async () => {
  const [ledger, entries, invoices, bills, salaries, payments, supplierPayments, salesReturns, purchaseReturns, customerRefunds, supplierRefunds] = await Promise.all([
    loadAll<LedgerRow>("money_ledger", "entry_date"),
    loadAll<FinanceEntry>("finance_entries", "entry_date"),
    loadAll<BilledInvoice>("invoices", "issue_date", true, (q) =>
      q.not("status", "in", "(draft,cancelled)")
    ),
    loadAll<SupplierBill>("supplier_bills", "bill_date", true, (q) => q.neq("status", "cancelled")),
    loadAll<SalaryPayment>("salary_payments", "salary_month"),
    // Each customer payment's invoice, to take the GST out of money received
    loadAll<PaymentTax>("payments", "id", true, (q) =>
      q.select("id, invoice:invoices(total_amount, tax_amount)")
    ),
    // Each supplier payment's bill, to take input GST out of money paid
    loadAll<SupplierPaymentTax>("supplier_payments", "id", true, (q) =>
      q.select("id, bill:supplier_bills!supplier_bill_id(amount, tax_amount)")
    ),
    loadAll<SalesReturnTax>("sales_returns", "return_date", true, (q) =>
      q.select("id, invoice_id, return_number, return_date, taxable_amount, tax_amount, total_amount")
    ),
    loadAll<PurchaseReturnTax>("purchase_returns", "return_date", true, (q) =>
      q.select("id, bill_id, return_number, return_date, taxable_amount, tax_amount, total_amount")
    ),
    loadAll<CustomerRefundTax>("customer_refunds", "id", true, (q) =>
      q.select("id, invoice_id, note, invoice:invoices(total_amount, tax_amount)")
    ),
    loadAll<SupplierRefundTax>("supplier_refunds", "id", true, (q) =>
      q.select("id, supplier_bill_id, note, bill:supplier_bills!supplier_bill_id(amount, tax_amount)")
    ),
  ]);
  const gstShare = new Map<string, number>();
  for (const p of payments) {
    const total = Number(p.invoice?.total_amount || 0);
    const tax = Number(p.invoice?.tax_amount || 0);
    if (total > 0 && tax > 0) gstShare.set(p.id, tax / total);
  }
  const supplierGstShare = new Map<string, number>();
  for (const p of supplierPayments) {
    const total = Number(p.bill?.amount || 0);
    const tax = Number(p.bill?.tax_amount || 0);
    if (total > 0 && tax > 0) supplierGstShare.set(p.id, tax / total);
  }
  // Money given back carries GST back with it. A refund for a return takes the return's GST
  // share; a refund after an edit or a price correction takes the bill's.
  const salesReturnBy = new Map(salesReturns.map((r) => [`${r.invoice_id}|${r.return_number}`, r]));
  for (const r of customerRefunds) {
    const ret = r.note?.startsWith("Sales return ") ? salesReturnBy.get(`${r.invoice_id}|${r.note.slice(13).trim()}`) : undefined;
    const s = ret
      ? share(Number(ret.tax_amount), Number(ret.total_amount))
      : share(Number(r.invoice?.tax_amount || 0), Number(r.invoice?.total_amount || 0));
    if (s > 0) gstShare.set(r.id, s);
  }
  const purchaseReturnBy = new Map(purchaseReturns.map((r) => [`${r.bill_id}|${r.return_number}`, r]));
  for (const r of supplierRefunds) {
    const ret = r.note?.startsWith("Purchase return ") ? purchaseReturnBy.get(`${r.supplier_bill_id}|${r.note.slice(16).trim()}`) : undefined;
    const s = ret
      ? share(Number(ret.tax_amount), Number(ret.total_amount))
      : share(Number(r.bill?.tax_amount || 0), Number(r.bill?.amount || 0));
    if (s > 0) supplierGstShare.set(r.id, s);
  }
  return { ledger, entries, invoices, bills, salaries, gstShare, supplierGstShare, salesReturns, purchaseReturns };
};

function Row({
  label,
  amount,
  strong = false,
  negative = false,
  indent = false,
}: {
  label: string;
  amount: number;
  strong?: boolean;
  negative?: boolean;
  indent?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex justify-between py-2 text-sm",
        strong && "font-semibold border-t border-gray-200 dark:border-gray-700",
        indent && "pl-4 text-gray-500 dark:text-gray-400"
      )}
    >
      <span>{label}</span>
      <span className={cn(negative && "text-red-600 dark:text-red-400")}>
        {negative ? "− " : ""}
        {formatCurrency(amount)}
      </span>
    </div>
  );
}

export default function ProfitLossPage() {
  const { data, error, isLoading } = useLoad(loadPage, {
    ledger: [] as LedgerRow[],
    entries: [] as FinanceEntry[],
    invoices: [] as BilledInvoice[],
    bills: [] as SupplierBill[],
    salaries: [] as SalaryPayment[],
    gstShare: new Map<string, number>(),
    supplierGstShare: new Map<string, number>(),
    salesReturns: [] as SalesReturnTax[],
    purchaseReturns: [] as PurchaseReturnTax[],
  });

  const [from, setFrom] = useState(() => {
    const d = new Date();
    return localDateString(new Date(d.getFullYear(), d.getMonth(), 1));
  });
  const [to, setTo] = useState(() => localDateString());
  const [mode, setMode] = useState<"all" | PaymentMode>("all");

  const pl = useMemo(
    () => computeProfitAndLoss(data.ledger, data.entries, from, to, mode, data.gstShare, data.supplierGstShare),
    [data, from, to, mode]
  );

  // Accrual view: what was billed, whether or not it has been paid yet
  const accrual = useMemo(() => {
    const billed = data.invoices.filter((i) => inRange(i.issue_date, from, to));
    // Sales are counted without GST; the GST is shown on its own line
    const gst = round2(billed.reduce((s, i) => s + Number(i.tax_amount || 0), 0));
    const grossSales = round2(
      billed.reduce((s, i) => s + Number(i.total_amount) - Number(i.tax_amount || 0), 0)
    );
    // Goods customers brought back in the period, by return date: less sales, less GST
    const salesRet = data.salesReturns.filter((r) => inRange(r.return_date, from, to));
    const salesReturns = round2(salesRet.reduce((s, r) => s + Number(r.total_amount) - Number(r.tax_amount), 0));
    const gstNet = round2(gst - salesRet.reduce((s, r) => s + Number(r.tax_amount), 0));
    const sales = round2(grossSales - salesReturns);
    // Purchases are counted without input GST (claimed back from the government)
    const periodBills = data.bills.filter((b) => inRange(b.bill_date, from, to));
    const grossPurchases = round2(periodBills.reduce((s, b) => s + b.amount - Number(b.tax_amount || 0), 0));
    // Goods sent back to suppliers in the period, by return date: less purchases, less input GST
    const purchRet = data.purchaseReturns.filter((r) => inRange(r.return_date, from, to));
    const purchaseReturns = round2(purchRet.reduce((s, r) => s + Number(r.total_amount) - Number(r.tax_amount), 0));
    const inputGst = round2(
      periodBills.reduce((s, b) => s + Number(b.tax_amount || 0), 0) - purchRet.reduce((s, r) => s + Number(r.tax_amount), 0)
    );
    const purchases = round2(grossPurchases - purchaseReturns);
    // Salaries by the month they are for (not the day they were paid)
    const salaries = round2(
      data.salaries
        .filter((s) => inRange(s.salary_month, from ? `${from.slice(0, 7)}-01` : "", to))
        .reduce((sum, s) => sum + s.amount, 0)
    );
    const all = computeProfitAndLoss(data.ledger, data.entries, from, to, "all");
    return {
      grossSales,
      salesReturns,
      sales,
      gst: gstNet,
      grossPurchases,
      purchaseReturns,
      inputGst,
      otherIncome: all.otherIncome,
      purchases,
      salaries,
      expenses: all.expenses,
      net: round2(sales + all.otherIncome - purchases - salaries - all.expenses),
    };
  }, [data, from, to]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Profit & Loss"
        subtitle="Money received and paid in a period, by Cash, UPI or Bank"
      />

      <ErrorBanner message={error} />

      <div className={cn(cardClass, "p-4 flex flex-wrap items-end gap-3")}>
        <DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />
        <Field label="Payment mode">
          <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)} className={inputClass}>
            <option value="all">All modes</option>
            {PAYMENT_MODES.map((m) => (
              <option key={m.value} value={m.value}>{m.label} only</option>
            ))}
          </select>
        </Field>
      </div>

      {isLoading ? (
        <Loading />
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <StatCard label="Total income" value={pl.totalIncome} tone="good" hint={mode === "all" ? "All modes" : `${modeLabel(mode)} only`} />
            <StatCard label="Total expenses" value={pl.totalExpenses} tone="bad" />
            <StatCard
              label={pl.netProfit >= 0 ? "Net profit" : "Net loss"}
              value={Math.abs(pl.netProfit)}
              tone={pl.netProfit >= 0 ? "good" : "bad"}
            />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className={cn(cardClass, "p-5")}>
              <h3 className="font-semibold text-gray-900 dark:text-white mb-1">
                Cash-basis statement {mode !== "all" && <ModeBadge mode={mode} />}
              </h3>
              <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">
                Money actually received and paid, by date. Supplier payments count as expenses when paid
                (stock still on the shelf is not valued). Refunds reduce sales on the day they are paid back.
                Transfers between your own accounts are not counted.
              </p>
              <div className="text-gray-700 dark:text-gray-300">
                <p className="text-xs font-semibold uppercase text-gray-500 mt-2">Income</p>
                <Row label="Received from customers" amount={pl.salesReceived} />
                {pl.refunds > 0 && <Row label="Less: money given back to customers" amount={pl.refunds} negative indent />}
                <Row label="Sales collected (net)" amount={pl.salesCollected} />
                {pl.gstCollected !== 0 && (
                  <Row
                    label="Less: GST in these receipts (owed to the government)"
                    amount={Math.abs(pl.gstCollected)}
                    negative={pl.gstCollected > 0}
                    indent
                  />
                )}
                <Row label="Other income" amount={pl.otherIncome} />
                <Row label="Total income" amount={pl.totalIncome} strong />

                <p className="text-xs font-semibold uppercase text-gray-500 mt-4">Expenses</p>
                <Row label="Paid to suppliers" amount={pl.supplierPayments} />
                {pl.gstPaid > 0 && (
                  <Row label="Less: GST in these payments (input credit)" amount={pl.gstPaid} negative indent />
                )}
                <Row label="Staff salaries" amount={pl.salaries} />
                <Row label="Other expenses" amount={pl.expenses} />
                {pl.expenseByCategory.map((c) => (
                  <Row key={c.category} label={c.category} amount={c.amount} indent />
                ))}
                <Row label="Total expenses" amount={pl.totalExpenses} strong />

                <Row
                  label={pl.netProfit >= 0 ? "Net profit" : "Net loss"}
                  amount={Math.abs(pl.netProfit)}
                  negative={pl.netProfit < 0}
                  strong
                />
              </div>
            </div>

            <div className="space-y-6">
              <div className={cn(cardClass, "overflow-x-auto")}>
                <div className="p-5 pb-2">
                  <h3 className="font-semibold text-gray-900 dark:text-white">By payment mode</h3>
                </div>
                <table className="min-w-full text-sm">
                  <thead className="bg-gray-50 dark:bg-gray-900/50 text-xs uppercase text-gray-500 dark:text-gray-400">
                    <tr>
                      <th className="px-4 py-2 text-left">Mode</th>
                      <th className="px-4 py-2 text-right">Money in</th>
                      <th className="px-4 py-2 text-right">Money out</th>
                      <th className="px-4 py-2 text-right">Net</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-gray-700 text-gray-700 dark:text-gray-300">
                    {pl.byMode.map((m) => (
                      <tr key={m.mode}>
                        <td className="px-4 py-2"><ModeBadge mode={m.mode} /></td>
                        <td className="px-4 py-2 text-right text-emerald-600">{formatCurrency(m.moneyIn)}</td>
                        <td className="px-4 py-2 text-right text-red-600">{formatCurrency(m.moneyOut)}</td>
                        <td className="px-4 py-2 text-right font-semibold">{formatCurrency(m.net)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className={cn(cardClass, "p-5")}>
                <h3 className="font-semibold text-gray-900 dark:text-white mb-1">Billed basis (all modes)</h3>
                <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">
                  Sales and purchases by bill date and salaries by the month they are for, including amounts not
                  yet collected or paid. Other income and expenses are by entry date.
                </p>
                <div className="text-gray-700 dark:text-gray-300">
                  {accrual.salesReturns > 0 ? (
                    <>
                      <Row label="Sales billed (excluding GST)" amount={accrual.grossSales} />
                      <Row label="Less: goods returned by customers" amount={accrual.salesReturns} negative indent />
                      <Row label="Net sales (excluding GST)" amount={accrual.sales} />
                    </>
                  ) : (
                    <Row label="Sales billed (excluding GST)" amount={accrual.sales} />
                  )}
                  <Row label="Other income" amount={accrual.otherIncome} />
                  {accrual.purchaseReturns > 0 ? (
                    <>
                      <Row label="Purchases billed by suppliers (excluding GST)" amount={accrual.grossPurchases} negative />
                      <Row label="Less: goods sent back to suppliers" amount={accrual.purchaseReturns} indent />
                      <Row label="Net purchases (excluding GST)" amount={accrual.purchases} negative />
                    </>
                  ) : (
                    <Row label="Purchases billed by suppliers (excluding GST)" amount={accrual.purchases} negative />
                  )}
                  <Row label="Staff salaries" amount={accrual.salaries} negative />
                  <Row label="Other expenses" amount={accrual.expenses} negative />
                  <Row
                    label={accrual.net >= 0 ? "Net profit" : "Net loss"}
                    amount={Math.abs(accrual.net)}
                    negative={accrual.net < 0}
                    strong
                  />
                  {accrual.inputGst !== 0 && (
                    <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                      GST on purchase invoices in this period, after returns: {formatCurrency(accrual.inputGst)}. It can be
                      claimed back as input tax credit, so it is not counted as a cost.
                    </p>
                  )}
                  {accrual.gst !== 0 && (
                    <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                      GST billed in this period, after returns: {formatCurrency(accrual.gst)}. It is owed to the
                      government, so it is not counted as income.
                    </p>
                  )}
                </div>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
