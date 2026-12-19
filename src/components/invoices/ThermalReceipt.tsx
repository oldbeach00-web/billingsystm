"use client";

import { useEffect, useState } from "react";
import { formatDate } from "@/lib/utils";
import { amountInWords, billTitle, gstByRate, round2, splitGst } from "@/lib/billing";
import type { Customer, Invoice, InvoiceItem, PaymentMethod, Product } from "@/types/database";
import type { ShopDetails } from "@/components/invoices/A4InvoicePrint";
import { breakdownLine } from "@/lib/invoiceBreakdown";

type PrintItem = InvoiceItem & { product?: Product };

/** A payment received against the invoice (only completed ones are shown). */
export interface ReceiptPayment {
  payment_method: PaymentMethod | string;
  amount: number;
  status?: string;
}

interface ThermalReceiptProps {
  invoice: Invoice & { customer?: Customer; items?: PrintItem[] };
  shopDetails: ShopDetails;
  /** prices include GST (bills from 2026-12-19 on); older bills add GST on top */
  inclusive: boolean;
  /** Payments on this invoice; null while they're still loading */
  payments: ReceiptPayment[] | null;
  /** Sales returns against this invoice: part that settled the bill, total, note numbers */
  returnInfo?: { settled: number; total: number; refunded?: number; numbers: string[] };
}

const METHOD_LABELS: Record<string, string> = {
  cash: "Cash",
  upi: "UPI",
  card: "Card",
  bank_transfer: "Bank transfer",
  cheque: "Cheque",
  other: "Other",
};

// Plain amounts ("1,250.00") in the columns; the ₹ sign only on the big totals
export const amt = (n: number) =>
  Number(n || 0).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

export const qty = (n: number) =>
  Number(n || 0).toLocaleString("en-IN", {
    maximumFractionDigits: 3,
  });

/** "Cash" or "Cash 500.00 + UPI 250.00" from the completed payments. */
export function paymentSummary(payments: ReceiptPayment[]): string {
  const byMethod = new Map<string, number>();
  for (const p of payments) {
    if (p.status && p.status !== "completed") continue;
    const amount = Number(p.amount) || 0;
    if (amount <= 0) continue;
    const label = METHOD_LABELS[p.payment_method] ?? String(p.payment_method);
    byMethod.set(label, round2((byMethod.get(label) ?? 0) + amount));
  }
  if (byMethod.size === 0) return "";
  if (byMethod.size === 1) return [...byMethod.keys()][0];
  return [...byMethod.entries()].map(([label, a]) => `${label} ${amt(a)}`).join(" + ");
}

/**
 * Loads the payments on an invoice for the receipt's "Paid by" line. Only runs
 * while `enabled`, so the A4 and A5 prints make no extra request.
 */
