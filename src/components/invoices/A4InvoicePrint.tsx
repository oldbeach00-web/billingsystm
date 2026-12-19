"use client";

import { useState, useEffect, useMemo, useRef } from "react";
import { db } from "@/lib/db";
import { X, Printer } from "lucide-react";
import { formatCurrency, formatDate, cn } from "@/lib/utils";
import { amountInWords, billTitle, gstSummary, splitGst } from "@/lib/billing";
import {
  breakdownLine,
  breakdownTotals,
  gstRateText,
  paginateBlocks,
  type BreakdownLine,
} from "@/lib/invoiceBreakdown";
import { sampleShopFields } from "@/lib/shopDetails";
import { withSavedBuyer, withSavedSeller } from "@/lib/savedDetails";
import type {
  Invoice,
  Customer,
  InvoiceItem,
  Product,
} from "@/types/database";
import { A5InvoiceSheets, a5Rows } from "@/components/invoices/A5InvoiceSheets";
import { returnSettlements } from "@/lib/returns";
import { ThermalReceipt, printThermalReceipt, useInvoicePayments } from "@/components/invoices/ThermalReceipt";

export interface ShopDetails {
  name: string;
  address: string;
  phone: string;
  email: string;
  logo?: string;
  /** Printed on invoices that charge GST */
  gstin?: string;
  footer?: string;
  terms?: string;
}

// Shop identity is never invented: missing details print blank and the
// preview shows a warning until they're filled in under Settings.
export const DEFAULT_SHOP_DETAILS: ShopDetails = {
  name: "",
  address: "",
  phone: "",
  email: "",
  logo: "",
  footer: "Thank you for your business!",
  terms:
    "1. Goods once sold will not be taken back or exchanged.\n2. Payment is due within agreed payment terms.",
};

interface A4InvoicePrintProps {
  invoice: Invoice & {
    customer?: Customer;
    items?: PrintItem[];
  };
  shopDetails?: ShopDetails;
  onClose: () => void;
}

// Each item prints as a small "Details | Amount" block. A4 sheets are filled
// by measured height in the print window (px at 96 dpi; an A4 sheet with
// 12 mm margins holds 1032 px): each row of a block is ~17.4 px plus 4 px of
// padding, and a long first line wraps at about 75 characters. Measured on
// 19 Dec 2026: header 82, bill-to boxes 99, table heading 27, "continued"
// line 16, page number 14, totals with words and notes 177, terms and
// signature 60, 12 px between sections. Each sheet keeps ~20 px spare for
// longer addresses and wrapping.
const A4_ROW = 17.4;
const lines = (text: string | null | undefined, perLine: number) =>
  String(text ?? "")
    .split("\n")
    .reduce((n, part) => n + Math.max(1, Math.ceil(part.length / perLine)), 0);
const a4BlockSize = (b: BreakdownLine) => {
  const firstLine = `${b.description} · HSN: ${b.hsn_sac ?? ""} · Qty ${b.quantity} ${b.unit} × ₹${b.unit_price.toFixed(2)}`;
  return A4_ROW * (b.rows + lines(firstLine, 75) - 1) + 4;
};
function a4Budget(details: {
  shopAddress?: string | null;
  customerAddress?: string | null;
  notes?: string | null;
  terms?: string | null;
  /** rows of the GST summary printed beside the totals */
  summaryRows?: number;
  /** extra rows in the totals table (returned, refunded) */
  extraTotalsRows?: number;
}) {
  // every extra line of the shop's address makes each sheet's header taller
  const headerExtra = 16 * Math.max(0, lines(details.shopAddress, 55) - 1);
  const billToExtra = 16 * Math.max(0, lines(details.customerAddress, 50) - 1);
  // words, notes and the GST summary sit beside the totals table (~177 px, ~19 px a
  // row more for each extra row); only what goes past it makes the block taller
  const summaryRows = details.summaryRows ?? 0;
  const leftColumn =
    34 +
    (details.notes ? 8 + 15 + 17 * lines(details.notes, 60) : 0) +
    (summaryRows > 0 ? 8 + 17 * (summaryRows + 1) : 0);
  const notesExtra = Math.max(0, leftColumn - 177 - 19 * (details.extraTotalsRows ?? 0)) + 19 * (details.extraTotalsRows ?? 0);
  const termsExtra = 15 * Math.max(0, lines(details.terms, 70) - 2);
  return {
    size: a4BlockSize,
    first: 726 - headerExtra - billToExtra,
    rest: 837 - headerExtra,
    totals: 240 + notesExtra + termsExtra,
  };
}
const A5_BUDGET = {
  // each item also has a quantity × rate line, and a long name takes two lines
  size: (b: BreakdownLine) => a5Rows(b),
  first: 34,
  rest: 34,
  totals: 12,
};

