"use client";

import { formatDate } from "@/lib/utils";
import { gstByRate, round2, splitGst } from "@/lib/billing";
import { modeLabel, type PurchaseInvoiceItem, type Supplier, type SupplierBill, type SupplierPayment } from "@/lib/finance";
import { THERMAL_CSS, amt, paymentSummary, qty } from "@/components/invoices/ThermalReceipt";

export interface ReceiptShop {
  name: string;
  address?: string;
  phone?: string;
  gstin?: string;
}

interface PurchaseThermalReceiptProps {
  bill: SupplierBill;
  items: PurchaseInvoiceItem[];
  payments: SupplierPayment[];
  supplier: Supplier | null;
  shop: ReceiptShop;
  /** Purchase returns against this bill: part that settled what was owed, and their numbers */
  returnInfo?: { settled: number; numbers: string[] };
}

/** A purchase (supplier) invoice laid out for a 3-inch (80mm) thermal roll. */
export function PurchaseThermalReceipt({
  bill,
  items,
  payments,
  supplier,
  shop,
  returnInfo,
}: PurchaseThermalReceiptProps) {
  const isCancelled = bill.status === "cancelled";
  const total = Number(bill.amount || 0);
  const gstTotal = Number(bill.tax_amount || 0);
  const roundOff = Number(bill.round_off || 0);
  const hasGst = gstTotal > 0;
  const supply = bill.supply_type === "inter" ? "inter" : "intra";
  const isInter = supply === "inter";
  const gst = splitGst(gstTotal, supply);
  const overallDiscount = Number(bill.overall_discount_amount || 0);
  const itemDiscounts = round2(Number(bill.discount_amount || 0) - overallDiscount);
  const settled = returnInfo?.settled ?? 0;
  const paid = round2(Number(bill.amount_paid || 0) - settled);
  const balance = isCancelled ? 0 : Number(bill.amount_due || 0);
  const totalQty = items.reduce((s, it) => s + (Number(it.quantity) || 0), 0);
  const lineDiscount = (it: PurchaseInvoiceItem) =>
    round2(Number(it.discount_amount || 0) + Number(it.overall_discount_share || 0));
  const rateRows = hasGst ? gstByRate(items) : [];
  const paidBy = paymentSummary(
    payments.map((p) => ({ payment_method: modeLabel(p.payment_mode), amount: Number(p.amount) }))
  );

  return (
    <div className="th-receipt">
      <style>{THERMAL_CSS}</style>

      {/* Shop (the buyer) */}
      <div className="th-c">
        {shop.name && <div className="th-shop">{shop.name}</div>}
        {shop.address && <div className="th-small th-pre">{shop.address}</div>}
        {shop.phone && <div className="th-small">Ph: {shop.phone}</div>}
        {shop.gstin && <div className="th-small th-b">GSTIN: {shop.gstin}</div>}
        <div className="th-title">PURCHASE INVOICE</div>
        {isCancelled && <div className="th-tag">Cancelled</div>}
      </div>

      <div className="th-rule" />

      <div className="th-kv">
        <span>
          Bill No: <span className="th-b">{bill.bill_number || "-"}</span>
        </span>
        <span>{formatDate(bill.bill_date)}</span>
      </div>
      {balance > 0 && bill.due_date && bill.due_date !== bill.bill_date && (
        <div className="th-small">Due date: {formatDate(bill.due_date)}</div>
      )}
      {hasGst && (
        <div className="th-small">GST: {isInter ? "Inter-state (IGST)" : "Intra-state (CGST + SGST)"}</div>
      )}

      {/* Supplier */}
      <div style={{ marginTop: "1mm" }}>
        <div>
          Supplier: <span className="th-b">{supplier?.name || "-"}</span>
        </div>
        {supplier?.phone && <div className="th-small">Ph: {supplier.phone}</div>}
        {supplier?.address && <div className="th-small th-pre">{supplier.address}</div>}
        {supplier?.gstin && <div className="th-small">GSTIN: {supplier.gstin}</div>}
      </div>

      <div className="th-rule" />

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
            <th className="th-r">Cost</th>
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
            const meta = [
              item.hsn_sac && `HSN ${item.hsn_sac}`,
              Number(item.tax_rate) > 0 && `GST ${Number(item.tax_rate)}% ${amt(Number(item.tax_amount))}`,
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
                  {item.unit ? ` ${item.unit}` : ""}
                </td>
                <td className="th-r">{amt(item.unit_cost)}</td>
                <td className="th-r">{discount > 0 ? amt(discount) : "-"}</td>
                <td className="th-r th-b">{amt(item.total_amount)}</td>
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
        <span>Items value</span>
        <span>{amt(Number(bill.subtotal ?? bill.amount))}</span>
      </div>
      {itemDiscounts > 0 && (
        <div className="th-kv">
          <span>Item discounts</span>
          <span>-{amt(itemDiscounts)}</span>
        </div>
      )}
      {overallDiscount > 0 && (
        <div className="th-kv">
          <span>
            Overall discount
            {bill.overall_discount_type === "percent" && bill.overall_discount_value
              ? ` (${Number(bill.overall_discount_value)}%)`
              : ""}
          </span>
          <span>-{amt(overallDiscount)}</span>
        </div>
      )}
      {hasGst && (
        <>
          <div className="th-kv">
            <span>Taxable value</span>
            <span>{amt(round2(total - gstTotal - roundOff))}</span>
          </div>
          {isInter ? (
            <div className="th-kv">
              <span>IGST</span>
              <span>{amt(gst.igst)}</span>
            </div>
          ) : (
            <>
              <div className="th-kv">
                <span>CGST</span>
                <span>{amt(gst.cgst)}</span>
              </div>
              <div className="th-kv">
                <span>SGST</span>
                <span>{amt(gst.sgst)}</span>
              </div>
            </>
          )}
        </>
      )}

      {roundOff !== 0 && (
        <div className="th-kv">
          <span>Round off</span>
          <span>{amt(roundOff)}</span>
        </div>
      )}
      <div className="th-rule2" />
      <div className="th-kv th-grand">
        <span>TOTAL</span>
        <span>₹{amt(total)}</span>
      </div>
      <div className="th-rule2" />

      <div className="th-kv">
        <span>Paid{paidBy ? ` (${paidBy})` : ""}</span>
        <span>{amt(paid)}</span>
      </div>
      {settled > 0 && (
        <div className="th-kv">
          <span>Settled by returns{returnInfo?.numbers.length ? ` (${returnInfo.numbers.join(", ")})` : ""}</span>
          <span>{amt(settled)}</span>
        </div>
      )}
      <div className="th-kv th-b">
        <span>Balance owed</span>
        <span>{amt(balance)}</span>
      </div>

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

      {bill.notes && (
        <>
          <div className="th-rule" />
          <div className="th-small th-pre">Note: {bill.notes}</div>
        </>
      )}
    </div>
  );
}
