import { formatDate } from "@/lib/utils";
import { amountInWords, billTitle, gstSummary, splitGst } from "@/lib/billing";
import { gstRateText, type BreakdownTotals } from "@/lib/invoiceBreakdown";
import type { Customer, Invoice } from "@/types/database";
import type { PrintBlock, ShopDetails } from "@/components/invoices/A4InvoicePrint";

interface A5InvoiceSheetsProps {
  invoice: Invoice & { customer?: Customer };
  shopDetails: ShopDetails;
  /** item blocks per sheet */
  pages: PrintBlock[][];
  totals: BreakdownTotals;
  /** prices include GST (bills from 2026-12-19) */
  inclusive: boolean;
  /** Sales returns against this invoice: part that settled the bill, total, note numbers */
  returnInfo?: { settled: number; total: number; refunded?: number; numbers: string[] };
}

// Plain amounts like the shop's printed estimates ("425.00"), no ₹ sign
const amt = (n: number) =>
  Number(n || 0).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

const qty = (n: number) =>
  Number(n || 0).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 3,
  });

// Sized in mm so the on-screen preview and the printed A5 sheet match. The
// <style> sits inside the printed markup, so the print window gets it too.
const A5_CSS = `
.a5-sheets { display: flex; flex-direction: column; align-items: center; gap: 16px; }
.a5-page { width: 148mm; height: 209.5mm; padding: 7mm 7mm 6mm; background: #fff; color: #111;
  font-family: Arial, 'Helvetica Neue', sans-serif; font-size: 8.5pt; line-height: 1.25;
  display: flex; flex-direction: column; overflow: hidden; box-shadow: 0 4px 16px rgba(0,0,0,.15); }
.a5-head { display: flex; justify-content: space-between; gap: 4mm; }
.a5-shop-name { font-size: 12pt; font-weight: 700; text-transform: uppercase; }
.a5-muted { color: #444; font-size: 7.5pt; }
.a5-title { font-size: 12pt; font-weight: 700; text-decoration: underline; text-align: right; }
.a5-meta { margin-top: 1mm; text-align: right; }
.a5-meta td { padding: 0.3mm 0 0.3mm 2mm; }
.a5-meta td:first-child { color: #444; text-align: right; }
.a5-to { margin-top: 3mm; padding-bottom: 1.5mm; border-bottom: 0.3mm solid #111; }
.a5-to-name { font-weight: 700; text-transform: uppercase; }
.a5-tag { margin-top: 1mm; font-size: 8pt; font-weight: 700; color: #b91c1c; text-transform: uppercase; }
table.a5-items { width: 100%; table-layout: fixed; border-collapse: collapse; margin-top: 1mm; }
table.a5-items th { font-weight: 700; padding: 1.2mm 1mm; border-bottom: 0.3mm solid #111; white-space: nowrap; }
table.a5-items td { height: 4.3mm; padding: 0 1mm; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
table.a5-items tbody { border-bottom: 0.2mm solid #bbb; }
table.a5-items tbody:last-child { border-bottom: none; }
table.a5-items td.a5-sub { padding-left: 4mm; color: #333; }
table.a5-items td.a5-name { white-space: normal; height: auto; padding-top: 0.6mm; padding-bottom: 0.3mm; text-overflow: clip; }
.a5-name-wrap { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  overflow-wrap: anywhere; line-height: 1.2; }
table.a5-items tr.a5-off td { color: #b91c1c; }
table.a5-items tr.a5-itot td { font-weight: 700; }
.a5-r { text-align: right; }
.a5-c { text-align: center; }
.a5-spacer { flex: 1; }
.a5-cont { text-align: right; font-style: italic; color: #444; padding-top: 1mm; }
.a5-totals { border-top: 0.3mm solid #111; padding-top: 1mm; display: flex; justify-content: space-between; align-items: flex-start; gap: 3mm; }
.a5-totals table { margin-left: auto; border-collapse: collapse; }
.a5-totals td { padding: 0.4mm 0 0.4mm 4mm; text-align: right; }
table.a5-gst { margin-left: 0; font-size: 6.5pt; border-collapse: collapse; }
table.a5-gst th, table.a5-gst td { padding: 0.2mm 1mm; text-align: right; border-bottom: 0.2mm solid #bbb; font-weight: 400; }
table.a5-gst th { font-weight: 700; border-bottom: 0.3mm solid #111; }
table.a5-gst th:first-child, table.a5-gst td:first-child { text-align: left; }
.a5-line1 { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.a5-bill td { font-size: 11pt; font-weight: 700; padding-top: 1.5mm; border-top: 0.3mm solid #111; }
.a5-words { margin-top: 1.5mm; font-size: 7.5pt; }
.a5-foot { display: flex; justify-content: space-between; align-items: flex-end; margin-top: 2mm; font-size: 7.5pt; }
.a5-note { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.a5-sign { text-align: center; min-width: 38mm; }
.a5-sign-line { border-top: 0.3mm solid #444; margin-top: 7mm; padding-top: 0.5mm; }
.a5-page-no { text-align: center; color: #666; font-size: 7pt; margin-top: 1mm; }
@media print {
  .a5-sheets { display: block; }
  .a5-page { box-shadow: none; break-after: page; page-break-after: always; }
  .a5-page:last-child { break-after: auto; page-break-after: auto; }
}
`;

