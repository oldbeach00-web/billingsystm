"use client";

import { useEffect, useState } from "react";
import { ArrowRight, History, Loader2 } from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { APP_TIME_ZONE, round2, toPaise } from "@/lib/billing";
import { db } from "@/lib/db";
import { fdb, initialAccountId, modeLabel, type FinanceAccount, type PaymentMode } from "@/lib/finance";
import {
  AccountSelect,
  ErrorBanner,
  Field,
  Modal,
  ModeSelect,
  accountProblem,
  inputClass,
  primaryButton,
  secondaryButton,
} from "@/components/finance/ui";

export type PaymentKind = "supplier_payment" | "customer_payment" | "salary_payment";

export interface EditablePayment {
  kind: PaymentKind;
  id: string;
  amount: number;
  mode: PaymentMode;
  account_id: string | null;
  /** shown under the title, e.g. "On account · M/S.K.P.ASSAN · 11 Dec 2026" */
  label: string;
  /** largest amount this payment may become (bill / invoice limit), if any */
  maxAmount?: number;
}

interface ChangeLogRow {
  id: string;
  old_values: { amount?: number; mode?: string; method?: string; account?: string };
  new_values: { amount?: number; mode?: string; method?: string; account?: string };
  note: string | null;
  changed_at: string;
}

const methodToMode = (m?: string): string => (m === "bank_transfer" ? "bank" : m ?? "");
const describe = (v: ChangeLogRow["old_values"]) =>
  `${formatCurrency(Number(v.amount ?? 0))} · ${modeLabel(methodToMode(v.mode ?? v.method))}${v.account ? ` (${v.account})` : ""}`;

/**
 * Corrects a payment in place: shows the old amount and mode, takes the
 * corrected ones, shows old → new for confirmation, then calls the matching
 * correct_*_payment() function. The previous values go to payment history.
 */
