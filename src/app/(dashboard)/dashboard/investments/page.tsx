"use client";

import { useMemo, useState } from "react";
import { Eye, Loader2, Pencil, Plus, Search, X } from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { localDateString, round2 } from "@/lib/billing";
import { reportDateTime } from "@/lib/dailyReport";
import {
  accountsFor,
  check,
  fdb,
  initialAccountId,
  loadAll,
  modeLabel,
  PAYMENT_MODES,
  type FinanceAccount,
  type Investment,
  type InvestmentSummary,
  type LedgerRow,
  type LedgerSource,
  type PaymentMode,
} from "@/lib/finance";
import {
  AccountSelect,
  accountProblem,
  confirmPriceChanges,
  ErrorBanner,
  Field,
  Loading,
  ModeBadge,
  ModeSelect,
  Modal,
  PageHeader,
  StatCard,
  cardClass,
  inputClass,
  primaryButton,
  secondaryButton,
} from "@/components/finance/ui";
import { useLoad } from "@/components/finance/useLoad";

const emptyForm = () => ({
  investor_name: "",
  investment_date: localDateString(),
  amount: "",
  payment_mode: "cash" as PaymentMode,
  account_id: "",
  reference: "",
  notes: "",
});

// What counts against the Available Investment Balance (same rule as the
// investment_summary view): money actually paid out as supplier payments,
// expenses and salaries, less refunds suppliers paid back.
const SPEND_SOURCES: LedgerSource[] = ["supplier_payment", "expense", "salary", "supplier_refund"];
const SPEND_LABEL: Record<string, string> = {
  supplier_payment: "Supplier payment",
  expense: "Expense",
  salary: "Salary",
  supplier_refund: "Refund from supplier",
};
const num = (v: unknown) => Number(v ?? 0);

const loadPage = async () => {
  const [investments, accounts, summaryRows, spending] = await Promise.all([
    loadAll<Investment>("investments", "investment_date", false),
    loadAll<FinanceAccount>("finance_accounts", "name"),
    fdb("investment_summary").select("*"),
    loadAll<LedgerRow>("money_ledger", "entry_date", false, (q) => q.in("source", SPEND_SOURCES)),
  ]);
  if (summaryRows.error) throw new Error(summaryRows.error.message);
  const s = (summaryRows.data?.[0] ?? {}) as Partial<Record<keyof InvestmentSummary, unknown>>;
  const summary: InvestmentSummary = {
    total_investment: num(s.total_investment),
    supplier_payments: num(s.supplier_payments),
    expenses: num(s.expenses),
    salaries: num(s.salaries),
    total_spent: num(s.total_spent),
    refunds_received: num(s.refunds_received),
    available_balance: num(s.available_balance),
  };
  return { investments, accounts, summary, spending };
};

const emptySummary: InvestmentSummary = {
  total_investment: 0, supplier_payments: 0, expenses: 0, salaries: 0,
  total_spent: 0, refunds_received: 0, available_balance: 0,
};

/** Investor names are grouped ignoring case and extra spaces. */
const investorKey = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

