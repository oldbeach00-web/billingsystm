"use client";

import { useRef } from "react";
import { X, Printer, CheckCircle, Loader2 } from "lucide-react";
import { formatCurrency, formatDate, cn } from "@/lib/utils";
import { type SupplyType } from "@/lib/billing";
import { breakdownLine, breakdownTotals, gstRateText } from "@/lib/invoiceBreakdown";
import type { BillCustomer, BillLineItem } from "@/app/(dashboard)/dashboard/invoices/new/page";

interface BillPreviewProps {
  invoiceNumber: string;
  issueDate: string;
  dueDate: string;
  customer: BillCustomer;
  lines: BillLineItem[];
  /** kept for callers; the preview works the totals out from the lines */
  subtotal?: number;
  globalDiscountAmt?: number;
  taxableAmount?: number;
  gstAmount: number;
  supplyType: SupplyType;
  /** prices include GST (all new bills) */
  pricesIncludeGst?: boolean;
  /** Retail or Wholesale bill */
  priceType?: "retail" | "wholesale";
  grandTotal: number;
  paidAmount: number;
  balanceAmount: number;
  paymentStatus: "paid" | "partially_paid" | "due";
  notes: string;
  onClose: () => void;
  onConfirm: () => void;
  isSaving: boolean;
}

