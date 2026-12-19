"use client";

import { useState, useEffect, useCallback } from "react";
import { db, fetchAllRows } from "@/lib/db";
import type { Payment, Invoice, Customer } from "@/types/database";
import {
  CreditCard,
  Plus,
  Loader2,
  AlertCircle,
  CheckCircle,
  X,
  Pencil,
} from "lucide-react";
import { ModeBadge } from "@/components/finance/ui";
import { EditPaymentModal, type EditablePayment } from "@/components/finance/EditPaymentModal";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import {
  computePaymentStatus,
  localDateString,
  round2,
  toPaise,
} from "@/lib/billing";

/** Payment methods shown as Cash / UPI / Bank (card, cheque, transfer → Bank) */
const paymentMode = (method: string): "cash" | "upi" | "bank" =>
  method === "cash" ? "cash" : method === "upi" ? "upi" : "bank";

type PaymentWithInvoice = Payment & {
  invoice?: Invoice & { customer?: Customer };
};

type InvoiceWithCustomer = Invoice & {
  customer?: Customer;
};

type FetchDataResult = {
  payments: PaymentWithInvoice[];
  unpaidInvoices: InvoiceWithCustomer[];
  error: string | null;
};

export default function PaymentsPage() {
  const [payments, setPayments] = useState<PaymentWithInvoice[]>([]);
  const [unpaidInvoices, setUnpaidInvoices] = useState<InvoiceWithCustomer[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [selectedInvoice, setSelectedInvoice] =
    useState<InvoiceWithCustomer | null>(null);
  const [paidAmountInput, setPaidAmountInput] = useState("");
  const [paymentMethod, setPaymentMethod] = useState<"cash" | "upi">("cash");
  const [paymentNotes, setPaymentNotes] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [editPayment, setEditPayment] = useState<EditablePayment | null>(null);

  const fetchData = useCallback(async (): Promise<FetchDataResult> => {
    // Every payment, not only the latest 500
    const { data: pymts, error: pErr } = await fetchAllRows(() =>
      db
        .from("payments")
        .select("*, invoice:invoices(*, customer:customers(*))")
        .order("created_at", { ascending: false })
        .order("id")
    );

    // Every open invoice, so older ones can still be picked for a payment
    const { data: invs, error: iErr } = await fetchAllRows(() =>
      db
        .from("invoices")
        .select("*, customer:customers(*)")
        .gt("amount_due", 0)
        .not("status", "in", "(draft,cancelled)")
        .order("created_at", { ascending: false })
        .order("id")
    );

    if (pErr) {
      return {
        payments: [],
        unpaidInvoices: [],
        error: pErr.message,
      };
    }

    const mappedPymts: PaymentWithInvoice[] =
      (
        pymts as Array<
          Payment & {
            invoice?:
              | (Invoice & {
                  customer?: Customer | Customer[];
                })
              | (Invoice & {
                  customer?: Customer | Customer[];
                })[];
          }
        >
      )?.map((p) => {
        const invoice = Array.isArray(p.invoice)
          ? p.invoice[0]
          : p.invoice;

        return {
          ...p,
          invoice: invoice
            ? {
                ...invoice,
                customer: Array.isArray(invoice.customer)
                  ? invoice.customer[0]
                  : invoice.customer,
              }
            : undefined,
        };
      }) || [];

    if (iErr) {
      return {
        payments: mappedPymts,
        unpaidInvoices: [],
        error: iErr.message,
      };
    }

    const mappedInvs: InvoiceWithCustomer[] =
      (
        invs as Array<
          Invoice & {
            customer?: Customer | Customer[];
          }
        >
      )?.map((inv) => ({
        ...inv,
        customer: Array.isArray(inv.customer)
          ? inv.customer[0]
          : inv.customer,
      })) || [];

    return {
      payments: mappedPymts,
      unpaidInvoices: mappedInvs,
      error: null,
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    const loadData = async () => {
      const result = await fetchData();

      if (cancelled) return;

      setPayments(result.payments);
      setUnpaidInvoices(result.unpaidInvoices);
      setError(result.error);
      setIsLoading(false);
    };

    void loadData();

    return () => {
      cancelled = true;
    };
  }, [fetchData]);

  const refreshData = async () => {
    const result = await fetchData();

    setPayments(result.payments);
    setUnpaidInvoices(result.unpaidInvoices);
    setError(result.error);
    setIsLoading(false);
  };

  const handleOpenModal = (invoice?: InvoiceWithCustomer) => {
    setSelectedInvoice(invoice || null);
    setPaidAmountInput(invoice ? invoice.amount_due.toString() : "");
    setPaymentMethod("cash");
    setPaymentNotes("");
    setModalError(null);
    setIsModalOpen(true);
  };

  const handleInvoiceSelect = (invId: string) => {
    const inv = unpaidInvoices.find((i) => i.id === invId) || null;
    setSelectedInvoice(inv);

    if (inv) {
      setPaidAmountInput(inv.amount_due.toString());
    } else {
      setPaidAmountInput("");
    }
  };

  const currentTotal = selectedInvoice
    ? Number(selectedInvoice.total_amount)
    : 0;
  const currentPaid = selectedInvoice
    ? Number(selectedInvoice.amount_paid)
    : 0;
  const currentBalance = selectedInvoice
    ? Number(selectedInvoice.amount_due)
    : 0;

  const enteredPaidAmount = round2(parseFloat(paidAmountInput) || 0);
  const isPaidExceedingBalance =
    toPaise(enteredPaidAmount) > toPaise(currentBalance);
  const newTotalPaid = round2(currentPaid + enteredPaidAmount);
  const newBalanceAmount = round2(Math.max(0, currentTotal - newTotalPaid));

  const computedNewStatus = computePaymentStatus(currentTotal, newTotalPaid);

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!selectedInvoice) {
      setModalError("Please select an invoice.");
      return;
    }

    if (enteredPaidAmount <= 0) {
      setModalError("Please enter a valid paid amount greater than 0.");
      return;
    }

    if (isPaidExceedingBalance) {
      setModalError(
        `Paid Amount cannot exceed Current Balance (${formatCurrency(
          currentBalance
        )}).`
      );
      return;
    }

    setIsSaving(true);
    setModalError(null);

    try {
      // record_payment() locks the invoice row, re-checks the balance and
      // updates the payment and invoice together, so concurrent payments
      // can't overwrite each other.
      const { error: rpcErr } = await db.rpc("record_payment", {
        p_invoice_id: selectedInvoice.id,
        p_amount: enteredPaidAmount,
        p_payment_method: paymentMethod,
        p_payment_date: localDateString(),
        p_notes: paymentNotes || null,
      });

      if (rpcErr) {
        const rpcError = rpcErr as { code?: string; message?: string };
        throw new Error(
          rpcError.code === "PGRST202"
            ? "The database is missing the record_payment function. Apply the migration in supabase/migrations first."
            : rpcError.message || "Error saving payment."
        );
      }

      setIsModalOpen(false);
      await refreshData();
    } catch (err) {
      setModalError(
        err instanceof Error ? err.message : "Unknown error"
      );
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-gray-900 dark:text-white">
            Payments
          </h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            Record manual payments and track invoice balances
          </p>
        </div>

        <button
          onClick={() => handleOpenModal()}
          className="flex items-center justify-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 transition-colors"
        >
          <Plus className="w-4 h-4" />
          Record Payment
        </button>
      </div>

      {error && (
        <div className="p-4 bg-red-50 text-red-700 border border-red-200 rounded-lg flex items-center gap-2">
          <AlertCircle className="w-5 h-5 flex-shrink-0" />
          {error}
        </div>
      )}

      {isLoading ? (
        <div className="flex justify-center py-12">
          <Loader2 className="w-8 h-8 animate-spin text-indigo-600" />
        </div>
      ) : payments.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-24 bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700">
          <CreditCard className="w-12 h-12 text-gray-300 dark:text-gray-600 mb-4" />
          <h3 className="text-base font-medium text-gray-900 dark:text-white mb-1">
            No payments recorded
          </h3>
          <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">
            Record payments against invoices to update balances.
          </p>
          <button
            onClick={() => handleOpenModal()}
            className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 transition-colors"
          >
            <Plus className="w-4 h-4" />
            Record Payment
          </button>
        </div>
      ) : (
        <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden overflow-x-auto">
          <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
            <thead className="bg-gray-50 dark:bg-gray-900/50">
              <tr>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                  Date
                </th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                  Invoice #
                </th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                  Customer
                </th>
                <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                  Amount Paid
                </th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                  Method
                </th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                  Notes
                </th>
                <th className="px-6 py-3" />
              </tr>
            </thead>

            <tbody className="bg-white dark:bg-gray-800 divide-y divide-gray-200 dark:divide-gray-700">
              {payments.map((p) => (
                <tr
                  key={p.id}
                  className="hover:bg-gray-50 dark:hover:bg-gray-700/50"
                >
                  <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                    {formatDate(p.payment_date)}
                  </td>

                  <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-indigo-600 dark:text-indigo-400">
                    {p.invoice?.invoice_number || "—"}
                  </td>

                  <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-900 dark:text-white">
                    {p.invoice?.customer?.name || "—"}
                  </td>

                  <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-bold text-emerald-600 dark:text-emerald-400">
                    {formatCurrency(Number(p.amount))}
                  </td>

                  <td className="px-6 py-4 whitespace-nowrap text-sm">
                    <ModeBadge mode={paymentMode(p.payment_method)} />
                    {p.status === "refunded" && <span className="ml-2 text-xs text-gray-500">refunded</span>}
                  </td>

                  <td className="px-6 py-4 text-sm text-gray-500 dark:text-gray-400 max-w-xs truncate">
                    {p.notes || "—"}
                  </td>

                  <td className="px-6 py-4 text-right">
                    {p.status === "completed" && p.invoice && !["draft", "cancelled"].includes(p.invoice.status) && (
                      <button
                        onClick={() => {
                          const inv = p.invoice!;
                          setEditPayment({
                            kind: "customer_payment",
                            id: p.id,
                            amount: Number(p.amount),
                            mode: paymentMode(p.payment_method),
                            account_id: null,
                            label: `Invoice ${inv.invoice_number} · ${inv.customer?.name || "—"} · ${formatDate(p.payment_date)}`,
                            // an invoice can't be paid beyond its total
                            maxAmount: round2(Number(inv.total_amount) - (Number(inv.amount_paid) - Number(p.amount))),
                          });
                        }}
                        className="text-indigo-600 hover:text-indigo-900"
                        title="Edit payment (correct amount or method)"
                      >
                        <Pencil className="w-4 h-4" />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-xl w-full max-w-md p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-bold text-gray-900 dark:text-white">
                Record Payment
              </h3>

              <button
                onClick={() => setIsModalOpen(false)}
                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {modalError && (
              <div className="mb-4 p-3 bg-red-50 text-red-700 border border-red-200 rounded-lg text-sm flex items-center gap-2">
                <AlertCircle className="w-4 h-4 flex-shrink-0" />
                {modalError}
              </div>
            )}

            <form onSubmit={handleRecordPayment} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Select Invoice *
                </label>

                <select
                  required
                  value={selectedInvoice?.id || ""}
                  onChange={(e) => handleInvoiceSelect(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  <option value="">-- Choose Invoice with Balance --</option>

                  {unpaidInvoices.map((inv) => (
                    <option key={inv.id} value={inv.id}>
                      {inv.invoice_number} -{" "}
                      {inv.customer?.name || "Customer"} (Balance:{" "}
                      {formatCurrency(inv.amount_due)})
                    </option>
                  ))}
                </select>
              </div>

              {selectedInvoice && (
                <div className="space-y-3 bg-gray-50 dark:bg-gray-900/50 p-3 rounded-lg border border-gray-200 dark:border-gray-700 text-xs">
                  <div className="flex justify-between">
                    <span className="text-gray-500 dark:text-gray-400">
                      Total Amount
                    </span>
                    <span className="font-semibold text-gray-900 dark:text-white">
                      {formatCurrency(currentTotal)}
                    </span>
                  </div>

                  <div className="flex justify-between">
                    <span className="text-gray-500 dark:text-gray-400">
                      Already Paid
                    </span>
                    <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                      {formatCurrency(currentPaid)}
                    </span>
                  </div>

                  <div className="flex justify-between border-t border-gray-200 dark:border-gray-700 pt-1 font-medium">
                    <span className="text-amber-900 dark:text-amber-400">
                      Current Balance
                    </span>
                    <span className="font-bold text-amber-900 dark:text-amber-400">
                      {formatCurrency(currentBalance)}
                    </span>
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Paid Amount (₹) *
                </label>

                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  max={currentBalance || undefined}
                  required
                  value={paidAmountInput}
                  onChange={(e) => setPaidAmountInput(e.target.value)}
                  className={cn(
                    "w-full px-3 py-2 text-base font-semibold text-right border rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2",
                    isPaidExceedingBalance
                      ? "border-red-500 focus:ring-red-500 text-red-600"
                      : "border-gray-300 dark:border-gray-600 focus:ring-indigo-500 text-emerald-600 dark:text-emerald-400"
                  )}
                  placeholder="0.00"
                />

                {isPaidExceedingBalance && (
                  <p className="text-xs text-red-600 dark:text-red-400 mt-1 font-medium">
                    Paid Amount cannot exceed Current Balance (
                    {formatCurrency(currentBalance)})
                  </p>
                )}
              </div>

              {selectedInvoice && (
                <div className="p-3 bg-indigo-50 dark:bg-indigo-900/20 rounded-lg space-y-1 text-xs">
                  <div className="flex justify-between text-indigo-900 dark:text-indigo-300">
                    <span>New Balance After Payment</span>
                    <span className="font-bold">
                      {formatCurrency(newBalanceAmount)}
                    </span>
                  </div>

                  <div className="flex justify-between items-center text-indigo-900 dark:text-indigo-300 pt-1">
                    <span>Resulting Status</span>

                    <span
                      className={cn(
                        "px-2 py-0.5 rounded text-[10px] font-bold uppercase",
                        computedNewStatus === "paid" &&
                          "bg-emerald-100 text-emerald-800",
                        computedNewStatus === "partially_paid" &&
                          "bg-amber-100 text-amber-800"
                      )}
                    >
                      {computedNewStatus === "paid"
                        ? "PAID"
                        : "PARTIALLY PAID"}
                    </span>
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-2">
                  Payment Method *
                </label>

                <div className="flex gap-4">
                  <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300 cursor-pointer">
                    <input
                      type="radio"
                      name="pay_method"
                      value="cash"
                      checked={paymentMethod === "cash"}
                      onChange={(e) =>
                        setPaymentMethod(e.target.value as "cash" | "upi")
                      }
                      className="text-indigo-600 focus:ring-indigo-500"
                    />
                    Cash
                  </label>

                  <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300 cursor-pointer">
                    <input
                      type="radio"
                      name="pay_method"
                      value="upi"
                      checked={paymentMethod === "upi"}
                      onChange={(e) =>
                        setPaymentMethod(e.target.value as "cash" | "upi")
                      }
                      className="text-indigo-600 focus:ring-indigo-500"
                    />
                    UPI
                  </label>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Notes / Reference (Optional)
                </label>

                <input
                  type="text"
                  value={paymentNotes}
                  onChange={(e) => setPaymentNotes(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  placeholder="Optional reference notes"
                />
              </div>

              <div className="flex justify-end gap-3 pt-3 border-t border-gray-200 dark:border-gray-700">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors"
                >
                  Cancel
                </button>

                <button
                  type="submit"
                  disabled={
                    isSaving ||
                    !selectedInvoice ||
                    isPaidExceedingBalance ||
                    enteredPaidAmount <= 0
                  }
                  className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 transition-colors disabled:opacity-50"
                >
                  {isSaving ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <CheckCircle className="w-4 h-4" />
                  )}
                  Save Payment
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {editPayment && (
        <EditPaymentModal
          payment={editPayment}
          accounts={[]}
          onClose={() => setEditPayment(null)}
          onSaved={async () => {
            const result = await fetchData();
            setPayments(result.payments);
            setUnpaidInvoices(result.unpaidInvoices);
            setError(result.error);
          }}
        />
      )}
    </div>
  );
}