export default function InvestmentsPage() {
  const { data, error, isLoading, reload } = useLoad(loadPage, {
    investments: [] as Investment[],
    accounts: [] as FinanceAccount[],
    summary: emptySummary,
    spending: [] as LedgerRow[],
  });
  const { investments, accounts, summary, spending } = data;
  const [spendFilter, setSpendFilter] = useState<"all" | LedgerSource>("all");
  const [showAllSpending, setShowAllSpending] = useState(false);
  const spendingShown = spending.filter((r) => spendFilter === "all" || r.source === spendFilter);
  const SPEND_PAGE = 50;

  const [search, setSearch] = useState("");
  const [investorFilter, setInvestorFilter] = useState<string | null>(null);
  const [viewing, setViewing] = useState<Investment | null>(null);
  const [editing, setEditing] = useState<Investment | null>(null);
  const [form, setForm] = useState<ReturnType<typeof emptyForm> | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const total = round2(investments.reduce((s, i) => s + i.amount, 0));
  const byMode = PAYMENT_MODES.map((m) => ({
    ...m,
    amount: round2(investments.filter((i) => i.payment_mode === m.value).reduce((s, i) => s + i.amount, 0)),
  }));

  // One row per investor: total, number of entries, first and latest date
  const investors = useMemo(() => {
    const map = new Map<string, { key: string; name: string; total: number; count: number; first: string; last: string }>();
    // Oldest first, so an investor is shown by the name as first entered
    const ordered = [...investments].sort(
      (a, b) => a.investment_date.localeCompare(b.investment_date) || a.created_at.localeCompare(b.created_at)
    );
    for (const inv of ordered) {
      const key = investorKey(inv.investor_name);
      const row = map.get(key) ?? { key, name: inv.investor_name.trim(), total: 0, count: 0, first: inv.investment_date, last: inv.investment_date };
      row.total = round2(row.total + inv.amount);
      row.count += 1;
      row.last = inv.investment_date;
      map.set(key, row);
    }
    return [...map.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  }, [investments]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return investments.filter(
      (i) =>
        (!investorFilter || investorKey(i.investor_name) === investorFilter) &&
        (!q ||
          i.investor_name.toLowerCase().includes(q) ||
          (i.notes ?? "").toLowerCase().includes(q) ||
          (i.reference ?? "").toLowerCase().includes(q))
    );
  }, [investments, search, investorFilter]);
  const visibleTotal = round2(visible.reduce((s, i) => s + i.amount, 0));

  const accountName = (id: string | null) => accounts.find((a) => a.id === id)?.name ?? "—";

  const openNew = (investorName = "") => {
    setEditing(null);
    setViewing(null);
    setForm({ ...emptyForm(), investor_name: investorName, account_id: initialAccountId(accounts, "cash") });
    setFormError(null);
  };

  const openEdit = (inv: Investment) => {
    setViewing(null);
    setEditing(inv);
    setForm({
      investor_name: inv.investor_name,
      investment_date: inv.investment_date,
      amount: String(inv.amount),
      payment_mode: inv.payment_mode,
      account_id: inv.account_id,
      reference: inv.reference ?? "",
      notes: inv.notes ?? "",
    });
    setFormError(null);
  };

  const save = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!form) return;
    const name = form.investor_name.trim().replace(/\s+/g, " ");
    const amount = round2(parseFloat(form.amount));
    if (!name) return setFormError("Enter the investor's name.");
    if (!(amount > 0)) return setFormError("Enter an amount greater than 0.");
    if (!form.investment_date) return setFormError("Enter the date.");
    const problem = accountProblem(accounts, form.payment_mode, form.account_id);
    if (problem) return setFormError(problem);
    if (editing && !confirmPriceChanges([{ label: "Investment amount", before: editing.amount, after: amount }])) return;

    setIsSaving(true);
    setFormError(null);
    try {
      const payload = {
        investor_name: name,
        investment_date: form.investment_date,
        amount,
        payment_mode: form.payment_mode,
        account_id: form.account_id,
        reference: form.reference.trim() || null,
        notes: form.notes.trim() || null,
      };
      const { error: err } = editing
        ? await fdb("investments").update(payload).eq("id", editing.id)
        : await fdb("investments").insert([payload]);
      if (err && (err.code === "42P01" || err.code === "PGRST205")) {
        throw new Error("The investments table is missing. Run supabase/migrations/20261216000000_investments.sql first.");
      }
      check(err, "Could not save the investment");
      setForm(null);
      setEditing(null);
      await reload();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not save the investment.");
    } finally {
      setIsSaving(false);
    }
  };

  const investorNames = investors.map((i) => i.name);
  const filterName = investors.find((i) => i.key === investorFilter)?.name;

  return (
    <div className="space-y-6">
      <PageHeader title="Investments" subtitle="Money put into the business by investors and partners">
        <button onClick={() => openNew()} className={primaryButton}>
          <Plus className="w-4 h-4" /> Add Investment
        </button>
      </PageHeader>

      <ErrorBanner
        message={
          error && /investments/.test(error) && /exist|schema cache|not find/i.test(error)
            ? "The investments table is missing. Run supabase/migrations/20261216000000_investments.sql first."
            : error
        }
      />

      <p className="text-sm text-gray-500 dark:text-gray-400">
        Investments are not sales or income: they are left out of Profit &amp; Loss and sales reports. The money is
        added to the Cash, UPI or Bank account it was received in. Spending reduces the available balance below,
        never an investor&apos;s own record.
      </p>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4" data-balance>
        <StatCard
          label="Total investment"
          value={total}
          hint={`${investors.length} investor${investors.length === 1 ? "" : "s"} · ${byMode.filter((m) => m.amount > 0).map((m) => `${m.label} ${formatCurrency(m.amount)}`).join(" · ") || "none yet"}`}
        />
        <StatCard
          label="Total amount spent"
          value={summary.total_spent}
          tone="bad"
          hint={summary.refunds_received > 0 ? `Refunds received ${formatCurrency(summary.refunds_received)} are added back` : "Supplier payments, expenses and salaries paid"}
        />
        <StatCard
          label="Investment left after all spending"
          value={summary.available_balance}
          tone={summary.available_balance < 0 ? "bad" : "good"}
          hint={summary.available_balance < 0 ? `All spending (from investment or sales) is ${formatCurrency(-summary.available_balance)} more than invested` : "Total investment − all spending (from any money) + refunds"}
        />
      </div>

      <div className={cn(cardClass, "p-4 text-sm")} data-breakdown>
        <h3 className="font-semibold text-gray-900 dark:text-white mb-2">How the available balance is worked out</h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8">
          <div>
            {[
              ["Total investment", total],
              ["− Supplier payments (purchase invoices, bills, advances)", summary.supplier_payments],
              ["− Expenses (rent, electricity, …)", summary.expenses],
              ["− Salaries", summary.salaries],
              ["+ Refunds received from suppliers", summary.refunds_received],
            ].map(([label, value]) => (
              <div key={label as string} className="flex justify-between py-1 text-gray-700 dark:text-gray-300">
                <span>{label}</span>
                <span className="tabular-nums whitespace-nowrap">{formatCurrency(value as number)}</span>
              </div>
            ))}
            <div className={cn("flex justify-between py-1 font-semibold border-t border-gray-200 dark:border-gray-700", summary.available_balance < 0 ? "text-red-600 dark:text-red-400" : "text-emerald-600 dark:text-emerald-400")}>
              <span>= Investment left after all spending</span>
              <span className="tabular-nums whitespace-nowrap">{formatCurrency(summary.available_balance)}</span>
            </div>
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400 mt-2 md:mt-1">
            Only money actually paid is counted, including part payments. Unpaid bills are not counted until they are
            paid. Correcting or deleting a payment or expense updates the balance automatically, and nothing is
            counted twice. Customer refunds, other income and transfers between your own accounts are not spending.
            Each investor&apos;s record and the total investment never go down because of spending. Investments are
            not income, so they stay out of Profit &amp; Loss.
          </p>
        </div>
      </div>

      {isLoading ? (
        <Loading />
      ) : (
        <>
          <div className={cn(cardClass, "overflow-x-auto")} data-investors>
            <div className="px-4 pt-4 pb-2">
              <h3 className="font-semibold text-gray-900 dark:text-white">Investors</h3>
            </div>
            <table className="min-w-full text-sm">
              <thead className="bg-gray-50 dark:bg-gray-900/50 text-xs uppercase text-gray-500 dark:text-gray-400">
                <tr>
                  <th className="px-4 py-2 text-left">Investor</th>
                  <th className="px-4 py-2 text-right">Records</th>
                  <th className="px-4 py-2 text-left">First / latest</th>
                  <th className="px-4 py-2 text-right">Share</th>
                  <th className="px-4 py-2 text-right">Total invested</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-700 text-gray-700 dark:text-gray-300">
                {investors.length === 0 && (
                  <tr><td colSpan={6} className="px-4 py-8 text-center text-gray-500">No investments recorded yet.</td></tr>
                )}
                {investors.map((r) => (
                  <tr key={r.key} className={cn("hover:bg-gray-50 dark:hover:bg-gray-700/50", investorFilter === r.key && "bg-indigo-50/60 dark:bg-indigo-900/20")} data-investor={r.name}>
                    <td className="px-4 py-2 font-medium text-gray-900 dark:text-white">{r.name}</td>
                    <td className="px-4 py-2 text-right">{r.count}</td>
                    <td className="px-4 py-2 whitespace-nowrap">{formatDate(r.first)}{r.last !== r.first ? ` – ${formatDate(r.last)}` : ""}</td>
                    <td className="px-4 py-2 text-right">{total > 0 ? `${round2((r.total / total) * 100)}%` : "—"}</td>
                    <td className="px-4 py-2 text-right font-semibold whitespace-nowrap">{formatCurrency(r.total)}</td>
                    <td className="px-4 py-2 text-right whitespace-nowrap">
                      <button onClick={() => setInvestorFilter(investorFilter === r.key ? null : r.key)} className="text-indigo-600 hover:underline text-xs mr-3">
                        {investorFilter === r.key ? "Show all" : "Show records"}
                      </button>
                      <button onClick={() => openNew(r.name)} className="text-indigo-600 hover:underline text-xs">Add more</button>
                    </td>
                  </tr>
                ))}
              </tbody>
              {investors.length > 0 && (
                <tfoot className="bg-gray-50 dark:bg-gray-900/50 font-semibold text-gray-900 dark:text-white">
                  <tr>
                    <td className="px-4 py-2">Total</td>
                    <td className="px-4 py-2 text-right">{investments.length}</td>
                    <td />
                    <td className="px-4 py-2 text-right">100%</td>
                    <td className="px-4 py-2 text-right whitespace-nowrap" data-total>{formatCurrency(total)}</td>
                    <td />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>

          <div className={cn(cardClass, "overflow-x-auto")} data-records>
            <div className="px-4 pt-4 pb-2 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <h3 className="font-semibold text-gray-900 dark:text-white">
                Investment records
                {filterName && (
                  <button onClick={() => setInvestorFilter(null)} className="ml-2 inline-flex items-center gap-1 rounded-full bg-indigo-100 dark:bg-indigo-900/40 px-2 py-0.5 text-xs font-medium text-indigo-700 dark:text-indigo-300">
                    {filterName} <X className="w-3 h-3" />
                  </button>
                )}
              </h3>
              <div className="relative sm:w-72">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search investor, notes or reference" className={cn(inputClass, "pl-9")} aria-label="Search investments" />
              </div>
            </div>
            <table className="min-w-full text-sm divide-y divide-gray-200 dark:divide-gray-700">
              <thead className="bg-gray-50 dark:bg-gray-900/50 text-xs uppercase text-gray-500 dark:text-gray-400">
                <tr>
                  <th className="px-4 py-3 text-left">Date</th>
                  <th className="px-4 py-3 text-left">Investor</th>
                  <th className="px-4 py-3 text-left">Received in</th>
                  <th className="px-4 py-3 text-left">Notes</th>
                  <th className="px-4 py-3 text-right">Amount</th>
                  <th className="px-4 py-3" />
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-700 text-gray-700 dark:text-gray-300">
                {visible.length === 0 && (
                  <tr><td colSpan={6} className="px-4 py-8 text-center text-gray-500">{investments.length ? "No records match." : "No investments recorded yet."}</td></tr>
                )}
                {visible.map((i) => (
                  <tr key={i.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/50" data-record={i.investor_name}>
                    <td className="px-4 py-3 whitespace-nowrap">{formatDate(i.investment_date)}</td>
                    <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">{i.investor_name}</td>
                    <td className="px-4 py-3 whitespace-nowrap"><ModeBadge mode={i.payment_mode} /> <span className="text-xs text-gray-500">{accountName(i.account_id)}</span></td>
                    <td className="px-4 py-3 max-w-xs truncate">{i.notes || "—"}{i.reference ? <span className="text-xs text-gray-400"> · {i.reference}</span> : null}</td>
                    <td className="px-4 py-3 text-right font-semibold whitespace-nowrap text-emerald-600">{formatCurrency(i.amount)}</td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <button onClick={() => setViewing(i)} className="text-gray-600 hover:text-gray-900 dark:text-gray-300 mr-3" title="View"><Eye className="w-4 h-4" /></button>
                      <button onClick={() => openEdit(i)} className="text-indigo-600 hover:text-indigo-900" title="Edit"><Pencil className="w-4 h-4" /></button>
                    </td>
                  </tr>
                ))}
              </tbody>
              {visible.length > 0 && (
                <tfoot className="bg-gray-50 dark:bg-gray-900/50 font-semibold text-gray-900 dark:text-white">
                  <tr>
                    <td className="px-4 py-2" colSpan={4}>{visible.length === investments.length ? "Total" : `Total of ${visible.length} shown`}</td>
                    <td className="px-4 py-2 text-right whitespace-nowrap">{formatCurrency(visibleTotal)}</td>
                    <td />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>

          <div className={cn(cardClass, "overflow-x-auto")} data-spending>
            <div className="px-4 pt-4 pb-2 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <h3 className="font-semibold text-gray-900 dark:text-white">Where the money went</h3>
              <select value={spendFilter} onChange={(e) => setSpendFilter(e.target.value as typeof spendFilter)} className={cn(inputClass, "sm:w-56")} aria-label="Spending type">
                <option value="all">All spending and refunds</option>
                <option value="supplier_payment">Supplier payments</option>
                <option value="expense">Expenses</option>
                <option value="salary">Salaries</option>
                <option value="supplier_refund">Refunds from suppliers</option>
              </select>
            </div>
            <table className="min-w-full text-sm divide-y divide-gray-200 dark:divide-gray-700">
              <thead className="bg-gray-50 dark:bg-gray-900/50 text-xs uppercase text-gray-500 dark:text-gray-400">
                <tr>
                  <th className="px-4 py-3 text-left">Date</th>
                  <th className="px-4 py-3 text-left">Type</th>
                  <th className="px-4 py-3 text-left">Details</th>
                  <th className="px-4 py-3 text-left">Paid from</th>
                  <th className="px-4 py-3 text-right">Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-700 text-gray-700 dark:text-gray-300">
                {spendingShown.length === 0 && (
                  <tr><td colSpan={5} className="px-4 py-8 text-center text-gray-500">Nothing paid out yet.</td></tr>
                )}
                {(showAllSpending ? spendingShown : spendingShown.slice(0, SPEND_PAGE)).map((r) => (
                  <tr key={`${r.source}-${r.source_id}`} data-spend={r.source}>
                    <td className="px-4 py-2 whitespace-nowrap">{formatDate(r.entry_date)}</td>
                    <td className="px-4 py-2 whitespace-nowrap">{SPEND_LABEL[r.source] ?? r.source}</td>
                    <td className="px-4 py-2">{r.party ? <span className="font-medium text-gray-900 dark:text-white">{r.party} · </span> : null}{r.description}</td>
                    <td className="px-4 py-2 whitespace-nowrap"><ModeBadge mode={r.mode} /> <span className="text-xs text-gray-500">{accountName(r.account_id)}</span></td>
                    <td className={cn("px-4 py-2 text-right font-semibold whitespace-nowrap", r.direction > 0 ? "text-emerald-600" : "text-red-600")}>
                      {r.direction > 0 ? "+ " : "− "}{formatCurrency(r.amount)}
                    </td>
                  </tr>
                ))}
              </tbody>
              {spendingShown.length > 0 && (
                <tfoot className="bg-gray-50 dark:bg-gray-900/50 font-semibold text-gray-900 dark:text-white">
                  <tr>
                    <td className="px-4 py-2" colSpan={4}>
                      Net spent{spendFilter !== "all" ? ` (${SPEND_LABEL[spendFilter]})` : ""} · {spendingShown.length} record{spendingShown.length === 1 ? "" : "s"}
                      {spendingShown.length > SPEND_PAGE && (
                        <button onClick={() => setShowAllSpending(!showAllSpending)} className="ml-3 text-xs font-medium text-indigo-600 hover:underline">
                          {showAllSpending ? `Show latest ${SPEND_PAGE}` : `Show all ${spendingShown.length}`}
                        </button>
                      )}
                    </td>
                    <td className="px-4 py-2 text-right whitespace-nowrap" data-net-spent>
                      {formatCurrency(round2(spendingShown.reduce((s, r) => s - r.direction * r.amount, 0)))}
                    </td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </>
      )}

      {viewing && (
        <Modal title="Investment" onClose={() => setViewing(null)}>
          <dl className="grid grid-cols-3 gap-x-3 gap-y-2 text-sm" data-view>
            <dt className="text-gray-500">Investor</dt><dd className="col-span-2 font-medium text-gray-900 dark:text-white">{viewing.investor_name}</dd>
            <dt className="text-gray-500">Amount</dt><dd className="col-span-2 font-semibold text-emerald-600">{formatCurrency(viewing.amount)}</dd>
            <dt className="text-gray-500">Date</dt><dd className="col-span-2">{formatDate(viewing.investment_date)}</dd>
            <dt className="text-gray-500">Received in</dt><dd className="col-span-2">{modeLabel(viewing.payment_mode)} · {accountName(viewing.account_id)}</dd>
            <dt className="text-gray-500">Reference</dt><dd className="col-span-2">{viewing.reference || "—"}</dd>
            <dt className="text-gray-500">Notes</dt><dd className="col-span-2 whitespace-pre-wrap">{viewing.notes || "—"}</dd>
            <dt className="text-gray-500">Recorded</dt><dd className="col-span-2">{reportDateTime(new Date(viewing.created_at))}</dd>
            {viewing.updated_at && viewing.updated_at !== viewing.created_at && (
              <><dt className="text-gray-500">Last edited</dt><dd className="col-span-2">{reportDateTime(new Date(viewing.updated_at))}</dd></>
            )}
          </dl>
          <p className="mt-3 text-xs text-gray-500">Amount changes are listed on the Change History page.</p>
          <div className="flex justify-end gap-2 pt-4">
            <button type="button" onClick={() => setViewing(null)} className={secondaryButton}>Close</button>
            <button type="button" onClick={() => openEdit(viewing)} className={primaryButton}><Pencil className="w-4 h-4" /> Edit</button>
          </div>
        </Modal>
      )}

      {form && (
        <Modal title={editing ? "Edit investment" : "Add investment"} onClose={() => { setForm(null); setEditing(null); }}>
          <form onSubmit={save} className="space-y-4">
            <ErrorBanner message={formError} />
            <Field label="Investor name">
              <input list="investor-names" required value={form.investor_name} onChange={(e) => setForm({ ...form, investor_name: e.target.value })} className={inputClass} placeholder="e.g. Rahul Menon" aria-label="Investor name" />
              <datalist id="investor-names">
                {investorNames.map((n) => <option key={n} value={n} />)}
              </datalist>
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Date">
                <input type="date" required value={form.investment_date} onChange={(e) => setForm({ ...form, investment_date: e.target.value })} className={inputClass} aria-label="Investment date" />
              </Field>
              <Field label="Amount (₹)">
                <input type="number" min="0.01" step="0.01" required value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} className={inputClass} aria-label="Investment amount" />
              </Field>
            </div>
            <Field label="Received by">
              <ModeSelect value={form.payment_mode} onChange={(m) => setForm({ ...form, payment_mode: m, account_id: initialAccountId(accounts, m) })} />
            </Field>
            <Field label="Into account">
              <AccountSelect accounts={accounts} mode={form.payment_mode} value={form.account_id} onChange={(id) => setForm({ ...form, account_id: id })} />
            </Field>
            <Field label="Reference (UPI ref / cheque no.) – optional">
              <input value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} className={inputClass} aria-label="Reference" />
            </Field>
            <Field label="Notes – optional">
              <textarea rows={2} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} className={inputClass} aria-label="Notes" />
            </Field>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => { setForm(null); setEditing(null); }} className={secondaryButton}>Cancel</button>
              <button type="submit" disabled={isSaving || accountsFor(accounts, form.payment_mode).length === 0} className={primaryButton}>
                {isSaving && <Loader2 className="w-4 h-4 animate-spin" />} Save
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