export function BillPreview({
  invoiceNumber,
  issueDate,
  dueDate,
  customer,
  lines,
  gstAmount,
  supplyType,
  pricesIncludeGst = false,
  priceType = "retail",
  grandTotal,
  paidAmount,
  balanceAmount,
  paymentStatus,
  notes,
  onClose,
  onConfirm,
  isSaving,
}: BillPreviewProps) {
  const printRef = useRef<HTMLDivElement>(null);
  const blocks = lines.map((l, i) =>
    breakdownLine(
      { ...l, sku: l.product?.sku ?? null, unit: l.product?.unit_of_measure ?? "" },
      pricesIncludeGst,
      supplyType,
      i
    )
  );
  const totals = breakdownTotals(blocks, grandTotal, gstAmount, supplyType);
  const inter = supplyType === "inter";

  const handlePrint = () => {
    if (!printRef.current) return;
    const printContents = printRef.current.innerHTML;
    const win = window.open("", "_blank", "width=900,height=700");
    if (!win) return;
    win.document.write(`
      <html>
        <head>
          <title>Invoice ${invoiceNumber}</title>
          <style>
            * { margin: 0; padding: 0; box-sizing: border-box; }
            body { font-family: Arial, sans-serif; font-size: 12px; color: #111; padding: 32px; }
            table { width: 100%; border-collapse: collapse; }
            th, td { padding: 8px 10px; }
            thead th { background: #f3f4f6; border-bottom: 2px solid #e5e7eb; text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; }
            tbody tr { border-bottom: 1px solid #f3f4f6; }
            .text-right { text-align: right; }
            .totals td { padding: 4px 10px; }
            .grand-total { font-size: 16px; font-weight: bold; color: #4f46e5; }
            h1 { font-size: 22px; font-weight: bold; }
            .label { color: #6b7280; font-size: 11px; }
            .badge { display: inline-block; padding: 2px 8px; border-radius: 9999px; font-size: 10px; font-weight: bold; text-transform: uppercase; }
            .badge-paid { background: #d1fae5; color: #065f46; }
            .badge-partial { background: #fef3c7; color: #92400e; }
            .badge-due { background: #fee2e2; color: #991b1b; }
          </style>
        </head>
        <body>${printContents}</body>
      </html>
    `);
    win.document.close();
    win.focus();
    win.print();
    win.close();
  };

  const statusLabel =
    paymentStatus === "paid"
      ? "PAID"
      : paymentStatus === "partially_paid"
      ? "PARTIALLY PAID"
      : "DUE";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
      <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col">
        {/* Modal header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 dark:border-gray-700">
          <div>
            <h2 className="text-lg font-bold text-gray-900 dark:text-white">Bill Preview</h2>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
              Review payment details before confirming invoice.
            </p>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable invoice content */}
        <div className="overflow-y-auto flex-1 p-6">
          <div ref={printRef} className="space-y-6">
            {/* Invoice header */}
            <div className="flex justify-between items-start">
              <div>
                <div className="flex items-center gap-3">
                  <h1 className="text-2xl font-bold text-gray-900">PREVIEW – NOT A BILL</h1>
                  <span
                    className={cn(
                      "px-2.5 py-1 rounded-full text-xs font-bold uppercase tracking-wider",
                      paymentStatus === "paid" && "bg-emerald-100 text-emerald-800",
                      paymentStatus === "partially_paid" && "bg-amber-100 text-amber-800",
                      paymentStatus === "due" && "bg-red-100 text-red-800"
                    )}
                  >
                    {statusLabel}
                  </span>
                </div>
                <p className="text-gray-500 text-sm mt-1">
                  #{invoiceNumber} ·{" "}
                  <span className="font-semibold uppercase" data-bill-type>
                    {priceType === "wholesale" ? "Wholesale" : "Retail"} bill
                  </span>
                </p>
              </div>
              <div className="text-right text-sm">
                <p className="text-gray-500 label">Issue Date</p>
                <p className="font-medium text-gray-900">{formatDate(issueDate)}</p>
                <p className="text-gray-500 label mt-1">Due Date</p>
                <p className="font-medium text-gray-900">{formatDate(dueDate)}</p>
              </div>
            </div>

            {/* Customer info */}
            <div className="bg-gray-50 dark:bg-gray-800 rounded-lg p-4 text-sm">
              <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase mb-1">Bill To</p>
              <p className="font-semibold text-gray-900 dark:text-white">{customer.name}</p>
              {customer.phone && <p className="text-gray-600 dark:text-gray-400">{customer.phone}</p>}
              {customer.billing_address && <p className="text-gray-600 dark:text-gray-400">{customer.billing_address}</p>}
            </div>

            {/* Line items: one "Details | Amount" block per item */}
            <div className="overflow-x-auto">
              <table className="min-w-full text-sm" data-breakdown>
                <thead>
                  <tr className="bg-gray-50 dark:bg-gray-800 text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                    <th className="px-3 py-3 text-left w-10">#</th>
                    <th className="px-3 py-3 text-left">Details</th>
                    <th className="px-3 py-3 text-right">Amount</th>
                  </tr>
                </thead>
                {blocks.map((b, i) => (
                  <tbody key={b.key} data-item={b.description} className="border-b border-gray-100 dark:border-gray-700 text-gray-700 dark:text-gray-300">
                    <tr>
                      <td className="px-3 pt-3 text-gray-500 dark:text-gray-400 align-top">{i + 1}</td>
                      <td className="px-3 pt-3">
                        <span className="font-medium text-gray-900 dark:text-white">{b.description}</span>
                        <span className="text-gray-500 dark:text-gray-400">
                          {" "}· Qty {b.quantity}{b.unit ? ` ${b.unit}` : ""} × {formatCurrency(b.unit_price)}
                        </span>
                      </td>
                      <td className="px-3 pt-3 text-right">{formatCurrency(b.gross)}</td>
                    </tr>
                    {b.lineDiscount > 0 && (
                      <tr className="text-red-600 dark:text-red-400">
                        <td />
                        <td className="px-3 pl-6">Discount ({b.discountLabel})</td>
                        <td className="px-3 text-right">- {formatCurrency(b.lineDiscount)}</td>
                      </tr>
                    )}
                    {b.overallShare > 0 && (
                      <tr className="text-red-600 dark:text-red-400">
                        <td />
                        <td className="px-3 pl-6">Bill discount (share)</td>
                        <td className="px-3 text-right">- {formatCurrency(b.overallShare)}</td>
                      </tr>
                    )}
                    {b.tax_rate > 0 && (
                      <>
                        <tr>
                          <td />
                          <td className="px-3 pl-6">Taxable value (excl. GST)</td>
                          <td className="px-3 text-right">{formatCurrency(b.taxable)}</td>
                        </tr>
                        <tr>
                          <td />
                          <td className="px-3 pl-6">
                            GST {b.tax_rate}% {pricesIncludeGst ? "included" : "added"}
                            <span className="text-xs text-gray-500">
                              {" "}({gstRateText(b.tax_rate, supplyType)}
                              {inter ? "" : `: ${formatCurrency(b.cgst)} + ${formatCurrency(b.sgst)}`})
                            </span>
                          </td>
                          <td className="px-3 text-right">{pricesIncludeGst ? "" : "+ "}{formatCurrency(b.tax)}</td>
                        </tr>
                      </>
                    )}
                    <tr>
                      <td />
                      <td className="px-3 pb-3 pl-6 font-semibold text-gray-900 dark:text-white">Item total</td>
                      <td className="px-3 pb-3 text-right font-semibold text-gray-900 dark:text-white">{formatCurrency(b.total)}</td>
                    </tr>
                  </tbody>
                ))}
              </table>
            </div>

            {/* Totals & Payment Breakdown */}
            <div className="flex justify-end">
              <div className="w-80 space-y-2 text-sm border-t border-gray-200 dark:border-gray-700 pt-3" data-totals>
                <div className="flex justify-between text-gray-600 dark:text-gray-400">
                  <span>Subtotal (Qty × Price)</span>
                  <span>{formatCurrency(totals.subtotal)}</span>
                </div>
                {totals.discount > 0 && (
                  <div className="flex justify-between text-red-600 dark:text-red-400">
                    <span>Discount</span>
                    <span>- {formatCurrency(totals.discount)}</span>
                  </div>
                )}
                {totals.gst > 0 && (
                  <>
                    <div className="flex justify-between text-gray-600 dark:text-gray-400">
                      <span>Taxable value (excl. GST)</span>
                      <span>{formatCurrency(totals.taxable)}</span>
                    </div>
                    {inter ? (
                      <div className="flex justify-between text-gray-600 dark:text-gray-400">
                        <span>IGST</span>
                        <span>{formatCurrency(totals.igst)}</span>
                      </div>
                    ) : (
                      <>
                        <div className="flex justify-between text-gray-600 dark:text-gray-400">
                          <span>CGST</span>
                          <span>{formatCurrency(totals.cgst)}</span>
                        </div>
                        <div className="flex justify-between text-gray-600 dark:text-gray-400">
                          <span>SGST</span>
                          <span>{formatCurrency(totals.sgst)}</span>
                        </div>
                      </>
                    )}
                    <div className="flex justify-between text-gray-600 dark:text-gray-400">
                      <span>Total GST ({pricesIncludeGst ? "included" : "added"})</span>
                      <span>{formatCurrency(totals.gst)}</span>
                    </div>
                  </>
                )}
                <div className="flex justify-between items-center pt-2 border-t border-gray-200 dark:border-gray-700 font-bold">
                  <span className="text-gray-900 dark:text-white">Final Amount</span>
                  <span className="text-lg text-indigo-600 dark:text-indigo-400">
                    {formatCurrency(grandTotal)}
                  </span>
                </div>
                <div className="flex justify-between items-center text-emerald-700 dark:text-emerald-400 pt-1">
                  <span>Paid Amount</span>
                  <span className="font-semibold">{formatCurrency(paidAmount)}</span>
                </div>
                <div className="flex justify-between items-center text-amber-700 dark:text-amber-400 pt-1 border-t border-gray-100 dark:border-gray-800">
                  <span className="font-semibold">Balance Amount</span>
                  <span className="font-bold text-base">{formatCurrency(balanceAmount)}</span>
                </div>
              </div>
            </div>

            {notes && (
              <div className="text-sm pt-2">
                <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase mb-1">Notes</p>
                <p className="text-gray-700 dark:text-gray-300">{notes}</p>
              </div>
            )}
          </div>
        </div>

        {/* Action buttons */}
        <div className="flex items-center justify-between px-6 py-4 border-t border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/50 rounded-b-2xl">
          <button
            onClick={handlePrint}
            className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-600 transition-colors"
          >
            <Printer className="w-4 h-4" />
            Print Preview
          </button>
          <div className="flex gap-3">
            <button
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors"
            >
              Back to Edit
            </button>
            <button
              onClick={onConfirm}
              disabled={isSaving}
              className="flex items-center gap-2 px-5 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 transition-colors disabled:opacity-50"
            >
              {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle className="w-4 h-4" />}
              Confirm &amp; Save Invoice
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