/** Characters of a name (with its HSN) that fit on one A5 line before it wraps. */
export const A5_NAME_CHARS = 52;

/** Rows a block takes on A5: its breakdown rows, the quantity × rate line, and a second name line when long. */
export function a5Rows(b: { rows: number; description: string; hsn_sac?: string | null }): number {
  const nameLen = b.description.length + (b.hsn_sac ? b.hsn_sac.length + 7 : 0);
  return b.rows + 1 + (nameLen > A5_NAME_CHARS ? 1 : 0);
}

export function A5InvoiceSheets({
  invoice,
  shopDetails,
  pages,
  totals,
  inclusive,
  returnInfo,
}: A5InvoiceSheetsProps) {
  const status = invoice.status || "due";
  const isDraft = status === "draft";
  const isCancelled = status === "cancelled";

  const totalAmt = Number(invoice.total_amount || 0);
  // money actually paid (a return that settled the bill is shown separately)
  const paidAmt = Math.round((Number(invoice.amount_paid || 0) - (returnInfo?.settled ?? 0)) * 100) / 100;
  const balanceAmt = isCancelled
    ? 0
    : Number(invoice.amount_due ?? Math.max(0, totalAmt - paidAmt));
  const hasGst = totals.gst > 0;
  const inter = invoice.supply_type === "inter";
  // GST and HSN summary for GST bills, beside the totals
  const gstRows = hasGst ? gstSummary(pages.flat()) : [];

  return (
    <div className="a5-sheets">
      <style>{A5_CSS}</style>

      {pages.map((pageItems, pageIdx) => {
        const isLastPage = pageIdx === pages.length - 1;

        return (
          <div key={pageIdx} className="a5-page">
            <div className="a5-head">
              <div>
                <div className="a5-shop-name">{shopDetails.name}</div>
                {shopDetails.address && (
                  <div className="a5-muted">{shopDetails.address}</div>
                )}
                {shopDetails.phone && (
                  <div className="a5-muted">Phone: {shopDetails.phone}</div>
                )}
                {shopDetails.gstin && (
                  <div className="a5-muted">GSTIN: {shopDetails.gstin}</div>
                )}
              </div>

              <div>
                <div className="a5-title">{billTitle(isDraft, hasGst, shopDetails.gstin)}</div>
                <div className="a5-muted" style={{ textAlign: "right", fontWeight: 700, textTransform: "uppercase" }} data-bill-type>
                  {invoice.price_type === "wholesale" ? "Wholesale" : "Retail"} bill
                </div>
                <table className="a5-meta">
                  <tbody>
                    <tr>
                      <td>No :</td>
                      <td>{invoice.invoice_number}</td>
                    </tr>
                    <tr>
                      <td>Date :</td>
                      <td>{formatDate(invoice.issue_date)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            <div className="a5-to">
              <div>
                To : <span className="a5-to-name">{invoice.customer?.name || "Cash"}</span>
              </div>
              <div className="a5-muted">
                Phone : {invoice.customer?.phone || ""}
                {invoice.customer?.gstin ? ` · GSTIN : ${invoice.customer.gstin}` : ""}
              </div>
              {(invoice.customer?.billing_address || (hasGst && invoice.place_of_supply)) && (
                <div className="a5-muted a5-line1">
                  {[
                    invoice.customer?.billing_address,
                    hasGst && invoice.place_of_supply && `Place of supply : ${invoice.place_of_supply}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              )}
              {(isDraft || isCancelled) && (
                <div className="a5-tag">
                  {isDraft ? "Draft, not a valid invoice" : "Cancelled"}
                </div>
              )}
            </div>

            <table className="a5-items" data-breakdown>
              <colgroup>
                <col style={{ width: "7mm" }} />
                <col />
                <col style={{ width: "22mm" }} />
              </colgroup>
              <thead>
                <tr>
                  <th className="a5-c">SL</th>
                  <th style={{ textAlign: "left" }}>Details</th>
                  <th className="a5-r">Amount</th>
                </tr>
              </thead>
              {pageItems.map((b) => (
                <tbody key={b.key} data-item={b.description}>
                  <tr>
                    <td className="a5-c">{b.sl}</td>
                    {/* The name wraps onto a second line when long; quantity × rate has its own line so it is never cut */}
                    <td className="a5-name" title={b.description}>
                      <div className="a5-name-wrap">
                        <b>{b.description}</b>
                        {b.hsn_sac ? ` (HSN ${b.hsn_sac})` : ""}
                      </div>
                    </td>
                    <td className="a5-r">{amt(b.gross)}</td>
                  </tr>
                  <tr>
                    <td />
                    <td className="a5-sub">
                      Qty {qty(b.quantity)}
                      {b.unit ? ` ${b.unit.toUpperCase()}` : ""} × {amt(b.unit_price)}
                    </td>
                    <td />
                  </tr>
                  {b.lineDiscount > 0 && (
                    <tr className="a5-off">
                      <td />
                      <td className="a5-sub">Discount ({b.discountLabel})</td>
                      <td className="a5-r">- {amt(b.lineDiscount)}</td>
                    </tr>
                  )}
                  {b.overallShare > 0 && (
                    <tr className="a5-off">
                      <td />
                      <td className="a5-sub">Bill discount (share)</td>
                      <td className="a5-r">- {amt(b.overallShare)}</td>
                    </tr>
                  )}
                  {b.tax_rate > 0 && (
                    <>
                      <tr>
                        <td />
                        <td className="a5-sub">Taxable value (excl. GST)</td>
                        <td className="a5-r">{amt(b.taxable)}</td>
                      </tr>
                      <tr>
                        <td />
                        <td className="a5-sub">
                          GST {b.tax_rate}% {inclusive ? "included" : "added"} ({gstRateText(b.tax_rate, invoice.supply_type)}
                          {inter ? "" : `: ${amt(b.cgst)} + ${amt(b.sgst)}`})
                        </td>
                        <td className="a5-r">{inclusive ? "" : "+ "}{amt(b.tax)}</td>
                      </tr>
                    </>
                  )}
                  <tr className="a5-itot">
                    <td />
                    <td className="a5-sub">Item total</td>
                    <td className="a5-r">{amt(b.total)}</td>
                  </tr>
                </tbody>
              ))}
            </table>

            <div className="a5-spacer" />

            {!isLastPage ? (
              <div className="a5-cont">Continued on next page…</div>
            ) : (
              <>
                <div className="a5-totals">
                  {gstRows.length > 0 ? (
                    <table className="a5-gst" data-gst-summary>
                      <thead>
                        <tr>
                          <th>HSN</th>
                          <th>GST%</th>
                          <th>Taxable</th>
                          {inter ? <th>IGST</th> : (<><th>CGST</th><th>SGST</th></>)}
                        </tr>
                      </thead>
                      <tbody>
                        {gstRows.map((r) => {
                          const s = splitGst(r.tax, inter ? "inter" : "intra");
                          return (
                            <tr key={`${r.rate}-${r.hsn}`}>
                              <td>{r.hsn}</td>
                              <td>{r.rate}</td>
                              <td>{amt(r.taxable)}</td>
                              {inter ? <td>{amt(s.igst)}</td> : (<><td>{amt(s.cgst)}</td><td>{amt(s.sgst)}</td></>)}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  ) : (
                    <span />
                  )}
                  <table>
                    <tbody>
                      <tr>
                        <td>Subtotal (Qty × Price) :</td>
                        <td>{amt(totals.subtotal)}</td>
                      </tr>
                      {totals.discount > 0 && (
                        <tr>
                          <td>Discount :</td>
                          <td>- {amt(totals.discount)}</td>
                        </tr>
                      )}
                      {hasGst && (
                        <tr>
                          <td>Taxable value (excl. GST) :</td>
                          <td>{amt(totals.taxable)}</td>
                        </tr>
                      )}
                      {hasGst &&
                        (inter ? (
                          <tr>
                            <td>IGST{inclusive ? " (incl.)" : ""} :</td>
                            <td>{amt(totals.igst)}</td>
                          </tr>
                        ) : (
                          <>
                            <tr>
                              <td>CGST{inclusive ? " (incl.)" : ""} :</td>
                              <td>{amt(totals.cgst)}</td>
                            </tr>
                            <tr>
                              <td>SGST{inclusive ? " (incl.)" : ""} :</td>
                              <td>{amt(totals.sgst)}</td>
                            </tr>
                          </>
                        ))}
                      <tr className="a5-bill">
                        <td>Final Amount :</td>
                        <td>{amt(totals.final)}</td>
                      </tr>
                      {returnInfo && returnInfo.total > 0 && (
                        <tr>
                          <td>Returned ({returnInfo.numbers.join(", ")}) :</td>
                          <td>{amt(returnInfo.total)}</td>
                        </tr>
                      )}
                      {returnInfo && (returnInfo.refunded ?? 0) > 0 && (
                        <tr>
                          <td>Refunded to customer :</td>
                          <td>{amt(returnInfo.refunded ?? 0)}</td>
                        </tr>
                      )}
                      {(paidAmt > 0 || balanceAmt > 0) && (
                        <tr>
                          <td>Paid : {amt(paidAmt)}</td>
                          <td>Balance : {amt(balanceAmt)}</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>

                <div className="a5-words">
                  <b>In words:</b> {amountInWords(totals.final)}
                </div>

                <div className="a5-foot">
                  <div>
                    {invoice.notes && <div className="a5-note">Note: {invoice.notes}</div>}
                    {shopDetails.footer && <div>{shopDetails.footer}</div>}
                  </div>
                  <div className="a5-sign">
                    <div className="a5-sign-line">
                      For {shopDetails.name || "the supplier"}
                    </div>
                  </div>
                </div>
              </>
            )}

            {pages.length > 1 && (
              <div className="a5-page-no">
                Page {pageIdx + 1} of {pages.length}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
