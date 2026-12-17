"use client";

import { useState, useEffect, useRef } from "react";
import { db } from "@/lib/db";
import { X, Printer } from "lucide-react";
import { formatCurrency, formatDate, cn } from "@/lib/utils";
import { amountInWords, round2, splitGst } from "@/lib/billing";
import { sampleShopFields } from "@/lib/shopDetails";
import type {
  Invoice,
  Customer,
  InvoiceItem,
  Product,
} from "@/types/database";
import { A5InvoiceSheets } from "@/components/invoices/A5InvoiceSheets";
import { returnSettlements } from "@/lib/returns";
import { ThermalReceipt, useInvoicePayments } from "@/components/invoices/ThermalReceipt";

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

// Printed sheets hold at most this many items; the rest continue on the next page
const ITEMS_PER_PAGE = 20;

type PaperSize = "A4" | "A5" | "80mm";
const PAPER_LABELS: Record<PaperSize, string> = { A4: "A4", A5: "A5", "80mm": "3\" (80mm)" };
const PAPER_TITLES: Record<PaperSize, string> = {
  A4: "Print on A4 paper",
  A5: "Print on A5 paper",
  "80mm": "Print a receipt on a 3-inch (80mm) thermal roll",
};
const PAPER_SIZE_KEY = "invoice_print_paper_size";

type PrintItem = InvoiceItem & { product?: Product };

// Everything taken off the line: its own discount plus its share of any
// overall bill discount, so Qty × Rate − Discount = Total on every row.
// GST is added after the discounts, so it's taken out of the total first.
function lineDiscount(item: PrintItem): number {
  const gross = Number(item.quantity) * Number(item.unit_price);
  const net = Number(item.total_amount) - Number(item.tax_amount || 0);
  return Math.max(0, Math.round((gross - net) * 100) / 100);
}

type SettingRow = {
  key: string;
  value: string | number;
};