export function useInvoicePayments(invoiceId: string, enabled: boolean): ReceiptPayment[] | null {
  const [loaded, setLoaded] = useState<{ id: string; payments: ReceiptPayment[] } | null>(null);

  useEffect(() => {
    if (!enabled || loaded?.id === invoiceId) return;
    let cancelled = false;
    (async () => {
      let payments: ReceiptPayment[] = [];
      try {
        const { db } = await import("@/lib/db");
        const { data, error } = await (db as unknown as {
          from: (t: string) => {
            select: (c: string) => {
              eq: (col: string, v: string) => Promise<{ data: unknown; error: unknown }>;
            };
          };
        })
          .from("payments")
          .select("payment_method, amount, status")
          .eq("invoice_id", invoiceId);
        if (!error && Array.isArray(data)) payments = data as ReceiptPayment[];
      } catch {
        // Couldn't load: the receipt simply leaves out the "Paid by" line
      }
      if (!cancelled) setLoaded({ id: invoiceId, payments });
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled, invoiceId, loaded?.id]);

  return loaded?.id === invoiceId ? loaded.payments : null;
}

/**
 * Prints receipt markup on an 80mm thermal roll. The receipt carries its own
 * styles, and the page is exactly as long as the receipt, so the printer
 * feeds no blank paper.
 */
export function printThermalReceipt(printContents: string, title: string) {
  const safeTitle = String(title).replace(/[^A-Za-z0-9/_-]/g, "");
  const win = window.open("", "_blank", "width=420,height=700");
  if (!win) return;

  win.document.write(`
    <!DOCTYPE html>
    <html>
      <head>
        <title>Receipt_${safeTitle}</title>
        <style id="th-page">@page { size: 80mm 297mm; margin: 0; }</style>
        <style>
          html, body { margin: 0; padding: 0; background: #fff; }
          body { width: 80mm; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        </style>
      </head>
      <body>
        ${printContents}
      </body>
    </html>
  `);
  win.document.close();
  win.focus();

  const fitAndPrint = () => {
    const receipt = win.document.querySelector(".th-receipt") as HTMLElement | null;
    const heightPx = receipt ? receipt.getBoundingClientRect().height : win.document.body.scrollHeight;
    // px → mm at 96 dpi, plus 2mm so rounding never spills onto a second page
    const heightMm = Math.ceil((heightPx * 25.4) / 96) + 2;
    const pageStyle = win.document.getElementById("th-page");
    if (pageStyle) pageStyle.textContent = `@page { size: 80mm ${heightMm}mm; margin: 0; }`;
    win.print();
    win.close();
  };

  // Measure once the logo (if any) has loaded, so its height is counted
  const images = Array.from(win.document.images).filter((img) => !img.complete);
  if (images.length === 0) {
    setTimeout(fitAndPrint, 100);
  } else {
    let pending = images.length;
    const done = () => {
      pending -= 1;
      if (pending === 0) fitAndPrint();
    };
    images.forEach((img) => {
      img.addEventListener("load", done, { once: true });
      img.addEventListener("error", done, { once: true });
    });
    setTimeout(() => {
      if (pending > 0) {
        pending = 0;
        fitAndPrint();
      }
    }, 2000);
  }
}

// 80mm roll: 72mm printable on most thermal printers, so 4mm side margins.
// Sized in mm so the on-screen preview matches the paper. Pure black text:
// thermal heads don't print grey well. The <style> sits inside the printed
// markup, so the print window gets it too.
export const THERMAL_CSS = `
.th-receipt { box-sizing: border-box; width: 80mm; padding: 3mm 4mm 4mm; background: #fff; color: #000;
  font-family: Arial, 'Helvetica Neue', Helvetica, sans-serif; font-size: 12px; line-height: 1.3;
  box-shadow: 0 4px 16px rgba(0,0,0,.15); overflow-wrap: anywhere; word-break: break-word; }
.th-receipt * { box-sizing: border-box; margin: 0; padding: 0; }
.th-c { text-align: center; }
.th-r { text-align: right; white-space: nowrap; }
.th-b { font-weight: 700; }
.th-small { font-size: 10.5px; }
.th-logo { display: block; margin: 0 auto 1mm; max-height: 14mm; max-width: 40mm; object-fit: contain; }
.th-shop { font-size: 16px; font-weight: 700; text-transform: uppercase; line-height: 1.2; }
.th-title { font-size: 13px; font-weight: 700; letter-spacing: .06em; margin-top: 1.5mm; }
.th-tag { font-size: 12px; font-weight: 700; text-transform: uppercase; border: 1px solid #000; padding: 0.5mm 0; margin-top: 1mm; }
.th-rule { border-top: 1px dashed #000; margin: 1.5mm 0; }
.th-rule2 { border-top: 2px solid #000; margin: 1.5mm 0; }
.th-kv { display: flex; justify-content: space-between; gap: 2mm; }
.th-kv > :first-child { flex: 1 1 auto; min-width: 0; }
.th-kv > :last-child { flex: 0 0 auto; text-align: right; white-space: nowrap; }
table.th-items { width: 100%; border-collapse: collapse; table-layout: fixed; }
table.th-items th { font-weight: 700; font-size: 11px; padding-bottom: 0.8mm; border-bottom: 1px solid #000; }
table.th-items td { padding: 0; vertical-align: top; }
table.th-items tr.th-name td { padding-top: 1mm; font-weight: 700; }
table.th-items tr.th-nums td { padding-bottom: 0.5mm; }
.th-meta { font-weight: 400; font-size: 10.5px; }
table.th-gst { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 11px; }
table.th-gst th { font-weight: 700; border-bottom: 1px solid #000; }
.th-grand { font-size: 15px; font-weight: 700; }
.th-pre { white-space: pre-line; }
@media print {
  .th-receipt { box-shadow: none; }
}
`;

export function ThermalReceipt({
  invoice,
  shopDetails,
  inclusive,
  payments,
  returnInfo,
}: ThermalReceiptProps) {
  const status = invoice.status || "due";
  const isDraft = status === "draft";
  const isCancelled = status === "cancelled";

  const items = invoice.items ?? [];
  const totalAmt = Number(invoice.total_amount || 0);
  // money actually paid (a return that settled the bill is shown separately)
  const paidAmt = round2(Number(invoice.amount_paid || 0) - (returnInfo?.settled ?? 0));
  const balanceAmt = isCancelled
    ? 0
    : Number(invoice.amount_due ?? Math.max(0, totalAmt - paidAmt));
  const discountAmt = Number(invoice.discount_amount || 0);
  const gstTotal = Number(invoice.tax_amount || 0);
  const hasGst = gstTotal > 0;
  const gst = splitGst(gstTotal, invoice.supply_type);
  const isInter = invoice.supply_type === "inter";
  // value before GST: the bill total less its GST (right for both kinds of bill)
  const taxableAmt = round2(totalAmt - gstTotal);
  // Everything taken off a line: its own discount plus its share of the bill
  // discount, so Qty × Rate − Disc = Amount on every line.
  const lineDiscount = (item: PrintItem) => {
    const b = breakdownLine(item, inclusive, invoice.supply_type);
    return round2(b.lineDiscount + b.overallShare);
  };
  const lineDiscountTotal = round2(items.reduce((s, it) => s + lineDiscount(it), 0));
  const totalQty = items.reduce((s, it) => s + (Number(it.quantity) || 0), 0);

  const rateRows = hasGst
    ? gstByRate(
        items.map((it) => ({
          tax_rate: Number(it.tax_rate) || 0,
          tax_amount: Number(it.tax_amount) || 0,
          taxable_amount: round2(Number(it.total_amount) - Number(it.tax_amount || 0)),
        })),
        true
      )
    : [];

  const paidBy = payments ? paymentSummary(payments) : "";
  const logoUrl = /^https:\/\//i.test(shopDetails.logo ?? "") ? shopDetails.logo : "";
  const customer = invoice.customer;

  return (
    <div className="th-receipt">
      <style>{THERMAL_CSS}</style>

      {/* Shop */}
      <div className="th-c">
        {logoUrl && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={logoUrl} alt="" className="th-logo" referrerPolicy="no-referrer" />
        )}
        {shopDetails.name && <div className="th-shop">{shopDetails.name}</div>}
        {shopDetails.address && <div className="th-small th-pre">{shopDetails.address}</div>}
        {shopDetails.phone && <div className="th-small">Ph: {shopDetails.phone}</div>}
        {shopDetails.email && <div className="th-small">{shopDetails.email}</div>}
        {shopDetails.gstin && (
          <div className="th-small th-b">GSTIN: {shopDetails.gstin}</div>
        )}
        <div className="th-title">{billTitle(isDraft, hasGst, shopDetails.gstin)}</div>
        <div className="th-small th-b" data-bill-type>
          {invoice.price_type === "wholesale" ? "WHOLESALE" : "RETAIL"} BILL
        </div>
        {(isDraft || isCancelled) && (
          <div className="th-tag">{isDraft ? "Not a valid invoice" : "Cancelled"}</div>
        )}
      </div>

      <div className="th-rule" />

      {/* Bill details */}
      <div className="th-kv">
        <span>
          Bill No: <span className="th-b">{invoice.invoice_number}</span>
        </span>
        <span>{formatDate(invoice.issue_date)}</span>
      </div>
      {balanceAmt > 0 && invoice.due_date && invoice.due_date !== invoice.issue_date && (
        <div className="th-small">Due date: {formatDate(invoice.due_date)}</div>
      )}

      {/* Customer */}
      <div style={{ marginTop: "1mm" }}>
        <div>
          Customer: <span className="th-b">{customer?.name || "Walk-in Customer"}</span>
        </div>
        {customer?.phone && <div className="th-small">Ph: {customer.phone}</div>}
        {customer?.billing_address && (
          <div className="th-small th-pre">{customer.billing_address}</div>
        )}
        {customer?.gstin && <div className="th-small">GSTIN: {customer.gstin}</div>}
        {hasGst && invoice.place_of_supply && (
          <div className="th-small">Place of supply: {invoice.place_of_supply}</div>
        )}
      </div>

      <div className="th-rule" />

      {/* Items: name on its own line (wraps, never cut), figures underneath */}
      <table className="th-items">
        <colgroup>
          <col style={{ width: "22%" }} />
          <col style={{ width: "25%" }} />
          <col style={{ width: "22%" }} />
          <col style={{ width: "31%" }} />
        </colgroup>
        <thead>
          <tr>
            <th className="th-r">Qty</th>
            <th className="th-r">Rate</th>
            <th className="th-r">Disc</th>
            <th className="th-r">Amount</th>
          </tr>
        </thead>
        <tbody>
          {items.length === 0 && (
            <tr>
              <td colSpan={4} className="th-c" style={{ padding: "1.5mm 0" }}>
                No line items
              </td>
            </tr>
          )}
          {items.map((item, idx) => {
            const discount = lineDiscount(item);
            const unit = item.product?.unit_of_measure;
            const meta = [
              item.hsn_sac && `HSN ${item.hsn_sac}`,
              hasGst &&
                Number(item.tax_rate) > 0 &&
                `GST ${Number(item.tax_rate)}%${inclusive ? " incl." : ""} ${amt(Number(item.tax_amount))}`,
            ].filter(Boolean);

            return [
              <tr key={`${item.id || idx}-n`} className="th-name">
                <td colSpan={4}>
                  {idx + 1}. {item.description}
                  {meta.length > 0 && <span className="th-meta"> ({meta.join(", ")})</span>}
                </td>
              </tr>,
              <tr key={`${item.id || idx}-q`} className="th-nums">
                <td className="th-r">
                  {qty(item.quantity)}
                  {unit ? ` ${unit}` : ""}
                </td>
                <td className="th-r">{amt(item.unit_price)}</td>
                <td className="th-r">{discount > 0 ? amt(discount) : "-"}</td>
                {/* Qty × Rate − Disc, so each line adds up (older bills add GST on top in the totals) */}
                <td className="th-r th-b">{amt(round2((Number(item.quantity) || 0) * (Number(item.unit_price) || 0) - discount))}</td>
              </tr>,
            ];
          })}
        </tbody>
      </table>

      <div className="th-rule" />

      {/* Totals */}
      <div className="th-kv th-small">
        <span>
          Items: {items.length} &nbsp; Qty: {qty(totalQty)}
        </span>
        <span />
      </div>
      <div className="th-kv">
        <span>Subtotal</span>
        <span>{amt(Number(invoice.subtotal || 0))}</span>
      </div>
      {discountAmt > 0 && (
        <div className="th-kv">
          <span>Bill discount</span>
          <span>-{amt(discountAmt)}</span>
        </div>
      )}
      {hasGst && (
        <>
          <div className="th-kv">
            <span>Taxable amount (excl. GST)</span>
            <span>{amt(taxableAmt)}</span>
          </div>
          {isInter ? (
            <div className="th-kv">
              <span>IGST{inclusive ? " (incl.)" : ""}</span>
              <span>{amt(gst.igst)}</span>
            </div>
          ) : (
            <>
              <div className="th-kv">
                <span>CGST{inclusive ? " (incl.)" : ""}</span>
                <span>{amt(gst.cgst)}</span>
              </div>
              <div className="th-kv">
                <span>SGST{inclusive ? " (incl.)" : ""}</span>
                <span>{amt(gst.sgst)}</span>
              </div>
            </>
          )}
        </>
      )}

      <div className="th-rule2" />
      <div className="th-kv th-grand">
        <span>TOTAL</span>
        <span>₹{amt(totalAmt)}</span>
      </div>
      <div className="th-rule2" />

      {returnInfo && returnInfo.total > 0 && (
        <div className="th-kv">
          <span>Returned ({returnInfo.numbers.join(", ")})</span>
          <span>{amt(returnInfo.total)}</span>
        </div>
      )}
      {returnInfo && (returnInfo.refunded ?? 0) > 0 && (
        <div className="th-kv">
          <span>Refunded to customer</span>
          <span>{amt(returnInfo.refunded ?? 0)}</span>
        </div>
      )}
      <div className="th-kv">
        <span>Paid{paidBy ? ` (${paidBy})` : ""}</span>
        <span>{amt(paidAmt)}</span>
      </div>
      <div className="th-kv th-b">
        <span>Balance due</span>
        <span>{amt(balanceAmt)}</span>
      </div>

      {lineDiscountTotal > 0 && (
        <div className="th-kv th-small">
          <span>Total discount on this bill</span>
          <span>{amt(lineDiscountTotal)}</span>
        </div>
      )}

      <div className="th-small" style={{ marginTop: "1mm" }}>
        {amountInWords(totalAmt)}
      </div>

      {/* GST summary by rate */}
      {rateRows.length > 0 && (
        <>
          <div className="th-rule" />
          <table className="th-gst">
            <thead>
              <tr>
                <th style={{ textAlign: "left" }}>GST %</th>
                <th className="th-r">Taxable</th>
                {isInter ? (
                  <th className="th-r">IGST</th>
                ) : (
                  <>
                    <th className="th-r">CGST</th>
                    <th className="th-r">SGST</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              {rateRows.map((r) => {
                const split = splitGst(r.tax_amount, invoice.supply_type);
                return (
                  <tr key={r.rate}>
                    <td>{r.rate}%</td>
                    <td className="th-r">{amt(r.taxable_amount)}</td>
                    {isInter ? (
                      <td className="th-r">{amt(split.igst)}</td>
                    ) : (
                      <>
                        <td className="th-r">{amt(split.cgst)}</td>
                        <td className="th-r">{amt(split.sgst)}</td>
                      </>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}

      {invoice.notes && (
        <>
          <div className="th-rule" />
          <div className="th-small th-pre">Note: {invoice.notes}</div>
        </>
      )}

      {(shopDetails.footer || shopDetails.terms) && <div className="th-rule" />}
      {shopDetails.terms && <div className="th-small th-pre">{shopDetails.terms}</div>}
      {shopDetails.footer && (
        <div className="th-c th-b" style={{ marginTop: "1.5mm" }}>
          {shopDetails.footer}
        </div>
      )}
    </div>
  );
}
