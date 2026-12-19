"use client";

import { useEffect, useState } from "react";
import { ArrowRight, Loader2 } from "lucide-react";
import { cn, formatCurrency } from "@/lib/utils";
import { GstRateInput } from "@/components/GstRateInput";
import { computeLineAmounts, round2, toPaise, type DiscountType, type SupplyType } from "@/lib/billing";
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

/**
 * Corrects item prices on a confirmed sales invoice or a purchase invoice.
 * Shows each line's previous price next to the corrected one, previews the
 * new totals, GST and balance, asks once to confirm, then calls
 * correct_invoice_prices() / correct_purchase_invoice_prices().
 */

interface Line {
  id: string;
  description: string;
  quantity: number;
  unit: string | null;
  price: number;
  /** % line discount, or ₹ when dtype is "amount" */
  dtype: DiscountType;
  disc: number;
  /** this line's ₹ share of the overall discount (kept when it is a ₹ discount) */
  share: number;
  rate: number;
  total: number;
}

interface Edit {
  price: string;
  disc: string;
  rate: number;
}

export function CorrectPricesModal({
  kind,
  docId,
  docLabel,
  accounts = [],
  onClose,
  onSaved,
}: {
  kind: "sales" | "purchase";
  docId: string;
  docLabel: string;
  accounts?: FinanceAccount[];
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  // overall: "percent" → each corrected line gets pct of its value;
  // "amount" → each corrected line keeps its ₹ share (as the database does)
  const [doc, setDoc] = useState<{ total: number; tax: number; paid: number; supply: SupplyType; pct: number; overall: DiscountType; inclusive?: boolean } | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  const [refundMode, setRefundMode] = useState<PaymentMode>("cash");
  const [refundAccount, setRefundAccount] = useState(() => initialAccountId(accounts, "cash"));
  const [note, setNote] = useState("");
  const [step, setStep] = useState<"edit" | "confirm">("edit");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (kind === "sales") {
        const [{ data: inv, error: e1 }, { data: items, error: e2 }] = await Promise.all([
          db.from("invoices").select("total_amount, tax_amount, amount_paid, supply_type, subtotal, discount_amount, overall_discount_type, overall_discount_value, prices_include_gst").eq("id", docId).single(),
          db.from("invoice_items").select("id, description, quantity, unit_price, discount_type, discount_percentage, discount_amount, tax_rate, tax_amount, total_amount, product:products(unit_of_measure)").eq("invoice_id", docId).order("line_no", { ascending: true, nullsFirst: true }).order("created_at").order("id"),
        ]);
        if (cancelled) return;
        if (e1 || e2 || !inv) return setError((e1 || e2)?.message || "Could not load the invoice.");
        const i = inv as { total_amount: number; tax_amount: number; amount_paid: number; supply_type: string | null; subtotal: number; discount_amount: number; overall_discount_type: string | null; overall_discount_value: number | null; prices_include_gst: boolean | null };
        // bills from 2026-12-19 on: the price includes GST
        const inclusive = Boolean(i.prices_include_gst);
        const overall: DiscountType = i.overall_discount_type === "amount" ? "amount" : "percent";
        setDoc({
          total: Number(i.total_amount), tax: Number(i.tax_amount || 0), paid: Number(i.amount_paid),
          supply: i.supply_type === "inter" ? "inter" : "intra",
          overall,
          inclusive,
          // the % entered on the bill; older bills: worked out from the amounts
          pct:
            overall === "percent" && i.overall_discount_value !== null && i.overall_discount_value !== undefined
              ? Number(i.overall_discount_value)
              : Number(i.subtotal) > 0
              ? (Number(i.discount_amount || 0) / Number(i.subtotal)) * 100
              : 0,
        });
        setLines(
          (items as unknown as { id: string; description: string; quantity: number; unit_price: number; discount_type: string | null; discount_percentage: number; discount_amount: number; tax_rate: number; tax_amount: number; total_amount: number; product: { unit_of_measure: string } | null }[]).map((x) => {
            const dtype: DiscountType = x.discount_type === "amount" ? "amount" : "percent";
            const net = round2(round2(Number(x.quantity) * Number(x.unit_price)) - Number(x.discount_amount || 0));
            return {
              id: x.id, description: x.description, quantity: Number(x.quantity), unit: x.product?.unit_of_measure ?? null,
              price: Number(x.unit_price), dtype,
              disc: dtype === "amount" ? Number(x.discount_amount || 0) : Number(x.discount_percentage || 0),
              // the line's amount after the bill discount: its total when the
              // price includes GST, otherwise its total less GST
              share: round2(net - (inclusive ? Number(x.total_amount) : Number(x.total_amount) - Number(x.tax_amount || 0))),
              rate: Number(x.tax_rate || 0), total: Number(x.total_amount),
            };
          })
        );
      } else {
        const [{ data: bill, error: e1 }, { data: items, error: e2 }] = await Promise.all([
          fdb("supplier_bills").select("amount, tax_amount, amount_paid, supply_type, overall_discount_type, overall_discount_value").eq("id", docId).single(),
          fdb("purchase_invoice_items").select("id, description, quantity, unit, unit_cost, discount_type, discount_percentage, discount_amount, overall_discount_share, tax_rate, total_amount").eq("bill_id", docId).order("line_no"),
        ]);
        if (cancelled) return;
        if (e1 || e2 || !bill) return setError((e1 || e2)?.message || "Could not load the purchase invoice.");
        const overall: DiscountType = bill.overall_discount_type === "amount" ? "amount" : "percent";
        setDoc({
          total: Number(bill.amount), tax: Number(bill.tax_amount || 0), paid: Number(bill.amount_paid),
          supply: bill.supply_type === "inter" ? "inter" : "intra",
          overall,
          pct: overall === "percent" ? Number(bill.overall_discount_value || 0) : 0,
        });
        setLines(
          (items as { id: string; description: string; quantity: number; unit: string | null; unit_cost: number; discount_type: string | null; discount_percentage: number; discount_amount: number; overall_discount_share: number | null; tax_rate: number; total_amount: number }[]).map((x) => {
            const dtype: DiscountType = x.discount_type === "amount" ? "amount" : "percent";
            return {
              id: x.id, description: x.description, quantity: Number(x.quantity), unit: x.unit,
              price: Number(x.unit_cost), dtype,
              disc: dtype === "amount" ? Number(x.discount_amount || 0) : Number(x.discount_percentage || 0),
              share: Number(x.overall_discount_share || 0),
              rate: Number(x.tax_rate || 0), total: Number(x.total_amount),
            };
          })
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [kind, docId]);

  const edited = (l: Line): Edit => edits[l.id] ?? { price: String(l.price), disc: String(l.disc), rate: l.rate };
  const num = (v: string) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : NaN);
  const isChanged = (l: Line) => {
    const e = edited(l);
    return toPaise(num(e.price)) !== toPaise(l.price) || num(e.disc) !== l.disc || e.rate !== l.rate;
  };
  const newTotalFor = (l: Line) => {
    if (!doc || !isChanged(l)) return l.total;
    const e = edited(l);
    return computeLineAmounts(
      {
        quantity: l.quantity,
        unit_price: num(e.price),
        discount_type: l.dtype,
        discount_percentage: l.dtype === "percent" ? num(e.disc) : 0,
        discount_value: l.dtype === "amount" ? num(e.disc) : 0,
        tax_rate: e.rate,
      },
      doc.pct,
      doc.supply,
      doc.overall === "amount" ? l.share : undefined,
      Boolean(doc.inclusive)
    ).total_amount;
  };
  const changed = lines.filter(isChanged);
  const newTotal = round2(lines.reduce((s, l) => s + newTotalFor(l), 0));
  const excess = doc ? round2(Math.max(0, doc.paid - newTotal)) : 0;
  const newPaid = doc ? round2(doc.paid - excess) : 0;
  const newDue = round2(newTotal - newPaid);

  const review = () => {
    setError(null);
    if (changed.length === 0) return setError("Change at least one price.");
    for (const l of changed) {
      const e = edited(l);
      if (!(num(e.price) >= 0)) return setError(`Enter a valid price for "${l.description}".`);
      if (l.dtype === "amount") {
        const gross = round2(l.quantity * num(e.price));
        if (!(num(e.disc) >= 0) || toPaise(num(e.disc)) > toPaise(gross))
          return setError(`The ₹ discount for "${l.description}" must be between ₹0 and the line amount (${formatCurrency(gross)}).`);
      } else if (!(num(e.disc) >= 0 && num(e.disc) <= 100)) return setError(`Discount for "${l.description}" must be 0–100%.`);
    }
    // a sales bill may come to ₹0, as a new bill can; a purchase bill must stay above ₹0
    if (kind === "sales" ? !(newTotal >= 0) : !(newTotal > 0))
      return setError(kind === "sales" ? "The corrected total can't be below ₹0." : "The corrected total must be more than ₹0.");
    if (excess > 0 && kind === "purchase") {
      const p = accountProblem(accounts, refundMode, refundAccount);
      if (p) return setError(p);
    }
    setStep("confirm");
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    const payload = changed.map((l) => {
      const e = edited(l);
      const disc = l.dtype === "amount" ? { discount_amount: round2(num(e.disc)) } : { discount_percentage: num(e.disc) };
      return kind === "sales"
        ? { item_id: l.id, unit_price: round2(num(e.price)), ...disc }
        : { item_id: l.id, unit_cost: round2(num(e.price)), ...disc, tax_rate: e.rate };
    });
    const { error: err } =
      kind === "sales"
        ? await db.rpc("correct_invoice_prices", {
            p_invoice_id: docId,
            p_lines: payload,
            p_refund_method: excess > 0 ? (refundMode === "bank" ? "bank_transfer" : refundMode) : null,
            p_note: note.trim() || null,
          })
        : await db.rpc("correct_purchase_invoice_prices", {
            p_bill_id: docId,
            p_lines: payload,
            p_refund: excess > 0 ? { mode: refundMode, account_id: refundAccount } : null,
            p_note: note.trim() || null,
          });
    setSaving(false);
    if (err) {
      const e = err as { code?: string; message?: string };
      setStep("edit");
      setError(e.code === "PGRST202" ? "The database is missing the price correction functions. Run supabase/migrations/20261213000000_price_corrections.sql first." : e.message || "Could not save the correction.");
      return;
    }
    await onSaved();
    onClose();
  };

  return (
    <Modal title="Correct prices" onClose={onClose}>
      <div className="space-y-4" data-correct-prices>
        <p className="text-sm text-gray-500 dark:text-gray-400">{docLabel}</p>
        <ErrorBanner message={error} />
        {!doc ? (
          <p className="text-sm text-gray-500">Loading…</p>
        ) : step === "edit" ? (
          <>
            <div className="space-y-3 max-h-[45vh] overflow-y-auto pr-1">
              {lines.map((l) => {
                const e = edited(l);
                const ch = isChanged(l);
                return (
                  <div key={l.id} className={cn("rounded-lg border p-3", ch ? "border-indigo-400 bg-indigo-50/40 dark:bg-indigo-900/10" : "border-gray-200 dark:border-gray-700")} data-line={l.description}>
                    <div className="flex justify-between text-sm">
                      <span className="font-medium text-gray-900 dark:text-white">{l.description}</span>
                      <span className="text-gray-500">{l.quantity} {l.unit || ""}</span>
                    </div>
                    <p className="text-xs text-gray-500 mt-0.5">
                      Was {formatCurrency(l.price)}{l.disc ? (l.dtype === "amount" ? ` · ${formatCurrency(l.disc)} off` : ` · ${l.disc}% off`) : ""}{kind === "purchase" ? ` · GST ${l.rate}%` : ""} → line {formatCurrency(l.total)}
                    </p>
                    <div className={cn("grid gap-2 mt-2", kind === "purchase" ? "grid-cols-3" : "grid-cols-2")}>
                      <Field label={kind === "sales" ? "Price (₹)" : "Cost (₹)"}>
                        <input type="number" min="0" step="0.01" value={e.price} onChange={(ev) => setEdits({ ...edits, [l.id]: { ...e, price: ev.target.value } })} className={cn(inputClass, "text-right")} aria-label="Corrected price" />
                      </Field>
                      <Field label={l.dtype === "amount" ? "Disc ₹" : "Disc %"}>
                        <input type="number" min="0" max={l.dtype === "amount" ? undefined : 100} step="0.01" value={e.disc} onChange={(ev) => setEdits({ ...edits, [l.id]: { ...e, disc: ev.target.value } })} className={cn(inputClass, "text-right")} aria-label="Corrected discount" />
                      </Field>
                      {kind === "purchase" && (
                        <Field label="GST %">
                          <GstRateInput value={e.rate} onChange={(rate) => setEdits({ ...edits, [l.id]: { ...e, rate } })} className={inputClass} ariaLabel="Corrected GST" />
                        </Field>
                      )}
                    </div>
                    {ch && <p className="text-xs text-indigo-700 dark:text-indigo-300 mt-1">New line total {formatCurrency(newTotalFor(l))}</p>}
                  </div>
                );
              })}
            </div>

            <Summary doc={doc} newTotal={newTotal} newPaid={newPaid} newDue={newDue} excess={excess} kind={kind} />

            {excess > 0 && (
              <div className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-900/20 p-3 space-y-2 text-sm">
                <p className="text-amber-900 dark:text-amber-200">
                  {kind === "sales"
                    ? `The customer has paid ${formatCurrency(doc.paid)}, more than the corrected total. ${formatCurrency(excess)} will be recorded as refunded to them from:`
                    : `You paid ${formatCurrency(doc.paid)}, more than the corrected total. ${formatCurrency(excess)} will be recorded as refunded by the supplier into:`}
                </p>
                <ModeSelect value={refundMode} onChange={(m) => { setRefundMode(m); setRefundAccount(initialAccountId(accounts, m)); }} />
                {kind === "purchase" && <AccountSelect accounts={accounts} mode={refundMode} value={refundAccount} onChange={setRefundAccount} />}
              </div>
            )}

            <Field label="Note (optional)">
              <input value={note} onChange={(e) => setNote(e.target.value)} className={inputClass} placeholder="e.g. wrong rate entered" aria-label="Note" />
            </Field>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={onClose} className={secondaryButton}>Cancel</button>
              <button type="button" onClick={review} className={primaryButton}>Review change</button>
            </div>
          </>
        ) : (
          <div className="space-y-3" data-confirm>
            <ul className="text-sm space-y-1">
              {changed.map((l) => {
                const e = edited(l);
                return (
                  <li key={l.id} className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{l.description}:</span>
                    <span className="line-through text-gray-500">{formatCurrency(l.price)}</span>
                    <ArrowRight className="w-3.5 h-3.5 text-gray-400" />
                    <b>{formatCurrency(round2(num(e.price)))}</b>
                    {num(e.disc) !== l.disc && <span className="text-xs text-gray-500">(disc {l.disc}% → {num(e.disc)}%)</span>}
                    {kind === "purchase" && e.rate !== l.rate && <span className="text-xs text-gray-500">(GST {l.rate}% → {e.rate}%)</span>}
                  </li>
                );
              })}
            </ul>
            <Summary doc={doc} newTotal={newTotal} newPaid={newPaid} newDue={newDue} excess={excess} kind={kind} />
            <ul className="text-xs text-gray-500 list-disc pl-5 space-y-0.5">
              <li>GST and totals are recalculated{kind === "sales" ? "; the invoice number stays the same and it is marked Corrected" : ""}.</li>
              <li>Existing payments are kept{excess > 0 ? `; ${formatCurrency(excess)} is recorded as a ${modeLabel(refundMode)} refund` : ""}.</li>
              {kind === "purchase" && <li>Stock quantities don&apos;t change. Cost price is updated only if this is the product&apos;s latest purchase.</li>}
              <li>The old and new prices are saved in Change History.</li>
            </ul>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setStep("edit")} className={secondaryButton} disabled={saving}>Back</button>
              <button type="button" onClick={save} className={primaryButton} disabled={saving}>
                {saving && <Loader2 className="w-4 h-4 animate-spin" />} Confirm correction
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

function Summary({ doc, newTotal, newPaid, newDue, excess, kind }: {
  doc: { total: number; paid: number }; newTotal: number; newPaid: number; newDue: number; excess: number; kind: "sales" | "purchase";
}) {
  const row = (label: string, a: number, b: number) => (
    <div className="flex justify-between">
      <span className="text-gray-600 dark:text-gray-300">{label}</span>
      <span>
        {toPaise(a) !== toPaise(b) ? <><span className="line-through text-gray-400 mr-2">{formatCurrency(a)}</span><b>{formatCurrency(b)}</b></> : formatCurrency(b)}
      </span>
    </div>
  );
  return (
    <div className="rounded-lg bg-gray-50 dark:bg-gray-900/40 border border-gray-200 dark:border-gray-700 p-3 text-sm space-y-1" data-summary>
      {row("Total", doc.total, newTotal)}
      {row(kind === "sales" ? "Paid by customer" : "Paid to supplier", doc.paid, newPaid)}
      {row(kind === "sales" ? "Balance due" : "Balance owed", round2(doc.total - doc.paid), newDue)}
      {excess > 0 && <p className="text-amber-700 dark:text-amber-300 text-xs">Refund: {formatCurrency(excess)}</p>}
    </div>
  );
}