export function A4InvoicePrint({
  invoice,
  shopDetails: initialShopDetails,
  onClose,
}: A4InvoicePrintProps) {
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
  const [returnInfo, setReturnInfo] = useState<{ settled: number; total: number; numbers: string[] } | null>(null);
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

  const [shopDetails, setShopDetails] = useState<ShopDetails>(
    initialShopDetails || DEFAULT_SHOP_DETAILS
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

        setShopDetails({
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
        });
      }
    };

    void loadShopDetails();
  }, []);

  // 80mm thermal roll: the receipt carries its own styles, and the page is
  // exactly as long as the receipt, so the printer feeds no blank paper.
  const handleThermalPrint = () => {
    if (!printRef.current) return;

    const printContents = printRef.current.innerHTML;
    const safeTitle = String(invoice.invoice_number).replace(/[^A-Za-z0-9/_-]/g, "");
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
            table.items { width: 100%; border-collapse: collapse; margin-bottom: 20px; }
            table.items th { background: #4f46e5; color: #ffffff; padding: 6px 6px; white-space: nowrap; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; text-align: left; }
            table.items td { padding: 4px 6px; border-bottom: 1px solid #e5e7eb; font-size: 11px; }
            table.items tr:nth-child(even) { background: #f9fafb; }
            .text-right { text-align: right; }
            .text-center { text-align: center; }
            .totals-table { width: 320px; margin-left: auto; margin-bottom: 20px; font-size: 12px; }
            .totals-table td { padding: 4px 8px; }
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

  // GST is added on top of the discounted amount: CGST + SGST within the
  // shop's state, IGST across states (invoice.supply_type, set when billed).
  const gstTotal = Number(invoice.tax_amount || 0);
  const hasGst = gstTotal > 0;
  const gst = splitGst(gstTotal, invoice.supply_type);
  const taxableAmt = round2(
    Number(invoice.subtotal || 0) - Number(invoice.discount_amount || 0)
  );

  const missingShopDetails = [
    !shopDetails.name && "shop name",
    !shopDetails.address && "address",
  ].filter(Boolean) as string[];
  const sampleDetails = sampleShopFields(shopDetails);

  const items = invoice.items ?? [];
  const pages: PrintItem[][] = [];
  for (let i = 0; i < items.length; i += ITEMS_PER_PAGE) {
    pages.push(items.slice(i, i + ITEMS_PER_PAGE));
  }
  if (pages.length === 0) pages.push([]);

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

        {/* A4 Document Wrapper: one sheet per ITEMS_PER_PAGE items */}
        <div className="overflow-y-auto flex-1 p-6 bg-gray-100 dark:bg-gray-950 flex justify-center">
          {paperSize === "80mm" ? (
            <div ref={printRef}>
              <ThermalReceipt
                invoice={invoice}
                shopDetails={shopDetails}
                lineDiscount={lineDiscount}
                payments={payments}
                returnInfo={returnInfo ?? undefined}
              />
            </div>
          ) : paperSize === "A5" ? (
            <div ref={printRef}>
              <A5InvoiceSheets
                invoice={invoice}
                shopDetails={shopDetails}
                pages={pages}
                itemsPerPage={ITEMS_PER_PAGE}
                lineDiscount={lineDiscount}
                returnInfo={returnInfo ?? undefined}
              />
            </div>
          ) : (
            <div ref={printRef} className="w-full max-w-[210mm] space-y-6">
              {pages.map((pageItems, pageIdx) => {
                const isFirstPage = pageIdx === 0;
                const isLastPage = pageIdx === pages.length - 1;
                const firstSlNo = pageIdx * ITEMS_PER_PAGE + 1;

                return (
                  <div
                    key={pageIdx}
                    className="a4-page bg-white text-gray-900 p-8 shadow-xl rounded-lg border border-gray-200 space-y-4 flex flex-col"
                    style={{ minHeight: "297mm" }}
                  >
                    {/* Header: Shop Details & Title */}
                    <div className="flex justify-between items-start border-b-2 border-indigo-600 pb-4">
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
                        <h1 className="text-2xl font-black text-indigo-600 tracking-wide uppercase">
                          {shopDetails.name}
                        </h1>

                        <p className="text-xs text-gray-600 mt-1 max-w-sm">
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

                        {hasGst && shopDetails.gstin && (
                          <p className="text-xs font-semibold text-gray-700">
                            GSTIN: {shopDetails.gstin}
                          </p>
                        )}
                        </div>
                      </div>

                      <div className="text-right">
                        <h2 className="text-2xl font-bold text-gray-900 tracking-wider">
                          {isDraft ? "DRAFT" : hasGst ? "TAX INVOICE" : "INVOICE"}
                        </h2>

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

                        <p className="text-sm font-semibold text-indigo-600 mt-1">
                          #{invoice.invoice_number}
                        </p>

                        <div className="mt-2 text-xs space-y-0.5 text-gray-600">
                          <p>
                            <span className="font-semibold text-gray-800">
                              Date:
                            </span>{" "}
                            {formatDate(invoice.issue_date)}
                          </p>

                          <p>
                            <span className="font-semibold text-gray-800">
                              Due Date:
                            </span>{" "}
                            {formatDate(invoice.due_date)}
                          </p>
                        </div>
                      </div>
                    </div>

                    {/* Customer & Bill Details (first page only) */}
                    {isFirstPage && (
                    <div className="grid grid-cols-2 gap-4">
                      <div className="bg-gray-50 border border-gray-200 rounded-lg p-3 text-xs">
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

                      <div className="bg-gray-50 border border-gray-200 rounded-lg p-3 text-xs flex flex-col justify-between">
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

                        <div className="mt-2 text-right">
                          <p className="text-[10px] text-gray-500 uppercase font-semibold">
                            Total Amount
                          </p>

                          <p className="text-lg font-black text-indigo-600">
                            {formatCurrency(totalAmt)}
                          </p>
                        </div>
                      </div>
                    </div>

                    )}

                    {/* Product Table */}
                    <div className="overflow-hidden border border-gray-200 rounded-lg">
                      <table className="items w-full text-xs">
                        <thead>
                          <tr className="bg-indigo-600 text-white font-semibold">
                            <th className="py-2 px-2 text-center w-14 whitespace-nowrap">SL. No.</th>
                            <th className="py-2 px-2 text-left">Item</th>
                            <th className="py-2 px-2 text-right w-14">Qty</th>
                            <th className="py-2 px-2 text-left w-14">Unit</th>
                            <th className="py-2 px-2 text-right w-24">Rate</th>
                            <th className="py-2 px-2 text-right w-24">Discount</th>
                            {hasGst && (
                              <th className="py-2 px-2 text-right w-24">GST</th>
                            )}
                            <th className="py-2 px-2 text-right w-28">Total</th>
                          </tr>
                        </thead>

                        <tbody className="divide-y divide-gray-200">
                          {pageItems.length > 0 ? (
                            pageItems.map((item, idx) => {
                              const discount = lineDiscount(item);

                              return (
                                <tr key={item.id || idx}>
                                  <td className="py-1.5 px-2 text-gray-500 text-center">
                                    {firstSlNo + idx}
                                  </td>

                                  <td className="py-1.5 px-2">
                                    <span className="font-semibold text-gray-900">
                                      {item.description}
                                    </span>

                                    {item.hsn_sac && (
                                      <span className="text-[10px] text-gray-500">
                                        {" "}· HSN: {item.hsn_sac}
                                      </span>
                                    )}

                                    {item.product?.sku && (
                                      <span className="text-[10px] text-gray-500">
                                        {" "}· SKU: {item.product.sku}
                                      </span>
                                    )}
                                  </td>

                                  <td className="py-1.5 px-2 text-right font-medium">
                                    {Number(item.quantity)}
                                  </td>

                                  <td className="py-1.5 px-2 text-gray-700">
                                    {item.product?.unit_of_measure || "—"}
                                  </td>

                                  <td className="py-1.5 px-2 text-right text-gray-700">
                                    {formatCurrency(Number(item.unit_price))}
                                  </td>

                                  <td className="py-1.5 px-2 text-right text-gray-700">
                                    {discount > 0 ? formatCurrency(discount) : "—"}
                                  </td>

                                  {hasGst && (
                                    <td className="py-1.5 px-2 text-right text-gray-700 whitespace-nowrap">
                                      {Number(item.tax_rate) > 0
                                        ? `${Number(item.tax_rate)}% · ${formatCurrency(Number(item.tax_amount))}`
                                        : "—"}
                                    </td>
                                  )}

                                  <td className="py-1.5 px-2 text-right font-bold text-gray-900">
                                    {formatCurrency(Number(item.total_amount))}
                                  </td>
                                </tr>
                              );
                            })
                          ) : (
                            <tr>
                              <td
                                colSpan={hasGst ? 8 : 7}
                                className="py-4 text-center text-gray-400"
                              >
                                No line items found.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>

                    {!isLastPage && (
                      <p className="text-xs text-right italic text-gray-500">
                        Continued on next page…
                      </p>
                    )}

                    {isLastPage && (
                      <>
                      {/* Totals Summary */}
                      <div className="flex justify-end pt-2">
                        <table className="totals-table text-xs border border-gray-200 rounded-lg overflow-hidden bg-gray-50">
                          <tbody>
                            <tr>
                              <td className="text-gray-600 font-medium">
                                Subtotal:
                              </td>

                              <td className="text-right font-semibold">
                                {formatCurrency(Number(invoice.subtotal || 0))}
                              </td>
                            </tr>

                            {Number(invoice.discount_amount || 0) > 0 && (
                              <tr>
                                <td className="text-red-600 font-medium">
                                  Discount:
                                </td>

                                <td className="text-right font-semibold text-red-600">
                                  - {formatCurrency(Number(invoice.discount_amount))}
                                </td>
                              </tr>
                            )}

                            {hasGst && (
                              <>
                                <tr>
                                  <td className="text-gray-600 font-medium">
                                    Taxable Amount:
                                  </td>
                                  <td className="text-right font-semibold">
                                    {formatCurrency(taxableAmt)}
                                  </td>
                                </tr>
                                {invoice.supply_type === "inter" ? (
                                  <tr>
                                    <td className="text-gray-600 font-medium">IGST:</td>
                                    <td className="text-right font-semibold">
                                      {formatCurrency(gst.igst)}
                                    </td>
                                  </tr>
                                ) : (
                                  <>
                                    <tr>
                                      <td className="text-gray-600 font-medium">CGST:</td>
                                      <td className="text-right font-semibold">
                                        {formatCurrency(gst.cgst)}
                                      </td>
                                    </tr>
                                    <tr>
                                      <td className="text-gray-600 font-medium">SGST:</td>
                                      <td className="text-right font-semibold">
                                        {formatCurrency(gst.sgst)}
                                      </td>
                                    </tr>
                                  </>
                                )}
                                <tr>
                                  <td className="text-gray-600 font-medium">
                                    Total GST:
                                  </td>
                                  <td className="text-right font-semibold">
                                    {formatCurrency(gstTotal)}
                                  </td>
                                </tr>
                              </>
                            )}

                            <tr className="border-t border-gray-300 font-bold bg-white text-sm">
                              <td className="text-gray-900 py-2">
                                Grand Total:
                              </td>

                              <td className="text-right text-indigo-600 py-2">
                                {formatCurrency(totalAmt)}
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

                      {/* Amount in words */}
                      <p className="text-xs text-gray-800">
                        <span className="font-semibold">Amount in words: </span>
                        {amountInWords(totalAmt)}
                      </p>

                      {invoice.notes && (
                        <div className="border-t border-gray-200 pt-3 text-xs">
                          <p className="font-bold text-gray-500 uppercase text-[10px]">
                            Notes / Instructions
                          </p>

                          <p className="text-gray-700 mt-0.5">
                            {invoice.notes}
                          </p>
                        </div>
                      )}

                      {/* Footer Signatory & Terms */}
                      <div className="pt-3 border-t border-gray-200 flex justify-between items-end text-[10px] text-gray-500">
                        <div>
                          <p className="font-bold text-gray-700 mb-1">
                            Terms &amp; Conditions:
                          </p>

                          <p className="whitespace-pre-line">
                            {shopDetails.terms ||
                              DEFAULT_SHOP_DETAILS.terms}
                          </p>

                          <p className="mt-2 text-indigo-600 font-semibold">
                            {shopDetails.footer ||
                              DEFAULT_SHOP_DETAILS.footer}
                          </p>
                        </div>

                        <div className="text-center w-48">
                          <div className="h-10 border-b border-gray-400 mb-1"></div>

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
