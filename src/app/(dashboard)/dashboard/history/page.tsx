"use client";

import { useMemo, useState } from "react";
import { ArrowRight } from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { inRange, loadAll, modeLabel } from "@/lib/finance";
import { DateRange, ErrorBanner, Field, Loading, PageHeader, cardClass, inputClass } from "@/components/finance/ui";
import { useLoad } from "@/components/finance/useLoad";

interface PriceLog {
  id: string;
  entity_type: string;
  field: string;
  label: string | null;
  old_value: number | null;
  new_value: number | null;
  note: string | null;
  changed_by: string | null;
  changed_at: string;
}

interface PaymentLog {
  id: string;
  entity_type: string;
  old_values: { amount?: number; mode?: string; method?: string; account?: string };
  new_values: { amount?: number; mode?: string; method?: string; account?: string };
  effects: { invoice_number?: string; bill_number?: string } | null;
  note: string | null;
  changed_by: string | null;
  changed_at: string;
}

interface Row {
  id: string;
  at: string;
  type: string;
  item: string;
  what: string;
  before: string;
  after: string;
  note: string | null;
  by: string | null;
}

const TYPE_LABEL: Record<string, string> = {
  product: "Product",
  sales_invoice: "Sales invoice",
  purchase_invoice: "Purchase invoice",
  supplier_bill: "Supplier bill",
  finance_entry: "Income / expense",
  investment: "Investment",
  staff: "Staff salary",
  account: "Account opening balance",
  supplier: "Supplier opening balance",
  supplier_payment: "Supplier payment",
  customer_payment: "Customer payment",
  salary_payment: "Salary payment",
};

const FIELD_LABEL: Record<string, string> = {
  unit_price: "Price",
  wholesale_price: "Wholesale price",
  cost_price: "Cost price",
  unit_cost: "Cost",
  discount_percentage: "Discount %",
  discount_amount: "Discount ₹",
  tax_rate: "GST %",
  total: "Total",
  amount: "Amount",
  monthly_salary: "Monthly salary",
  opening_balance: "Opening balance",
};

const isPercent = (field: string) => field === "discount_percentage" || field === "tax_rate";
const fmt = (field: string, v: number | null) => (v === null ? "—" : isPercent(field) ? `${Number(v)}%` : formatCurrency(Number(v)));
const methodMode = (m?: string) => (m === "bank_transfer" ? "bank" : m ?? "");
const payDesc = (v: PaymentLog["old_values"]) =>
  `${formatCurrency(Number(v.amount ?? 0))} · ${modeLabel(methodMode(v.mode ?? v.method))}${v.account ? ` (${v.account})` : ""}`;

const loadPage = async () => {
  // Either log may not exist yet if its database update hasn't been run
  const [prices, payments] = await Promise.all([
    loadAll<PriceLog>("price_change_log", "changed_at", false).catch(() => [] as PriceLog[]),
    loadAll<PaymentLog>("payment_change_log", "changed_at", false).catch(() => [] as PaymentLog[]),
  ]);
  const rows: Row[] = [
    ...prices.map((p) => ({
      id: `pr-${p.id}`,
      at: p.changed_at,
      type: TYPE_LABEL[p.entity_type] ?? p.entity_type,
      item: p.label || "—",
      // a product's unit_price is its retail price; on bills it is the line price
      what: p.entity_type === "product" && p.field === "unit_price" ? "Retail price" : FIELD_LABEL[p.field] ?? p.field,
      before: fmt(p.field, p.old_value),
      after: fmt(p.field, p.new_value),
      note: p.note,
      by: p.changed_by,
    })),
    ...payments.map((p) => ({
      id: `pa-${p.id}`,
      at: p.changed_at,
      type: TYPE_LABEL[p.entity_type] ?? p.entity_type,
      item: p.effects?.invoice_number ? `Invoice ${p.effects.invoice_number}` : p.effects?.bill_number ? `Bill ${p.effects.bill_number}` : "—",
      what: "Payment",
      before: payDesc(p.old_values),
      after: payDesc(p.new_values),
      note: p.note,
      by: p.changed_by,
    })),
  ].sort((a, b) => (a.at < b.at ? 1 : -1));
  return { rows };
};

export default function ChangeHistoryPage() {
  const { data, error, isLoading } = useLoad(loadPage, { rows: [] as Row[] });
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [type, setType] = useState("");
  const [search, setSearch] = useState("");

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return data.rows.filter(
      (r) =>
        inRange(r.at.slice(0, 10), from, to) &&
        (!type || r.type === type) &&
        (!q || `${r.item} ${r.what} ${r.note ?? ""}`.toLowerCase().includes(q))
    );
  }, [data.rows, from, to, type, search]);
  const types = Array.from(new Set(data.rows.map((r) => r.type))).sort();

  return (
    <div className="space-y-6">
      <PageHeader title="Change History" subtitle="Every corrected price or payment: the old value, the new value, who changed it and when" />
      <ErrorBanner message={error} />
      <div className={cn(cardClass, "p-4 flex flex-wrap items-end gap-3")}>
        <DateRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />
        <Field label="Type">
          <select value={type} onChange={(e) => setType(e.target.value)} className={inputClass} aria-label="Filter type">
            <option value="">All</option>
            {types.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </Field>
        <Field label="Search">
          <input value={search} onChange={(e) => setSearch(e.target.value)} className={inputClass} placeholder="Item, invoice, note…" aria-label="Search history" />
        </Field>
      </div>

      {isLoading ? (
        <Loading />
      ) : (
        <div className={cn(cardClass, "overflow-x-auto")}>
          <table className="min-w-full text-sm divide-y divide-gray-200 dark:divide-gray-700" data-history>
            <thead className="bg-gray-50 dark:bg-gray-900/50 text-xs uppercase text-gray-500 dark:text-gray-400">
              <tr>
                <th className="px-4 py-3 text-left">When</th>
                <th className="px-4 py-3 text-left">Type</th>
                <th className="px-4 py-3 text-left">Item</th>
                <th className="px-4 py-3 text-left">Changed</th>
                <th className="px-4 py-3 text-left">Old → New</th>
                <th className="px-4 py-3 text-left">Note</th>
                <th className="px-4 py-3 text-left">By</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-700 text-gray-700 dark:text-gray-300">
              {rows.length === 0 && (
                <tr><td colSpan={7} className="px-4 py-8 text-center text-gray-500">No changes recorded{from || to || type || search ? " for these filters" : " yet"}.</td></tr>
              )}
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="px-4 py-3 whitespace-nowrap">
                    {formatDate(r.at)}
                    <span className="block text-xs text-gray-500">{new Date(r.at).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}</span>
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap">{r.type}</td>
                  <td className="px-4 py-3">{r.item}</td>
                  <td className="px-4 py-3 whitespace-nowrap">{r.what}</td>
                  <td className="px-4 py-3">
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      <span className="text-gray-500 line-through">{r.before}</span>
                      <ArrowRight className="w-3.5 h-3.5 text-gray-400" />
                      <b className="text-gray-900 dark:text-white">{r.after}</b>
                    </span>
                  </td>
                  <td className="px-4 py-3">{r.note || "—"}</td>
                  <td className="px-4 py-3 whitespace-nowrap">{r.by ? "Admin" : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