export type PrintBlock = BreakdownLine & { sl: number };

type PaperSize = "A4" | "A5" | "80mm";
const PAPER_LABELS: Record<PaperSize, string> = { A4: "A4", A5: "A5", "80mm": "3\" (80mm)" };
const PAPER_TITLES: Record<PaperSize, string> = {
  A4: "Print on A4 paper",
  A5: "Print on A5 paper",
  "80mm": "Print a receipt on a 3-inch (80mm) thermal roll",
};
const PAPER_SIZE_KEY = "invoice_print_paper_size";

type PrintItem = InvoiceItem & { product?: Product };

type SettingRow = {
  key: string;
  value: string | number;
};

export function A4InvoicePrint({
  invoice: rawInvoice,
  shopDetails: initialShopDetails,
  onClose,
}: A4InvoicePrintProps) {
  // A reprint shows the customer as they were when the bill was made
  const invoice = useMemo(() => withSavedBuyer(rawInvoice), [rawInvoice]);
  const printRef = useRef<HTMLDivElement>(null);

  // Remembered per device, since each counter has its own printer and paper
  const [paperSize, setPaperSize] = useState<PaperSize>("A4");

  useEffect(() => {
    try {
      const saved = localStorage.getItem(PAPER_SIZE_KEY);
      if (saved === "A5" || saved === "80mm") {
        setTimeout(() => setPaperSize(saved), 0);
      }
    } catch {
      // Storage blocked: stay on A4
    }
  }, []);

  const choosePaperSize = (size: PaperSize) => {
    setPaperSize(size);
    try {
      localStorage.setItem(PAPER_SIZE_KEY, size);
    } catch {
      // Storage blocked: the choice just isn't remembered
    }
  };

  // Sales returns (credit notes) against this invoice
  const [returnInfo, setReturnInfo] = useState<{ settled: number; total: number; refunded: number; numbers: string[] } | null>(null);
  useEffect(() => {
    let cancelled = false;
    returnSettlements("sales", [invoice.id]).then((r) => {
      if (!cancelled) setReturnInfo(r[invoice.id] ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [invoice.id]);

  // Payment methods for the receipt's "Paid" line (loaded only for 80mm)
  const payments = useInvoicePayments(invoice.id, paperSize === "80mm");
  const thermalLoading = paperSize === "80mm" && payments === null;

  const [shopDetails, setShopDetails] = useState<ShopDetails>(() =>
    withSavedSeller(initialShopDetails || DEFAULT_SHOP_DETAILS, rawInvoice.seller_details)
  );

  useEffect(() => {
    const loadShopDetails = async () => {
      const result = await db.from("settings").select("*");

      const data = result.data as SettingRow[] | null;

      if (data && data.length > 0) {
        const settingsMap: Record<string, string | number> = {};

        data.forEach((row) => {
          settingsMap[String(row.key)] = row.value;
        });

        setShopDetails(withSavedSeller({
          name: String(
            settingsMap.shop_name || DEFAULT_SHOP_DETAILS.name
          ),
          address: String(
            settingsMap.shop_address || DEFAULT_SHOP_DETAILS.address
          ),
          phone: String(
            settingsMap.shop_phone || DEFAULT_SHOP_DETAILS.phone
          ),
          email: String(
            settingsMap.shop_email || DEFAULT_SHOP_DETAILS.email
          ),
          logo: String(settingsMap.shop_logo || ""),
          gstin: String(settingsMap.shop_gstin || "").trim(),
          footer:
            settingsMap.invoice_footer != null
              ? String(settingsMap.invoice_footer)
              : DEFAULT_SHOP_DETAILS.footer,
          terms:
            settingsMap.terms_and_conditions != null
              ? String(settingsMap.terms_and_conditions)
              : DEFAULT_SHOP_DETAILS.terms,
        }, invoice.seller_details));
      }
    };

    void loadShopDetails();
  }, [invoice.seller_details]);

  // 80mm thermal roll: printed by the shared receipt printer
  const handleThermalPrint = () => {
    if (!printRef.current) return;
    printThermalReceipt(printRef.current.innerHTML, String(invoice.invoice_number));
  };

  const handlePrint = () => {
    if (paperSize === "80mm") {
      handleThermalPrint();
      return;
    }
    if (!printRef.current) return;

    const printContents = printRef.current.innerHTML;
    const appStyles = Array.from(
      document.querySelectorAll('link[rel="stylesheet"], style')
    )
      .map((el) => el.outerHTML)
      .join("\n");
    const safeTitle = String(invoice.invoice_number).replace(/[^A-Za-z0-9/_-]/g, "");

    const win = window.open(
      "",
      "_blank",
      "width=900,height=700"
    );

    if (!win) return;

    win.document.write(`
      <!DOCTYPE html>
      <html>
        <head>
          <title>Invoice_${safeTitle}</title>
          ${appStyles}
          <style>
            ${paperSize === "A5" ? "@page { size: A5; margin: 0; }" : "@page { size: A4; margin: 12mm; }"}
            * { margin: 0; padding: 0; box-sizing: border-box; }
            body { font-family: 'Helvetica Neue', Arial, sans-serif; font-size: 12px; color: #1f2937; line-height: 1.4; }
            .a4-page { min-height: 0 !important; margin: 0 !important; padding: 0 !important; border: 0 !important; border-radius: 0 !important; box-shadow: none !important; break-after: page; page-break-after: always; }
            .a4-page:last-child { break-after: auto; page-break-after: auto; }
            .header-table { width: 100%; border-bottom: 2px solid #4f46e5; padding-bottom: 15px; margin-bottom: 20px; }
            .shop-title { font-size: 20px; font-weight: bold; color: #4f46e5; text-transform: uppercase; }
            .inv-title { font-size: 24px; font-weight: bold; color: #111827; text-align: right; letter-spacing: 0.05em; }
            .details-grid { width: 100%; margin-bottom: 20px; }
            .box { background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 6px; padding: 12px; }
            .box-title { font-size: 10px; font-weight: bold; color: #6b7280; text-transform: uppercase; margin-bottom: 6px; }
            table.items { width: 100%; border-collapse: collapse; }
            table.items th { background: #4f46e5; color: #ffffff; padding: 6px 6px; white-space: nowrap; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; text-align: left; }
            table.items td { padding: 1px 6px; font-size: 11px; }
            table.items tbody { border-bottom: 1px solid #e5e7eb; }
            table.items tbody tr:first-child td { padding-top: 4px; }
            table.items tbody tr:last-child td { padding-bottom: 4px; }
                        .text-right { text-align: right; }
            .text-center { text-align: center; }
            .totals-table { width: 300px; font-size: 11px; }
            .totals-table td { padding: 2px 8px; }
            table.gst-sum { border-collapse: collapse; font-size: 10px; }
            table.gst-sum th, table.gst-sum td { padding: 1px 6px; border: 1px solid #e5e7eb; text-align: right; }
            table.gst-sum th:first-child, table.gst-sum td:first-child { text-align: left; }
            .total-row { font-weight: bold; font-size: 14px; border-top: 2px solid #111827; border-bottom: 2px solid #111827; }
            .badge { display: inline-block; padding: 4px 10px; border-radius: 9999px; font-size: 10px; font-weight: bold; text-transform: uppercase; }
            .badge-paid { background: #d1fae5; color: #065f46; }
            .badge-partial { background: #fef3c7; color: #92400e; }
            .badge-due { background: #fee2e2; color: #991b1b; }
            .footer { margin-top: 30px; border-top: 1px solid #e5e7eb; pt: 15px; font-size: 10px; color: #6b7280; width: 100%; }
            .sig-box { text-align: right; margin-top: 40px; }
          </style>
        </head>
        <body>
          ${printContents}
        </body>
      </html>
    `);

    win.document.close();
    win.focus();

    // Give the copied stylesheets time to load before printing
    setTimeout(() => {
      win.print();
      win.close();
    }, 600);
  };

  const status = invoice.status || "due";

  const statusLabel =
    status === "paid"
      ? "PAID"
      : status === "partially_paid"
      ? "PARTIALLY PAID"
      : status === "sent" || status === "due"
      ? "DUE"
      : status.toUpperCase();

  const isCancelled = status === "cancelled";
  const isDraft = status === "draft";

  // money actually paid (a return that settled the bill is shown separately)
  const paidAmt = Math.round((Number(invoice.amount_paid || 0) - (returnInfo?.settled ?? 0)) * 100) / 100;
  const totalAmt = Number(invoice.total_amount || 0);

  const balanceAmt = isCancelled
    ? 0
    : Number(invoice.amount_due ?? Math.max(0, totalAmt - paidAmt));

  // CGST + SGST within the shop's state, IGST across states
  // (invoice.supply_type, set when billed).
  const gstTotal = Number(invoice.tax_amount || 0);
  const hasGst = gstTotal > 0;
  // Bills from 2026-12-19 on: prices include GST. Older bills: GST on top.
  const inclusive = Boolean(invoice.prices_include_gst);

  const missingShopDetails = [
    !shopDetails.name && "shop name",
    !shopDetails.address && "address",
  ].filter(Boolean) as string[];
  const sampleDetails = sampleShopFields(shopDetails);

  const items = invoice.items ?? [];
  const blocks: PrintBlock[] = items.map((item, i) => ({
    ...breakdownLine(
      {
        ...item,
        sku: item.product?.sku ?? null,
        unit: item.product?.unit_of_measure ?? "",
      },
      inclusive,
      invoice.supply_type,
      i
    ),
    sl: i + 1,
  }));
  const totals = breakdownTotals(blocks, totalAmt, gstTotal, invoice.supply_type);
  // GST and HSN summary for GST bills, beside the totals
  const gstRows = hasGst ? gstSummary(blocks) : [];
  const inter = invoice.supply_type === "inter";
  const pages = paginateBlocks(
    blocks,
    a4Budget({
      shopAddress: shopDetails.address,
      customerAddress: invoice.customer?.billing_address,
      notes: invoice.notes,
      terms: shopDetails.terms || DEFAULT_SHOP_DETAILS.terms,
      summaryRows: gstRows.length,
      extraTotalsRows: (returnInfo && returnInfo.total > 0 ? 1 : 0) + (returnInfo && returnInfo.refunded > 0 ? 1 : 0),
    })
  );
  // A5: returned/refunded rows add to the totals; the GST summary beside them only
  // when it is taller than the totals table (~7 rows; summary rows are ~0.8 of a row)
  const a5ExtraRows = (returnInfo && returnInfo.total > 0 ? 1 : 0) + (returnInfo && returnInfo.refunded > 0 ? 1 : 0);
  const a5Pages = paginateBlocks(blocks, {
    ...A5_BUDGET,
    totals: A5_BUDGET.totals + a5ExtraRows + Math.max(0, Math.ceil((gstRows.length + 1) * 0.8) - 7 - a5ExtraRows),
  });

  const logoUrl = /^https:\/\//i.test(shopDetails.logo ?? "") ? shopDetails.logo : "";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
      <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-2xl w-full max-w-4xl max-h-[92vh] flex flex-col">
        {/* Modal Toolbar */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 rounded-t-2xl">
          <div className="flex items-center gap-3">
            <h3 className="text-lg font-bold text-gray-900 dark:text-white">
              Invoice #{invoice.invoice_number}
            </h3>

            <span
              className={cn(
                "px-2.5 py-0.5 rounded-full text-xs font-bold uppercase",
                status === "paid" &&
                  "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-400",
                status === "partially_paid" &&
                  "bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-400",
                (status === "due" || status === "sent") &&
                  "bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400"
              )}
            >
              {statusLabel}
            </span>
          </div>

          <div className="flex items-center gap-3">
            <div className="flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden text-sm font-medium">
              {(["A4", "A5", "80mm"] as PaperSize[]).map((size) => (
                <button
                  key={size}
                  onClick={() => choosePaperSize(size)}
                  className={cn(
                    "px-3 py-2 transition-colors",
                    paperSize === size
                      ? "bg-indigo-600 text-white"
                      : "bg-white dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-600"
                  )}
                  title={PAPER_TITLES[size]}
                >
                  {PAPER_LABELS[size]}
                </button>
              ))}
            </div>

            <button
              onClick={handlePrint}
              disabled={thermalLoading}
              className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 transition-colors shadow disabled:opacity-60 disabled:cursor-wait"
            >
              <Printer className="w-4 h-4" />
              {paperSize === "80mm" ? "Print Receipt (80mm)" : "Print / Reprint Invoice"}
            </button>

            <button
              onClick={onClose}
              className="p-2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 rounded-lg"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {missingShopDetails.length > 0 && (
          <div className="px-6 py-3 text-sm bg-amber-50 text-amber-800 border-b border-amber-200">
            This invoice is missing your {missingShopDetails.join(", ")}. Add
            them in Settings before giving it to a customer.
          </div>
        )}

        {sampleDetails.length > 0 && (
          <div className="px-6 py-3 text-sm bg-amber-50 text-amber-800 border-b border-amber-200">
            Your shop {sampleDetails.join(", ")} {sampleDetails.length > 1 ? "are" : "is"} still the
            sample value. Enter your real details in Settings before giving bills to customers.
          </div>
        )}

        {/* A4 Document Wrapper: item blocks are spread over as many sheets as needed */}
        <div className="overflow-y-auto flex-1 p-6 bg-gray-100 dark:bg-gray-950 flex justify-center">
          {paperSize === "80mm" ? (
            <div ref={printRef}>
              <ThermalReceipt
                invoice={invoice}
                shopDetails={shopDetails}
                inclusive={inclusive}
                payments={payments}
                returnInfo={returnInfo ?? undefined}
              />
            </div>
          ) : paperSize === "A5" ? (
            <div ref={printRef}>
              <A5InvoiceSheets
                invoice={invoice}
                shopDetails={shopDetails}
                pages={a5Pages}
                totals={totals}
                inclusive={inclusive}
                returnInfo={returnInfo ?? undefined}
              />
            </div>
          ) : (
            <div ref={printRef} className="w-full max-w-[210mm] space-y-6">
              {pages.map((pageItems, pageIdx) => {
                const isFirstPage = pageIdx === 0;
                const isLastPage = pageIdx === pages.length - 1;

                return (
                  <div
                    key={pageIdx}
                    className="a4-page bg-white text-gray-900 p-8 shadow-xl rounded-lg border border-gray-200 space-y-3 flex flex-col"
                    style={{ minHeight: "297mm" }}
                  >
                    {/* Header: Shop Details & Title */}
                    <div className="flex justify-between items-start border-b-2 border-indigo-600 pb-2">
                      <div className="flex gap-3 items-start">
                        {logoUrl && (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={logoUrl}
                            alt=""
                            className="h-14 w-auto object-contain"
                            referrerPolicy="no-referrer"
                          />
                        )}
                        <div>
                        <h1 className="text-xl font-black text-indigo-600 tracking-wide uppercase">
                          {shopDetails.name}
                        </h1>

                        <p className="text-xs text-gray-600 max-w-sm">
                          {shopDetails.address}
                        </p>

                        {(shopDetails.phone || shopDetails.email) && (
                          <p className="text-xs text-gray-600">
                            {[
                              shopDetails.phone && `Phone: ${shopDetails.phone}`,
                              shopDetails.email && `Email: ${shopDetails.email}`,
                            ]
                              .filter(Boolean)
                              .join(" | ")}
                          </p>
                        )}

                        {shopDetails.gstin && (
                          <p className="text-xs font-semibold text-gray-700">
                            GSTIN: {shopDetails.gstin}
                          </p>
                        )}
                        </div>
                      </div>

                      <div className="text-right">
                        <h2 className="text-xl font-bold text-gray-900 tracking-wider">
                          {billTitle(isDraft, hasGst, shopDetails.gstin)}
                        </h2>
                        <p
                          data-bill-type
                          className={cn(
                            "text-xs font-bold uppercase tracking-wider",
                            invoice.price_type === "wholesale" ? "text-amber-700" : "text-gray-500"
                          )}
                        >
                          {invoice.price_type === "wholesale" ? "Wholesale" : "Retail"} bill
                        </p>

                        {isDraft && (
                          <p className="text-[10px] font-bold text-red-600 uppercase">
                            Not a valid invoice
                          </p>
                        )}

                        {isCancelled && (
                          <p className="text-sm font-black text-red-600 uppercase tracking-widest">
                            Cancelled
                          </p>
                        )}

                        <p className="text-sm font-semibold text-indigo-600">
                          #{invoice.invoice_number}
                        </p>

                        <p className="text-xs text-gray-600">
                          <span className="font-semibold text-gray-800">Date:</span>{" "}
                          {formatDate(invoice.issue_date)}
                          <span className="font-semibold text-gray-800"> · Due:</span>{" "}
                          {formatDate(invoice.due_date)}
                        </p>
                      </div>
                    </div>

                    {/* Customer & Bill Details (first page only) */}
                    {isFirstPage && (
                    <div className="grid grid-cols-2 gap-4">
                      <div className="bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 text-xs">
                        <p className="font-bold text-gray-500 uppercase tracking-wider text-[10px] mb-1">
                          Billed To (Customer)
                        </p>

                        <p className="font-bold text-sm text-gray-900">
                          {invoice.customer?.name || "Walk-in Customer"}
                        </p>

                        {invoice.customer?.phone && (
                          <p className="text-gray-600">
                            Phone: {invoice.customer.phone}
                          </p>
                        )}

                        {invoice.customer?.billing_address && (
                          <p className="text-gray-600 mt-0.5">
                            Address: {invoice.customer.billing_address}
                          </p>
                        )}

                        {invoice.customer?.gstin && (
                          <p className="text-gray-600 mt-0.5">
                            GSTIN: {invoice.customer.gstin}
                          </p>
                        )}

                        {hasGst && invoice.place_of_supply && (
                          <p className="text-gray-600 mt-0.5">
                            Place of supply: {invoice.place_of_supply}
                          </p>
                        )}
                      </div>

                      <div className="bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 text-xs flex flex-col justify-between">
                        <div>
                          <p className="font-bold text-gray-500 uppercase tracking-wider text-[10px] mb-1">
                            Invoice Status
                          </p>

                          <div className="flex items-center gap-2">
                            <span
                              className={cn(
                                "badge px-3 py-1 rounded-full text-xs font-bold uppercase",
                                status === "paid" &&
                                  "badge-paid bg-emerald-100 text-emerald-800",
                                status === "partially_paid" &&
                                  "badge-partial bg-amber-100 text-amber-800",
                                (status === "due" || status === "sent" || isCancelled) &&
                                  "badge-due bg-red-100 text-red-800",
                                isDraft && "bg-gray-100 text-gray-700"
                              )}
                            >
                              {statusLabel}
                            </span>
                          </div>
                        </div>

                        <div className="mt-1 text-right">
                          <p className="text-[10px] text-gray-500 uppercase font-semibold">
                            Total Amount
                          </p>

                          <p className="text-base font-black text-indigo-600">
                            {formatCurrency(totalAmt)}
                          </p>
                        </div>
                      </div>
                    </div>

                    )}

                    {/* Items: one "Details | Amount" block per item */}
                    <div className="overflow-hidden border border-gray-200 rounded-lg">
                      <table className="items w-full text-xs" data-breakdown>
                        <thead>
                          <tr className="bg-indigo-600 text-white font-semibold">
                            <th className="py-2 px-2 text-center w-12 whitespace-nowrap">SL</th>
                            <th className="py-2 px-2 text-left">Details</th>
                            <th className="py-2 px-2 text-right w-32">Amount</th>
                          </tr>
                        </thead>

                        {pageItems.length > 0 ? (
                          pageItems.map((b) => (
                            <tbody key={b.key} data-item={b.description} className="border-b border-gray-200 last:border-b-0">
                              <tr>
                                <td className="pt-1.5 px-2 text-gray-500 text-center align-top">{b.sl}</td>
                                <td className="pt-1.5 px-2">
                                  <span className="font-semibold text-gray-900">{b.description}</span>
                                  {b.hsn_sac && (
                                    <span className="text-[10px] text-gray-500"> · HSN: {b.hsn_sac}</span>
                                  )}
                                  <span className="text-gray-600">
                                    {" "}· Qty {b.quantity}{b.unit ? ` ${b.unit}` : ""} × {formatCurrency(b.unit_price)}
                                  </span>
                                </td>
                                <td className="pt-1.5 px-2 text-right font-medium text-gray-900">
                                  {formatCurrency(b.gross)}
                                </td>
                              </tr>
                              {b.lineDiscount > 0 && (
                                <tr className="text-red-600">
                                  <td />
                                  <td className="px-2 pl-5">Discount ({b.discountLabel})</td>
                                  <td className="px-2 text-right">- {formatCurrency(b.lineDiscount)}</td>
                                </tr>
                              )}
                              {b.overallShare > 0 && (
                                <tr className="text-red-600">
                                  <td />
                                  <td className="px-2 pl-5">Bill discount (share)</td>
                                  <td className="px-2 text-right">- {formatCurrency(b.overallShare)}</td>
                                </tr>
                              )}
                              {b.tax_rate > 0 && (
                                <>
                                  <tr className="text-gray-700">
                                    <td />
                                    <td className="px-2 pl-5">Taxable value (excl. GST)</td>
                                    <td className="px-2 text-right">{formatCurrency(b.taxable)}</td>
                                  </tr>
                                  <tr className="text-gray-700">
                                    <td />
                                    <td className="px-2 pl-5">
                                      GST {b.tax_rate}% {inclusive ? "included" : "added"}
                                      <span className="text-[10px] text-gray-500">
                                        {" "}({gstRateText(b.tax_rate, invoice.supply_type)}
                                        {invoice.supply_type === "inter"
                                          ? ""
                                          : `: ${formatCurrency(b.cgst)} + ${formatCurrency(b.sgst)}`})
                                      </span>
                                    </td>
                                    <td className="px-2 text-right">
                                      {inclusive ? "" : "+ "}
                                      {formatCurrency(b.tax)}
                                    </td>
                                  </tr>
                                </>
                              )}
                              <tr>
                                <td />
                                <td className="pb-1.5 px-2 pl-5 font-semibold text-gray-900">Item total</td>
                                <td className="pb-1.5 px-2 text-right font-bold text-gray-900">
                                  {formatCurrency(b.total)}
                                </td>
                              </tr>
                            </tbody>
                          ))
                        ) : (
                          <tbody>
                            <tr>
                              <td colSpan={3} className="py-4 text-center text-gray-400">
                                No line items found.
                              </td>
                            </tr>
                          </tbody>
                        )}
                      </table>
                    </div>

                    {!isLastPage && (
                      <p className="text-xs text-right italic text-gray-500">
                        Continued on next page…
                      </p>
                    )}

                    {isLastPage && (
                      <>
                      {/* Totals Summary, with the amount in words and notes beside it */}
                      <div className="flex justify-between items-start gap-4 pt-1">
                        <div className="flex-1 min-w-0 text-xs space-y-2">
                          <p className="text-gray-800">
                            <span className="font-semibold">Amount in words: </span>
                            {amountInWords(totalAmt)}
                          </p>

                          {invoice.notes && (
                            <div>
                              <p className="font-bold text-gray-500 uppercase text-[10px]">
                                Notes / Instructions
                              </p>

                              <p className="text-gray-700 whitespace-pre-line">
                                {invoice.notes}
                              </p>
                            </div>
                          )}

                          {gstRows.length > 0 && (
                            <table className="gst-sum" data-gst-summary>
                              <thead>
                                <tr>
                                  <th>HSN/SAC</th>
                                  <th>GST %</th>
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
                                      <td>{r.rate}%</td>
                                      <td>{formatCurrency(r.taxable)}</td>
                                      {inter ? <td>{formatCurrency(s.igst)}</td> : (<><td>{formatCurrency(s.cgst)}</td><td>{formatCurrency(s.sgst)}</td></>)}
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          )}
                        </div>

                        <table className="totals-table text-xs border border-gray-200 rounded-lg overflow-hidden bg-gray-50">
                          <tbody>
                            <tr>
                              <td className="text-gray-600 font-medium">
                                Subtotal (Qty × Price):
                              </td>
                              <td className="text-right font-semibold">
                                {formatCurrency(totals.subtotal)}
                              </td>
                            </tr>

                            {totals.discount > 0 && (
                              <tr>
                                <td className="text-red-600 font-medium">Discount:</td>
                                <td className="text-right font-semibold text-red-600">
                                  - {formatCurrency(totals.discount)}
                                </td>
                              </tr>
                            )}

                            {hasGst && (
                              <>
                                <tr>
                                  <td className="text-gray-600 font-medium">
                                    Taxable value (excl. GST):
                                  </td>
                                  <td className="text-right font-semibold">
                                    {formatCurrency(totals.taxable)}
                                  </td>
                                </tr>
                                {invoice.supply_type === "inter" ? (
                                  <tr>
                                    <td className="text-gray-600 font-medium">IGST:</td>
                                    <td className="text-right font-semibold">
                                      {formatCurrency(totals.igst)}
                                    </td>
                                  </tr>
                                ) : (
                                  <>
                                    <tr>
                                      <td className="text-gray-600 font-medium">CGST:</td>
                                      <td className="text-right font-semibold">
                                        {formatCurrency(totals.cgst)}
                                      </td>
                                    </tr>
                                    <tr>
                                      <td className="text-gray-600 font-medium">SGST:</td>
                                      <td className="text-right font-semibold">
                                        {formatCurrency(totals.sgst)}
                                      </td>
                                    </tr>
                                  </>
                                )}
                                <tr>
                                  <td className="text-gray-600 font-medium">
                                    {inclusive ? "Total GST (included):" : "Total GST (added):"}
                                  </td>
                                  <td className="text-right font-semibold">
                                    {formatCurrency(totals.gst)}
                                  </td>
                                </tr>
                              </>
                            )}

                            <tr className="border-t border-gray-300 font-bold bg-white text-sm" data-final>
                              <td className="text-gray-900 py-2">
                                Final Amount:
                              </td>

                              <td className="text-right text-indigo-600 py-2">
                                {formatCurrency(totals.final)}
                              </td>
                            </tr>

                            {returnInfo && returnInfo.total > 0 && (
                              <tr className="text-rose-700">
                                <td className="font-semibold">
                                  Returned ({returnInfo.numbers.join(", ")}):
                                </td>
                                <td className="text-right font-bold">
                                  {formatCurrency(returnInfo.total)}
                                </td>
                              </tr>
                            )}

                            {returnInfo && returnInfo.refunded > 0 && (
                              <tr className="text-rose-700">
                                <td className="font-semibold">Refunded to customer:</td>
                                <td className="text-right font-bold">
                                  {formatCurrency(returnInfo.refunded)}
                                </td>
                              </tr>
                            )}

                            <tr className="text-emerald-700">
                              <td className="font-semibold">
                                Paid Amount:
                              </td>

                              <td className="text-right font-bold">
                                {formatCurrency(paidAmt)}
                              </td>
                            </tr>

                            <tr className="text-amber-800 bg-amber-50 font-bold border-t border-amber-200">
                              <td className="py-1.5">
                                Balance Amount:
                              </td>

                              <td className="text-right py-1.5">
                                {formatCurrency(balanceAmt)}
                              </td>
                            </tr>
                          </tbody>
                        </table>
                      </div>

                      {/* Footer Signatory & Terms */}
                      <div className="pt-2 border-t border-gray-200 flex justify-between items-end text-[10px] text-gray-500">
                        <div>
                          <p className="font-bold text-gray-700 mb-1">
                            Terms &amp; Conditions:
                          </p>

                          <p className="whitespace-pre-line">
                            {shopDetails.terms ||
                              DEFAULT_SHOP_DETAILS.terms}
                          </p>

                          <p className="mt-1 text-indigo-600 font-semibold">
                            {shopDetails.footer ||
                              DEFAULT_SHOP_DETAILS.footer}
                          </p>
                        </div>

                        <div className="text-center w-48">
                          <div className="h-8 border-b border-gray-400 mb-1"></div>

                          <p className="font-bold text-gray-800">
                            For {shopDetails.name || "the supplier"}
                          </p>

                          <p className="text-[9px] text-gray-400">
                            (Authorised Signatory)
                          </p>
                        </div>
                      </div>
                      </>
                    )}

                    {pages.length > 1 && (
                      <p className="mt-auto pt-2 text-[10px] text-center text-gray-400">
                        Page {pageIdx + 1} of {pages.length}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