export function EditPaymentModal({
  payment,
  accounts,
  onClose,
  onSaved,
}: {
  payment: EditablePayment;
  accounts: FinanceAccount[];
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const [amount, setAmount] = useState(String(payment.amount));
  const [mode, setMode] = useState<PaymentMode>(payment.mode);
  const [accountId, setAccountId] = useState(payment.account_id ?? "");
  const [note, setNote] = useState("");
  const [step, setStep] = useState<"edit" | "confirm">("edit");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [history, setHistory] = useState<ChangeLogRow[]>([]);

  // Customer payments land in the default account of their mode, so only the
  // method is chosen; supplier and salary payments name their account.
  const picksAccount = payment.kind !== "customer_payment";

  useEffect(() => {
    let cancelled = false;
    fdb("payment_change_log")
      .select("id, old_values, new_values, note, changed_at")
      .eq("entity_id", payment.id)
      .order("changed_at", { ascending: false })
      .then(({ data }: { data: ChangeLogRow[] | null }) => {
        if (!cancelled) setHistory(data ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, [payment.id]);

  const newAmount = round2(parseFloat(amount));
  const oldAccount = accounts.find((a) => a.id === payment.account_id)?.name;
  const newAccount = accounts.find((a) => a.id === accountId)?.name;
  const unchanged =
    toPaise(newAmount) === toPaise(payment.amount) && mode === payment.mode && (!picksAccount || accountId === (payment.account_id ?? ""));

  const review = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!(newAmount > 0)) return setError("Enter an amount greater than 0.");
    if (payment.maxAmount !== undefined && toPaise(newAmount) > toPaise(payment.maxAmount))
      return setError(`This payment can be at most ${formatCurrency(payment.maxAmount)} (the rest of its bill/invoice is already paid).`);
    if (picksAccount) {
      const p = accountProblem(accounts, mode, accountId);
      if (p) return setError(p);
    }
    if (unchanged) return setError("Nothing to change: the amount and mode are the same.");
    setStep("confirm");
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    const fn = `correct_${payment.kind}`;
    const args =
      payment.kind === "customer_payment"
        ? { p_payment_id: payment.id, p_amount: newAmount, p_payment_method: mode === "bank" ? "bank_transfer" : mode, p_note: note.trim() || null }
        : { p_payment_id: payment.id, p_amount: newAmount, p_payment_mode: mode, p_account_id: accountId, p_note: note.trim() || null };
    const { error: err } = await db.rpc(fn, args);
    setSaving(false);
    if (err) {
      const e = err as { code?: string; message?: string };
      setStep("edit");
      setError(
        e.code === "PGRST202"
          ? "The database is missing the payment correction functions. Run supabase/migrations/20261212000000_payment_corrections.sql first."
          : e.message || "Could not save the correction."
      );
      return;
    }
    await onSaved();
    onClose();
  };

  const diff = round2(newAmount - payment.amount);

  return (
    <Modal title="Edit payment" onClose={onClose}>
      <div className="space-y-4" data-edit-payment>
        <p className="text-sm text-gray-500 dark:text-gray-400">{payment.label}</p>
        <ErrorBanner message={error} />

        {step === "edit" ? (
          <form onSubmit={review} className="space-y-4">
            <div className="rounded-lg bg-gray-50 dark:bg-gray-900/40 border border-gray-200 dark:border-gray-700 p-3 text-sm">
              <span className="text-gray-500">Current: </span>
              <b className="text-gray-900 dark:text-white">{formatCurrency(payment.amount)}</b> · {modeLabel(payment.mode)}
              {picksAccount && oldAccount ? ` (${oldAccount})` : ""}
            </div>
            <Field label="Correct amount (₹)">
              <input
                type="number"
                min="0.01"
                step="0.01"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                onFocus={(e) => e.target.select()}
                className={cn(inputClass, "text-right text-lg font-semibold")}
                aria-label="Correct amount"
                autoFocus
              />
            </Field>
            {payment.maxAmount !== undefined && (
              <p className="text-xs text-gray-500 -mt-2">At most {formatCurrency(payment.maxAmount)} for this bill/invoice.</p>
            )}
            <Field label="Paid by">
              <ModeSelect value={mode} onChange={(m) => { setMode(m); if (picksAccount) setAccountId(m === payment.mode ? payment.account_id ?? "" : initialAccountId(accounts, m)); }} />
            </Field>
            {picksAccount ? (
              <Field label={`${modeLabel(mode)} account`}>
                <AccountSelect accounts={accounts} mode={mode} value={accountId} onChange={setAccountId} />
              </Field>
            ) : (
              <p className="text-xs text-gray-500">The money goes to the default {modeLabel(mode)} account that applied when this payment was recorded.</p>
            )}
            <Field label="Note (optional)">
              <input value={note} onChange={(e) => setNote(e.target.value)} className={inputClass} placeholder="e.g. typed an extra 0" aria-label="Note" />
            </Field>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={onClose} className={secondaryButton}>Cancel</button>
              <button type="submit" className={primaryButton}>Review change</button>
            </div>
          </form>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 text-center" data-confirm>
              <div className="rounded-lg border border-gray-200 dark:border-gray-700 p-3">
                <p className="text-xs uppercase text-gray-500">Old</p>
                <p className="text-lg font-semibold text-gray-500 line-through">{formatCurrency(payment.amount)}</p>
                <p className="text-xs text-gray-500">{modeLabel(payment.mode)}{picksAccount && oldAccount ? ` · ${oldAccount}` : ""}</p>
              </div>
              <ArrowRight className="w-5 h-5 text-gray-400" />
              <div className="rounded-lg border-2 border-indigo-500 p-3">
                <p className="text-xs uppercase text-indigo-600">Corrected</p>
                <p className="text-lg font-bold text-gray-900 dark:text-white">{formatCurrency(newAmount)}</p>
                <p className="text-xs text-gray-500">{modeLabel(mode)}{picksAccount && newAccount ? ` · ${newAccount}` : ""}</p>
              </div>
            </div>
            <ul className="text-sm text-gray-600 dark:text-gray-300 list-disc pl-5 space-y-1">
              {diff !== 0 && (
                <li>
                  {payment.kind === "customer_payment" ? "Money received" : "Money paid out"} {diff > 0 ? "goes up" : "goes down"} by {formatCurrency(Math.abs(diff))}.
                </li>
              )}
              {mode !== payment.mode && <li>{formatCurrency(newAmount)} moves from {modeLabel(payment.mode)} to {modeLabel(mode)}.</li>}
              <li>
                {payment.kind === "supplier_payment" && "The supplier's balance and account balances are recalculated."}
                {payment.kind === "customer_payment" && "The invoice's paid and due amounts and account balances are recalculated."}
                {payment.kind === "salary_payment" && "Account balances and salary totals are recalculated."}
              </li>
              <li>The same payment is corrected (no new payment); the old values are kept in its history.</li>
            </ul>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setStep("edit")} className={secondaryButton} disabled={saving}>Back</button>
              <button type="button" onClick={save} className={primaryButton} disabled={saving}>
                {saving && <Loader2 className="w-4 h-4 animate-spin" />} Confirm correction
              </button>
            </div>
          </div>
        )}

        {history.length > 0 && (
          <div className="border-t border-gray-200 dark:border-gray-700 pt-3">
            <p className="text-xs font-semibold uppercase text-gray-500 flex items-center gap-1 mb-1"><History className="w-3.5 h-3.5" /> Earlier corrections</p>
            <ul className="text-xs text-gray-600 dark:text-gray-300 space-y-1">
              {history.map((h) => (
                <li key={h.id}>
                  {formatDate(h.changed_at)}, {new Date(h.changed_at).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: APP_TIME_ZONE })}: {describe(h.old_values)} → {describe(h.new_values)}
                  {h.note ? ` — ${h.note}` : ""}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
}
