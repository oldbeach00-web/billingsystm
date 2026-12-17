"use client";

import { formatDate } from "@/lib/utils";
import { gstByRate, round2, splitGst } from "@/lib/billing";
import { THERMAL_CSS, amt, qty } from "@/components/invoices/ThermalReceipt";
import type { ReceiptShop } from "@/components/invoices/PurchaseThermalReceipt";

export interface ReturnReceiptItem {
  id: string;
  description: string;
  quantity: number;
  unit_value: number;
  taxable_amount: number;
  tax_rate: number;
  tax_amount: number;
  total_amount: number;
}

interface ReturnThermalReceiptProps {
  note: {
    return_number: string;
    return_date: string;
    reason?: string | null;
    taxable_amount: number;
    tax_amount: number;
    total_amount: number;
    applied_to_due: number;
    refund_amount: number;
  };
  /** The invoice the goods were sold on */
  invoice: { invoice_number?: string | null; issue_date?: string | null; supply_type?: string | null } | null;
  customer: { name?: string | null; phone?: string | null; billing_address?: string | null; gstin?: string | null } | null;
  items: ReturnReceiptItem[];
  shop: ReceiptShop;
  /** How the refund was paid, e.g. "Cash" */
  refundMethod: string;
}

/** A sales return (credit note) laid out for a 3-inch (80mm) thermal roll. */
export function ReturnThermalReceipt({
  note,
  invoice,
  customer,
  items,
  shop,
  refundMethod,
}: ReturnThermalReceiptProps) {
  const supply = invoice?.supply_type === "inter" ? "inter" : "intra";
  const isInter = supply === "inter";
  const gstTotal = Number(note.tax_amount || 0);
  const hasGst = gstTotal > 0;
  const gst = splitGst(gstTotal, supply);
  const total = Number(note.total_amount || 0);
  const adjusted = Number(note.applied_to_due || 0);
  const refund = Number(note.refund_amount || 0);
  const totalQty = items.reduce((s, it) => s + (Number(it.quantity) || 0), 0);
  const rateRows = hasGst ? gstByRate(items) : [];

  return (
    <div className="th-receipt">
      <style>{THERMAL_CSS}</style>

      <div className="th-c">
        {shop.name && <div className="th-shop">{shop.name}</div>}
        {shop.address && <div className="th-small th-pre">{shop.address}</div>}
        {shop.phone && <div className="th-small">Ph: {shop.phone}</div>}
        {hasGst && shop.gstin && <div className="th-small th-b">GSTIN: {shop.gstin}</div>}
        <div className="th-title">CREDIT NOTE</div>
        <div className="th-small">Sales return</div>
      </div>

      <div className="th-rule" />

      <div className="th-kv">
        <span>
          Return No: <span className="th-b">{note.return_number}</span>
        </span>
        <span>{formatDate(note.return_date)}</span>
      </div>
      <div className="th-small">
        Against invoice <span className="th-b">{invoice?.invoice_number || "-"}</span>
        {invoice?.issue_date ? ` of ${formatDate(invoice.issue_date)}` : ""}
      </div>

      <div style={{ marginTop: "1mm" }}>
        <div>
          Customer: <span className="th-b">{customer?.name || "Walk-in Customer"}</span>
        </div>
        {customer?.phone && <div className="th-small">Ph: {customer.phone}</div>}
        {customer?.billing_address && <div className="th-small th-pre">{customer.billing_address}</div>}
        {customer?.gstin && <div className="th-small">GSTIN: {customer.gstin}</div>}
      </div>

      <div className="th-rule" />

      {/* Returned items: name on its own line, figures underneath */}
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
            <th className="th-r">GST</th>
            <th className="th-r">Amount</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item, idx) => {
            const rate = Number(item.tax_rate) || 0;
            return [
              <tr key={`${item.id || idx}-n`} className="th-name">
                <td colSpan={4}>
                  {idx + 1}. {item.description}
                  {rate > 0 && <span className="th-meta"> (GST {rate}%)</span>}
                </td>
              </tr>,
              <tr key={`${item.id || idx}-q`} className="th-nums">
                <td className="th-r">{qty(item.quantity)}</td>
                <td className="th-r">{amt(round2(Number(item.unit_value)))}</td>
                <td className="th-r">{rate > 0 ? amt(Number(item.tax_amount)) : "-"}</td>
                <td className="th-r th-b">{amt(Number(item.total_amount))}</td>
              </tr>,
            ];
          })}
        </tbody>
      </table>

      <div className="th-rule" />

      <div className="th-kv th-small">
        <span>
          Items: {items.length} &nbsp; Qty: {qty(totalQty)}
        </span>
        <span />
      </div>
      <div className="th-kv">
        <span>Taxable value</span>
        <span>{amt(Number(note.taxable_amount))}</span>
      </div>
      {hasGst &&
        (isInter ? (
          <div className="th-kv">
            <span>IGST reversed</span>
            <span>{amt(gst.igst)}</span>
          </div>
        ) : (
          <>
            <div className="th-kv">
              <span>CGST reversed</span>
              <span>{amt(gst.cgst)}</span>
            </div>
            <div className="th-kv">
              <span>SGST reversed</span>
              <span>{amt(gst.sgst)}</span>
            </div>
          </>
        ))}

      <div className="th-rule2" />
      <div className="th-kv th-grand">
        <span>CREDIT TOTAL</span>
        <span>₹{amt(total)}</span>
      </div>
      <div className="th-rule2" />

      {adjusted > 0 && (
        <div className="th-kv">
          <span>Adjusted against balance</span>
          <span>{amt(adjusted)}</span>
        </div>
      )}
      <div className="th-kv th-b">
        <span>Refunded{refund > 0 && refundMethod ? ` (${refundMethod})` : ""}</span>
        <span>{amt(refund)}</span>
      </div>

      {rateRows.length > 0 && (
        <>
          <div className="th-rule" />
          <div className="th-small th-b">GST reversed by rate</div>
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
                const split = splitGst(r.tax_amount, supply);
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

      {note.reason && (
        <>
          <div className="th-rule" />
          <div className="th-small th-pre">Reason: {note.reason}</div>
        </>
      )}
    </div>
  );
}
