/**
 * Printable stock list (A4), opened in a new window and sent to the
 * browser's print dialog, where it can also be saved as a PDF.
 * Read-only: nothing is changed by printing.
 */
import { db } from "@/lib/db";
import { APP_TIME_ZONE } from "@/lib/billing";

export interface PrintableProduct {
  name: string;
  sku: string;
  category?: { name: string } | null;
  stock_quantity: number;
  min_stock_level: number;
  unit_of_measure: string;
  is_active: boolean;
}

/** The rule the Stock page uses: an active product at or below its minimum level is low. Archived products never are. */
export function isLowStock(p: Pick<PrintableProduct, "stock_quantity" | "min_stock_level"> & { is_active?: boolean | null }): boolean {
  if (p.is_active === false) return false;
  return Number(p.stock_quantity) <= Number(p.min_stock_level);
}

const escapeHtml = (value: unknown) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const qty = (value: number) =>
  new Intl.NumberFormat("en-IN", { maximumFractionDigits: 3 }).format(Number(value) || 0);

async function loadShop(): Promise<{ name: string; address: string; phone: string }> {
  try {
    const { data } = await db
      .from("settings")
      .select("key, value")
      .in("key", ["shop_name", "shop_address", "shop_phone"]);
    const rows = (data ?? []) as { key: string; value: unknown }[];
    const get = (k: string) => {
      const v = rows.find((r) => r.key === k)?.value;
      return typeof v === "string" ? v.trim() : "";
    };
    return { name: get("shop_name"), address: get("shop_address"), phone: get("shop_phone") };
  } catch {
    // Shop details are optional on the printout
    return { name: "", address: "", phone: "" };
  }
}

export function stockListHtml(
  products: PrintableProduct[],
  options: {
    lowStockOnly: boolean;
    search?: string;
    shop: { name: string; address: string; phone: string };
    printedAt?: Date;
  }
): string {
  const { lowStockOnly, search, shop } = options;
  const title = lowStockOnly ? "Low Stock List" : "Stock List – All Products";
  const printedAt = new Intl.DateTimeFormat("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZone: APP_TIME_ZONE,
  }).format(options.printedAt ?? new Date());
  const lowCount = products.filter(isLowStock).length;

  const rows = products
    .map((p, i) => {
      const low = isLowStock(p);
      const unit = escapeHtml(p.unit_of_measure);
      const shortBy = Math.max(0, Number(p.min_stock_level) - Number(p.stock_quantity));
      return `<tr class="${low ? "low" : ""}">
        <td class="num">${i + 1}</td>
        <td>${escapeHtml(p.name)}${p.is_active ? "" : ' <span class="muted">(inactive)</span>'}</td>
        <td>${escapeHtml(p.sku)}</td>
        <td>${escapeHtml(p.category?.name || "Uncategorized")}</td>
        <td class="num strong">${qty(p.stock_quantity)} ${unit}</td>
        <td class="num">${qty(p.min_stock_level)} ${unit}</td>
        ${lowStockOnly ? `<td class="num">${shortBy > 0 ? `${qty(shortBy)} ${unit}` : "–"}</td>` : ""}
        <td class="status">${low ? '<span class="badge low-badge">Low Stock</span>' : '<span class="badge ok-badge">Adequate</span>'}</td>
      </tr>`;
    })
    .join("");

  const filterNote = [
    lowStockOnly ? "Only products at or below their minimum stock level." : "All products.",
    search ? `Search: “${escapeHtml(search)}”.` : "",
  ]
    .filter(Boolean)
    .join(" ");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(title)}</title>
<style>
  @page { size: A4; margin: 12mm 10mm 14mm; @bottom-right { content: "Page " counter(page) " of " counter(pages); font: 9px Arial, sans-serif; color: #6b7280; } }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: "Helvetica Neue", Arial, sans-serif; font-size: 11px; color: #1f2937; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .head { text-align: center; border-bottom: 2px solid #4f46e5; padding-bottom: 8px; margin-bottom: 10px; }
  .shop { font-size: 18px; font-weight: bold; }
  .contact { font-size: 10px; color: #6b7280; margin-top: 2px; }
  h1 { font-size: 15px; margin: 8px 0 0; color: #4f46e5; text-transform: uppercase; letter-spacing: 0.04em; }
  .meta { display: flex; justify-content: space-between; gap: 12px; font-size: 10px; color: #4b5563; margin-bottom: 8px; }
  table { width: 100%; border-collapse: collapse; }
  thead { display: table-header-group; }
  tr { break-inside: avoid; page-break-inside: avoid; }
  th { background: #4f46e5; color: #fff; text-align: left; font-size: 10px; text-transform: uppercase; letter-spacing: 0.04em; padding: 5px 6px; white-space: nowrap; }
  td { padding: 4px 6px; border-bottom: 1px solid #e5e7eb; vertical-align: top; }
  tbody tr:nth-child(even) td { background: #f9fafb; }
  tr.low td { background: #fef2f2 !important; }
  .num { text-align: right; white-space: nowrap; }
  .strong { font-weight: bold; }
  .status { text-align: center; white-space: nowrap; }
  .badge { display: inline-block; padding: 1px 7px; border-radius: 9999px; font-size: 9px; font-weight: bold; }
  .low-badge { background: #fee2e2; color: #991b1b; }
  .ok-badge { background: #d1fae5; color: #065f46; }
  .muted { color: #6b7280; font-size: 9px; }
  .summary { margin-top: 10px; display: flex; gap: 24px; font-size: 11px; font-weight: bold; }
  .empty { text-align: center; padding: 24px; color: #6b7280; }
</style>
</head>
<body>
  <div class="head">
    ${shop.name ? `<div class="shop">${escapeHtml(shop.name)}</div>` : ""}
    ${shop.address || shop.phone ? `<div class="contact">${[shop.address, shop.phone ? `Phone: ${shop.phone}` : ""].filter(Boolean).map(escapeHtml).join(" · ")}</div>` : ""}
    <h1>${escapeHtml(title)}</h1>
  </div>
  <div class="meta"><span>${filterNote}</span><span>Printed: ${escapeHtml(printedAt)}</span></div>
  <table>
    <thead><tr>
      <th class="num">#</th><th>Product</th><th>SKU</th><th>Category</th>
      <th class="num">Current Stock</th><th class="num">Min Level</th>
      ${lowStockOnly ? '<th class="num">Short By</th>' : ""}
      <th class="status">Status</th>
    </tr></thead>
    <tbody>${rows || `<tr><td class="empty" colspan="${lowStockOnly ? 8 : 7}">${lowStockOnly ? "No products are low on stock." : "No products found."}</td></tr>`}</tbody>
  </table>
  <div class="summary">
    <span>Products listed: ${products.length}</span>
    <span>Low stock: ${lowCount}</span>
  </div>
</body>
</html>`;
}

/**
 * Opens the print window. Call it straight from a click so the browser
 * doesn't block the new window. Returns false if it was blocked.
 */
export function printStockList(
  products: PrintableProduct[],
  options: { lowStockOnly: boolean; search?: string }
): boolean {
  const win = window.open("", "_blank", "width=900,height=700");
  if (!win) return false;
  win.document.write('<!DOCTYPE html><title>Preparing…</title><p style="font-family:Arial;padding:20px">Preparing the stock list…</p>');

  void loadShop().then((shop) => {
    if (win.closed) return;
    win.document.open();
    win.document.write(stockListHtml(products, { ...options, shop }));
    win.document.close();
    win.onafterprint = () => win.close();
    win.focus();
    setTimeout(() => win.print(), 300);
  });
  return true;
}
