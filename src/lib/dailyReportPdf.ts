/**
 * Builds the Daily Shop Closing Report as an A4 PDF in the browser.
 *
 * jsPDF's built-in fonts have no ₹ sign, so Noto Sans (cut down to Latin
 * text, punctuation and ₹; SIL Open Font License) is loaded from
 * /fonts when the PDF is made. jsPDF is imported only then, so it adds
 * nothing to the page's normal load.
 */
import type { jsPDF } from "jspdf";
import { reportDateTime as dateTime, type DailyReport, type ModeAmounts } from "@/lib/dailyReport";
import { modeLabel, type PaymentMode } from "@/lib/finance";

const FONT = "NotoSans";
const MARGIN = 14;
const INK: [number, number, number] = [31, 41, 55];
const MUTED: [number, number, number] = [107, 114, 128];
const ACCENT: [number, number, number] = [30, 64, 120];
const LIGHT: [number, number, number] = [241, 245, 249];
const RULE: [number, number, number] = [203, 213, 225];

/** ₹1,23,456.00 style amounts (Indian digit grouping). */
export function rupees(amount: number): string {
  const value = Math.abs(amount) < 0.005 ? 0 : amount;
  const text = new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.abs(value));
  return value < 0 ? `−${text}` : text;
}

function qty(value: number): string {
  return new Intl.NumberFormat("en-IN", { maximumFractionDigits: 3 }).format(value);
}

/** 12 Dec 2026 (Saturday) */
export function longDate(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Intl.DateTimeFormat("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    weekday: "long",
    timeZone: "UTC",
  })
    .format(new Date(Date.UTC(y, m - 1, d)))
    .replace(/^(\w+), (.*)$/, "$2 ($1)");
}


async function fontBase64(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load the report font (${res.status}).`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

type AutoTable = typeof import("jspdf-autotable").autoTable;
type Row = (string | { content: string; styles?: Record<string, unknown>; colSpan?: number })[];

class ReportWriter {
  y = MARGIN;
  constructor(public doc: jsPDF, private autoTable: AutoTable) {}

  get width() {
    return this.doc.internal.pageSize.getWidth();
  }
  get height() {
    return this.doc.internal.pageSize.getHeight();
  }

  /** Starts a new page if fewer than `needed` mm are left. */
  ensure(needed: number) {
    if (this.y + needed > this.height - 18) {
      this.doc.addPage();
      this.y = 20;
    }
  }

  section(title: string) {
    this.ensure(30);
    this.y += 3;
    const { doc } = this;
    doc.setFillColor(...ACCENT);
    doc.rect(MARGIN, this.y, this.width - MARGIN * 2, 8, "F");
    doc.setFont(FONT, "bold");
    doc.setFontSize(11);
    doc.setTextColor(255, 255, 255);
    doc.text(title, MARGIN + 3, this.y + 5.6);
    doc.setTextColor(...INK);
    this.y += 11;
  }

  subheading(title: string) {
    this.ensure(18);
    const { doc } = this;
    doc.setFont(FONT, "bold");
    doc.setFontSize(9.5);
    doc.setTextColor(...ACCENT);
    doc.text(title, MARGIN, this.y + 3.5);
    doc.setTextColor(...INK);
    this.y += 6;
  }

  note(text: string, color: [number, number, number] = MUTED) {
    const { doc } = this;
    doc.setFont(FONT, "normal");
    doc.setFontSize(8);
    const lines = doc.splitTextToSize(text, this.width - MARGIN * 2) as string[];
    this.ensure(lines.length * 3.6 + 2);
    doc.setTextColor(...color);
    doc.text(lines, MARGIN, this.y + 3);
    doc.setTextColor(...INK);
    this.y += lines.length * 3.6 + 2;
  }

  /** Label / amount pairs; rows marked total are bold with a rule above. */
  keyValues(rows: { label: string; value: string; total?: boolean; indent?: boolean }[], width = 110) {
    this.table({
      body: rows.map((r) => [
        {
          content: (r.indent ? "    " : "") + r.label,
          styles: r.total ? { fontStyle: "bold" } : r.indent ? { textColor: MUTED } : {},
        },
        { content: r.value, styles: r.total ? { fontStyle: "bold" } : {} },
      ]),
      theme: "plain",
      pageBreak: "avoid",
      tableWidth: width,
      columnStyles: { 1: { halign: "right", cellWidth: 38 } },
      didParseCell: (data: { row: { index: number }; cell: { styles: Record<string, unknown> } }) => {
        if (rows[data.row.index]?.total) {
          data.cell.styles.lineWidth = { top: 0.3 };
          data.cell.styles.lineColor = RULE;
        }
      },
    });
  }

  table(options: Record<string, unknown> & { head?: Row[]; body: Row[] }) {
    const { styles, headStyles, ...rest } = options as {
      styles?: Record<string, unknown>;
      headStyles?: Record<string, unknown>;
    } & Record<string, unknown>;
    this.autoTable(this.doc, {
      startY: this.y,
      margin: { left: MARGIN, right: MARGIN, top: 20, bottom: 18 },
      theme: "grid",
      styles: {
        font: FONT,
        fontSize: 8.5,
        cellPadding: 1.6,
        textColor: INK,
        lineColor: RULE,
        lineWidth: 0.2,
        overflow: "linebreak",
        ...styles,
      },
      headStyles: { fillColor: LIGHT, textColor: INK, fontStyle: "bold", ...headStyles },
      footStyles: { fillColor: LIGHT, textColor: INK, fontStyle: "bold" },
      ...rest,
    } as Parameters<AutoTable>[1]);
    this.y = (this.doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 4;
  }
}

const modeRows = (amounts: ModeAmounts, total: number, label: string) => [
  { label: `${label} – Cash`, value: rupees(amounts.cash), indent: true },
  { label: `${label} – UPI`, value: rupees(amounts.upi), indent: true },
  { label: `${label} – Bank`, value: rupees(amounts.bank), indent: true },
  { label: `${label} – Total`, value: rupees(total), total: true },
];

const right = (content: string, extra: Record<string, unknown> = {}) => ({
  content,
  styles: { halign: "right", ...extra },
});

/** Creates the PDF. Returns the jsPDF document (call .save() to download). */
export async function createDailyReportPdf(report: DailyReport): Promise<jsPDF> {
  const [{ jsPDF }, { autoTable }, regular, bold] = await Promise.all([
    import("jspdf"),
    import("jspdf-autotable"),
    fontBase64("/fonts/NotoSans-Regular.ttf"),
    fontBase64("/fonts/NotoSans-Bold.ttf"),
  ]);

  const doc = new jsPDF({ unit: "mm", format: "a4", orientation: "portrait", compress: true });
  doc.addFileToVFS("NotoSans-Regular.ttf", regular);
  doc.addFont("NotoSans-Regular.ttf", FONT, "normal");
  doc.addFileToVFS("NotoSans-Bold.ttf", bold);
  doc.addFont("NotoSans-Bold.ttf", FONT, "bold");
  doc.setFont(FONT, "normal");

  const { shop, sales, collections, purchases, expenses, profit, stock } = report;
  const reportTitle = "Daily Shop Closing Report";
  doc.setProperties({
    title: `${reportTitle} – ${report.date}`,
    subject: `${shop.name || "Shop"} daily closing report for ${report.date}`,
    creator: "BillManager",
  });

  const w = new ReportWriter(doc, autoTable);
  const pageWidth = w.width;

  // ── Title block: shop details only when they are set in Settings ──
  if (shop.name) {
    doc.setFont(FONT, "bold");
    doc.setFontSize(17);
    doc.setTextColor(...INK);
    doc.text(shop.name, pageWidth / 2, w.y + 5, { align: "center" });
    w.y += 8;
  }
  doc.setFont(FONT, "normal");
  doc.setFontSize(9);
  doc.setTextColor(...MUTED);
  const contact = [shop.address, shop.phone ? `Phone: ${shop.phone}` : "", shop.gstin ? `GSTIN: ${shop.gstin}` : ""]
    .filter(Boolean);
  for (const line of contact) {
    const wrapped = doc.splitTextToSize(line, pageWidth - MARGIN * 4) as string[];
    doc.text(wrapped, pageWidth / 2, w.y + 3.5, { align: "center" });
    w.y += wrapped.length * 4;
  }
  w.y += 2;
  doc.setDrawColor(...ACCENT);
  doc.setLineWidth(0.6);
  doc.line(MARGIN, w.y, pageWidth - MARGIN, w.y);
  w.y += 7;
  doc.setFont(FONT, "bold");
  doc.setFontSize(14);
  doc.setTextColor(...ACCENT);
  doc.text(reportTitle.toUpperCase(), pageWidth / 2, w.y, { align: "center" });
  w.y += 6;
  doc.setFont(FONT, "normal");
  doc.setFontSize(9.5);
  doc.setTextColor(...INK);
  doc.text(`Report date: ${longDate(report.date)}`, MARGIN, w.y + 2);
  doc.text(`Generated: ${dateTime(report.generatedAt)}`, pageWidth - MARGIN, w.y + 2, { align: "right" });
  w.y += 6;
  w.note(
    "For record keeping. Generating this report does not close the day or lock any records: anything entered later " +
      "for this date appears when the report is generated again. All amounts are in Indian Rupees (₹)."
  );

  // ── Key figures ──
  const cashTotals = report.modeTotals.find((m) => m.kind === "cash");
  const keyFigures: [string, string][] = [
    ["Total sales", rupees(sales.totalSales)],
    ["Money received", rupees(collections.total)],
    ["Expected cash in hand", rupees(cashTotals?.closing ?? 0)],
    ["Customer dues (end of day)", rupees(collections.outstandingTotal)],
  ];
  w.ensure(20);
  const boxW = (pageWidth - MARGIN * 2 - 3 * 3) / 4;
  keyFigures.forEach(([label, value], i) => {
    const x = MARGIN + i * (boxW + 3);
    doc.setFillColor(...LIGHT);
    doc.setDrawColor(...RULE);
    doc.setLineWidth(0.2);
    doc.roundedRect(x, w.y, boxW, 15, 1.5, 1.5, "FD");
    doc.setFont(FONT, "normal");
    doc.setFontSize(7.5);
    doc.setTextColor(...MUTED);
    doc.text(label, x + boxW / 2, w.y + 5, { align: "center" });
    doc.setFont(FONT, "bold");
    doc.setFontSize(10.5);
    doc.setTextColor(...INK);
    doc.text(value, x + boxW / 2, w.y + 11, { align: "center" });
  });
  w.y += 19;

  // ── A. Sales ──
  w.section("A. Sales Summary");
  w.keyValues([
    { label: "Number of invoices", value: String(sales.invoiceCount) },
    { label: "Amount before bill discount", value: rupees(sales.grossAmount) },
    { label: "Bill discounts given", value: rupees(-sales.discounts) },
    { label: "Total sales (invoice totals)", value: rupees(sales.totalSales), total: true },
    { label: "GST included in the totals", value: rupees(sales.gst) },
    { label: `Retail sales (${sales.retailCount} bill${sales.retailCount === 1 ? "" : "s"})`, value: rupees(sales.retailSales) },
    { label: `Wholesale sales (${sales.wholesaleCount} bill${sales.wholesaleCount === 1 ? "" : "s"})`, value: rupees(sales.wholesaleSales) },
    { label: "Cash sales (paid in cash at sale)", value: rupees(sales.paidAtSale.cash) },
    { label: "UPI sales (paid by UPI at sale)", value: rupees(sales.paidAtSale.upi) },
    { label: "Bank sales (card, transfer, cheque)", value: rupees(sales.paidAtSale.bank) },
    { label: "Credit sales (unpaid at end of day)", value: rupees(sales.creditSales) },
    { label: `Cancelled invoices (${sales.cancelled.length})`, value: rupees(sales.cancelledAmount) },
    { label: "Refunds paid to customers", value: rupees(sales.refundTotal) },
    ...(sales.returns.length
      ? [
          { label: `Sales returns (${sales.returns.length} credit note${sales.returns.length === 1 ? "" : "s"})`, value: rupees(-sales.returnsTotal) },
          { label: "Net sales after returns", value: rupees(sales.netSales), total: true },
        ]
      : []),
  ]);
  w.note(
    "Draft and cancelled invoices are not counted as sales. Cash, UPI and bank sales are payments made on this day " +
      "for this day's invoices; payments for older invoices are under Payment Summary."
  );
  if (sales.lines.length) {
    w.subheading("Invoices issued");
    w.table({
      head: [["Invoice", "Customer", right("Total"), right("GST"), right("Cash"), right("UPI"), right("Bank"), right("Credit")]],
      body: sales.lines.map((l) => [
        l.invoiceNumber,
        l.customer,
        right(rupees(l.total)),
        right(rupees(l.gst)),
        right(l.paidCash ? rupees(l.paidCash) : "–"),
        right(l.paidUpi ? rupees(l.paidUpi) : "–"),
        right(l.paidBank ? rupees(l.paidBank) : "–"),
        right(l.credit ? rupees(l.credit) : "–"),
      ]),
      foot: [[
        "Total",
        `${sales.lines.length} invoice${sales.lines.length === 1 ? "" : "s"}`,
        right(rupees(sales.totalSales)),
        right(rupees(sales.gst)),
        right(rupees(sales.paidAtSale.cash)),
        right(rupees(sales.paidAtSale.upi)),
        right(rupees(sales.paidAtSale.bank)),
        right(rupees(sales.creditSales)),
      ]],
      showFoot: "lastPage",
      styles: { fontSize: 7.8 },
    });
  } else {
    w.note("No invoices were issued on this day.", INK);
  }
  if (sales.cancelled.length) {
    w.subheading("Cancelled invoices");
    w.table({
      head: [["Invoice", "Customer", "Issued on", right("Amount")]],
      body: sales.cancelled.map((c) => [c.invoiceNumber, c.customer, c.issueDate, right(rupees(c.total))]),
    });
  }
  if (sales.returns.length) {
    w.subheading("Sales returns (credit notes)");
    w.table({
      head: [["Note", "Customer", "Invoice", right("GST"), right("Total"), right("Off due"), right("Refunded")]],
      body: sales.returns.map((r) => [r.number, r.party, r.against, right(rupees(r.tax)), right(rupees(r.total)), right(rupees(r.applied)), right(rupees(r.refund))]),
      styles: { fontSize: 7.8 },
    });
  }
  if (sales.refundTotal) {
    w.subheading("Refunds paid to customers");
    w.keyValues(modeRows(sales.refunds, sales.refundTotal, "Refunds"));
  }

  // ── B. Payments ──
  w.section("B. Payment Summary");
  w.keyValues([
    { label: `Customer payments received (${collections.paymentCount})`, value: rupees(collections.total), total: true },
    { label: "Cash received", value: rupees(collections.received.cash), indent: true },
    { label: "UPI received", value: rupees(collections.received.upi), indent: true },
    { label: "Bank received", value: rupees(collections.received.bank), indent: true },
    { label: "For this day's invoices", value: rupees(collections.againstTodaysInvoices) },
    { label: "For earlier invoices (dues collected)", value: rupees(collections.againstEarlierInvoices) },
    { label: "Outstanding customer balances (end of day)", value: rupees(collections.outstandingTotal), total: true },
  ]);
  if (collections.outstanding.length) {
    w.subheading(`Customers with balance due (${collections.outstanding.length})`);
    w.table({
      head: [["Customer", "Phone", right("Balance due")]],
      body: collections.outstanding.map((c) => [c.name, c.phone || "", right(rupees(c.amount))]),
      foot: [["Total", "", right(rupees(collections.outstandingTotal))]],
      showFoot: "lastPage",
      columnStyles: { 1: { cellWidth: 35 }, 2: { cellWidth: 35 } },
    });
  }

  // ── C. Purchases ──
  w.section("C. Purchase Summary");
  w.keyValues([
    { label: `Supplier bills entered (${purchases.billCount}; ${purchases.purchaseInvoiceCount} purchase invoice${purchases.purchaseInvoiceCount === 1 ? "" : "s"})`, value: rupees(purchases.amount), total: true },
    { label: "Purchase GST (input tax)", value: rupees(purchases.gst), indent: true },
    { label: "Paid to suppliers – Cash", value: rupees(purchases.paid.cash) },
    { label: "Paid to suppliers – UPI", value: rupees(purchases.paid.upi) },
    { label: "Paid to suppliers – Bank", value: rupees(purchases.paid.bank) },
    { label: "Total paid to suppliers", value: rupees(purchases.paidTotal), total: true },
    ...(purchases.refundTotal
      ? [{ label: "Refunds received from suppliers", value: rupees(purchases.refundTotal) }]
      : []),
    ...(purchases.returns.length
      ? [{ label: `Purchase returns (${purchases.returns.length} debit note${purchases.returns.length === 1 ? "" : "s"}, GST ${rupees(purchases.returnsTax)})`, value: rupees(-purchases.returnsTotal) }]
      : []),
    { label: "Outstanding supplier balances (end of day)", value: rupees(purchases.outstandingTotal), total: true },
    ...(purchases.advancesTotal
      ? [{ label: "Advances paid to suppliers (end of day)", value: rupees(purchases.advancesTotal) }]
      : []),
  ]);
  if (purchases.lines.length) {
    w.subheading("Bills entered");
    w.table({
      head: [["Supplier", "Bill no.", "Type", right("Amount"), right("GST"), right("Paid"), right("Due now")]],
      body: purchases.lines.map((l) => [
        l.supplier,
        l.billNumber || "–",
        l.isPurchaseInvoice ? "Purchase invoice" : "Bill",
        right(rupees(l.amount)),
        right(rupees(l.gst)),
        right(rupees(l.paid)),
        right(rupees(l.due)),
      ]),
      styles: { fontSize: 7.8 },
    });
    w.note("Paid and Due now are as at the time this report was generated, including later payments.");
  }
  if (purchases.returns.length) {
    w.subheading("Purchase returns (debit notes)");
    w.table({
      head: [["Note", "Supplier", "Invoice", right("GST"), right("Total"), right("Off owed"), right("Refunded")]],
      body: purchases.returns.map((r) => [r.number, r.party, r.against, right(rupees(r.tax)), right(rupees(r.total)), right(rupees(r.applied)), right(rupees(r.refund))]),
      styles: { fontSize: 7.8 },
    });
  }
  if (purchases.outstanding.length || purchases.advances.length) {
    w.subheading("Supplier balances at end of day");
    w.table({
      head: [["Supplier", right("You owe them"), right("Advance paid")]],
      body: [
        ...purchases.outstanding.map((s) => [s.name, right(rupees(s.amount)), right("–")]),
        ...purchases.advances.map((s) => [s.name, right("–"), right(rupees(s.amount))]),
      ],
      foot: [["Total", right(rupees(purchases.outstandingTotal)), right(rupees(purchases.advancesTotal))]],
      showFoot: "lastPage",
      columnStyles: { 1: { cellWidth: 38 }, 2: { cellWidth: 38 } },
    });
  }

  // ── D. Expenses and salary ──
  w.section("D. Expenses and Salary");
  const moneyTable = (lines: DailyReport["expenses"]["lines"], party: boolean, partyLabel = "Paid to") =>
    w.table({
      head: [[party ? partyLabel : "Details", ...(party ? ["For"] : []), "Mode", "Account", right("Amount")]],
      body: lines.map((l) => [
        party ? l.party : l.description,
        ...(party ? [l.description] : []),
        modeLabel(l.mode),
        l.account,
        right(rupees(Math.abs(l.amount))),
      ]),
    });
  w.keyValues([
    { label: "Daily expenses", value: rupees(expenses.total), total: true },
    { label: "Cash", value: rupees(expenses.byMode.cash), indent: true },
    { label: "UPI", value: rupees(expenses.byMode.upi), indent: true },
    { label: "Bank", value: rupees(expenses.byMode.bank), indent: true },
    { label: "Salary payments", value: rupees(expenses.salaryTotal), total: true },
    { label: "Cash", value: rupees(expenses.salaryByMode.cash), indent: true },
    { label: "UPI", value: rupees(expenses.salaryByMode.upi), indent: true },
    { label: "Bank", value: rupees(expenses.salaryByMode.bank), indent: true },
    { label: "Other income received", value: rupees(expenses.otherIncomeTotal), total: true },
  ]);
  if (expenses.lines.length) {
    w.subheading("Expenses");
    moneyTable(expenses.lines, false);
  }
  if (expenses.salaries.length) {
    w.subheading("Salary payments");
    moneyTable(expenses.salaries, true);
  }
  if (report.investments.lines.length) {
    w.subheading("Investments received (capital, not income)");
    moneyTable(report.investments.lines, true, "Investor");
  }
  if (expenses.otherIncome.length) {
    w.subheading("Other income");
    moneyTable(expenses.otherIncome, false);
  }

  // ── E. Closing balances ──
  w.section("E. Cash, UPI and Bank Closing");
  w.note(
    "Opening balance is the account balance at the start of the day (its opening balance plus every earlier entry). " +
      "Expected closing = opening + money in − money out. Count the cash in the drawer and compare it with the expected cash."
  );
  const lines: { key: keyof DailyReport["accounts"][number]; label: string; sign: string }[] = [
    { key: "opening", label: "Opening balance", sign: "" },
    { key: "customerReceipts", label: "Customer payments received", sign: "+" },
    { key: "otherIncome", label: "Other income", sign: "+" },
    { key: "supplierRefunds", label: "Refunds from suppliers", sign: "+" },
    { key: "transfersIn", label: "Transfers in", sign: "+" },
    { key: "investments", label: "Investments received", sign: "+" },
    { key: "supplierPayments", label: "Paid to suppliers (purchases)", sign: "−" },
    { key: "expenses", label: "Expenses", sign: "−" },
    { key: "salaries", label: "Salary payments", sign: "−" },
    { key: "customerRefunds", label: "Refunds to customers", sign: "−" },
    { key: "transfersOut", label: "Transfers out", sign: "−" },
    { key: "closing", label: "Expected closing balance", sign: "=" },
  ];
  const modeTitle: Record<PaymentMode, string> = { cash: "Cash", upi: "UPI", bank: "Bank accounts" };
  for (const kind of ["cash", "upi", "bank"] as PaymentMode[]) {
    const list = report.accounts.filter((a) => a.kind === kind);
    w.subheading(modeTitle[kind]);
    if (!list.length) {
      w.note(`No ${modeLabel(kind)} account is set up.`, INK);
      continue;
    }
    const total = report.modeTotals.find((m) => m.kind === kind)!;
    // At most four accounts side by side; more continue in another table
    for (let i = 0; i < list.length; i += 4) {
      const group = list.slice(i, i + 4);
      const showTotal = list.length > 1 && i + 4 >= list.length;
      const cols = [...group.map((a) => ({ name: a.name + (a.isActive ? "" : " (inactive)"), row: a as unknown as Record<string, unknown> })),
        ...(showTotal ? [{ name: `All ${modeLabel(kind)}`, row: total as unknown as Record<string, unknown> }] : [])];
      w.table({
        head: [["", ...cols.map((c) => right(c.name))]],
        body: lines
          .filter((l) => l.key === "opening" || l.key === "closing" || cols.some((c) => Number(c.row[l.key]) !== 0))
          .map((l) => {
            const strong = l.key === "opening" || l.key === "closing";
            return [
              { content: `${l.sign ? l.sign + " " : ""}${l.label}`, styles: strong ? { fontStyle: "bold" } : {} },
              ...cols.map((c) => right(rupees(Number(c.row[l.key])), strong ? { fontStyle: "bold" } : {})),
            ];
          }),
        didParseCell: (data: { row: { raw: unknown }; cell: { styles: Record<string, unknown> }; section: string }) => {
          const first = (data.row.raw as { content: string }[])[0];
          if (data.section === "body" && first?.content?.startsWith("= ")) {
            data.cell.styles.fillColor = LIGHT;
          }
        },
        columnStyles: { 0: { cellWidth: 62 } },
        pageBreak: "avoid",
      });
    }
  }
  if (report.unlinked.length) {
    w.note(
      `Not included above: ${report.unlinked.length} entr${report.unlinked.length === 1 ? "y" : "ies"} on this day ` +
        "not linked to any account (no default account was set for that payment mode). " +
        "Link them under Bank & Accounts so the balances above include them.",
      [185, 28, 28]
    );
    w.table({
      head: [["Details", "Party", "Mode", right("Amount")]],
      body: report.unlinked.map((l) => [l.description, l.party, modeLabel(l.mode), right(rupees(l.amount))]),
    });
  }

  // ── F. Other information ──
  w.section("F. Other Information");
  w.subheading("Stock movements");
  if (stock.lines.length) {
    w.keyValues([
      { label: "Products with stock changes", value: String(stock.productsMoved) },
      { label: "Quantity received (new stock purchases)", value: qty(stock.purchasedQty) },
      { label: "Quantity sold", value: qty(stock.soldQty) },
      { label: "Quantity returned to stock", value: qty(stock.returnedQty) },
      { label: "Stock adjustments (units added or removed)", value: qty(stock.adjustedQty) },
      { label: "Damaged / written off", value: qty(stock.damagedQty) },
      ...(stock.openingQty > 0 ? [{ label: "Opening stock of new products", value: qty(stock.openingQty) }] : []),
      ...(stock.returnedToSupplierQty > 0 ? [{ label: "Returned to suppliers", value: qty(stock.returnedToSupplierQty) }] : []),
    ]);
    const typeLabel: Record<string, string> = {
      purchase: "Purchase",
      sale: "Sale",
      adjustment: "Adjustment",
      return: "Customer return",
      damage: "Damage",
      opening_stock: "Opening stock",
      purchase_return: "Returned to supplier",
    };
    w.table({
      head: [["Time", "Product", "Type", right("Change"), right("Before"), right("After"), "Note"]],
      body: stock.lines.map((l) => [
        l.time,
        l.product + (l.unit ? ` (${l.unit})` : ""),
        typeLabel[l.type] ?? l.type,
        right((l.change > 0 ? "+" : "") + qty(l.change)),
        right(qty(l.before)),
        right(qty(l.after)),
        l.note,
      ]),
      styles: { fontSize: 7.5 },
      columnStyles: { 0: { cellWidth: 17 }, 2: { cellWidth: 20 }, 3: { cellWidth: 15 }, 4: { cellWidth: 15 }, 5: { cellWidth: 15 } },
    });
  } else {
    w.note("No stock movements on this day.", INK);
  }

  w.subheading("Profit & Loss for the day");
  const pl = profit.cash;
  w.keyValues([
    { label: "Sales (before GST)", value: rupees(profit.salesExGst) },
    ...(profit.returnsExGst > 0 ? [{ label: "Less: goods returned (before GST)", value: rupees(-profit.returnsExGst) }] : []),
    { label: "Cost of goods sold (cost when sold)", value: rupees(-profit.costOfGoods) },
    ...(profit.returnedCost > 0 ? [{ label: "Add back: cost of goods returned", value: rupees(profit.returnedCost) }] : []),
    { label: "Gross profit on the day's sales", value: rupees(profit.grossProfit), total: true },
  ]);
  if (profit.linesWithoutCost) {
    w.note(`${profit.linesWithoutCost} invoice line${profit.linesWithoutCost === 1 ? " has" : "s have"} no purchase price, so no cost is counted for ${profit.linesWithoutCost === 1 ? "it" : "them"}.`);
  }
  w.keyValues([
    { label: "Money from customers (less refunds)", value: rupees(pl.salesCollected) },
    { label: "Less GST inside it", value: rupees(-pl.gstCollected), indent: true },
    { label: "Other income", value: rupees(pl.otherIncome) },
    { label: "Total income", value: rupees(pl.totalIncome), total: true },
    { label: "Paid to suppliers (less refunds)", value: rupees(-pl.supplierPayments) },
    { label: "Less input GST inside it", value: rupees(pl.gstPaid), indent: true },
    { label: "Salaries", value: rupees(-pl.salaries) },
    { label: "Expenses", value: rupees(-pl.expenses) },
    { label: "Total spent", value: rupees(-pl.totalExpenses), total: true },
    { label: "Net profit / loss for the day (cash basis)", value: rupees(pl.netProfit), total: true },
  ]);
  w.note(
    "Cash basis, as on the Profit & Loss page: money actually received and paid on this day. Transfers between your own accounts are left out."
  );

  w.subheading("All money movements of the day");
  if (report.dayBook.length) {
    const sourceLabel: Record<string, string> = {
      customer_payment: "Customer payment",
      customer_refund: "Refund to customer",
      income: "Income",
      expense: "Expense",
      salary: "Salary",
      supplier_payment: "Supplier payment",
      supplier_refund: "Refund from supplier",
      transfer_in: "Transfer in",
      transfer_out: "Transfer out",
      investment: "Investment",
    };
    w.table({
      head: [["Type", "Details", "Party", "Account", right("In"), right("Out")]],
      body: report.dayBook.map((l) => [
        sourceLabel[l.source] ?? l.source,
        l.description,
        l.party,
        l.account,
        right(l.amount > 0 ? rupees(l.amount) : ""),
        right(l.amount < 0 ? rupees(-l.amount) : ""),
      ]),
      foot: [[
        "Total", "", "", "",
        right(rupees(report.dayBook.filter((l) => l.amount > 0).reduce((s, l) => s + l.amount, 0))),
        right(rupees(-report.dayBook.filter((l) => l.amount < 0).reduce((s, l) => s + l.amount, 0))),
      ]],
      showFoot: "lastPage",
      styles: { fontSize: 7.5 },
      columnStyles: { 0: { cellWidth: 26 }, 4: { cellWidth: 23 }, 5: { cellWidth: 23 } },
    });
  } else {
    w.note("No money was received or paid on this day.", INK);
  }

  // ── Final summary: kept on one page with the counter check below it ──
  w.ensure(150);
  w.section("Final Summary");
  const totalOf = (kind: PaymentMode) => report.modeTotals.find((m) => m.kind === kind)?.closing ?? 0;
  w.keyValues(
    [
      { label: `Total sales (${sales.invoiceCount} invoice${sales.invoiceCount === 1 ? "" : "s"})`, value: rupees(sales.totalSales) },
      { label: "GST collected on sales", value: rupees(sales.gst) },
      { label: "Credit sales (unpaid)", value: rupees(sales.creditSales) },
      { label: "Customer payments received", value: rupees(collections.total) },
      { label: "Refunds paid to customers", value: rupees(sales.refundTotal) },
      ...(sales.returnsTotal ? [{ label: "Sales returns", value: rupees(sales.returnsTotal) }] : []),
      { label: "Purchases entered", value: rupees(purchases.amount) },
      ...(purchases.returnsTotal ? [{ label: "Purchase returns", value: rupees(purchases.returnsTotal) }] : []),
      { label: "Paid to suppliers", value: rupees(purchases.paidTotal) },
      { label: "Expenses", value: rupees(expenses.total) },
      { label: "Salary payments", value: rupees(expenses.salaryTotal) },
      ...(report.investments.total
        ? [{ label: "Investments received (not income)", value: rupees(report.investments.total) }]
        : []),
      { label: "Net profit / loss (cash basis)", value: rupees(profit.cash.netProfit), total: true },
      { label: "Expected closing cash", value: rupees(totalOf("cash")), total: true },
      { label: "Expected closing UPI", value: rupees(totalOf("upi")) },
      { label: "Expected closing bank", value: rupees(totalOf("bank")) },
      { label: "Customers owe the shop (end of day)", value: rupees(collections.outstandingTotal) },
      { label: "Shop owes suppliers (end of day)", value: rupees(purchases.outstandingTotal) },
    ],
    pageWidth - MARGIN * 2
  );

  // Hand-written check at the counter
  w.ensure(28);
  w.y += 4;
  doc.setFont(FONT, "normal");
  doc.setFontSize(9);
  doc.setTextColor(...INK);
  const third = (pageWidth - MARGIN * 2) / 3;
  ["Cash counted: ₹", "Difference: ₹", "Checked by:"].forEach((label, i) => {
    const x = MARGIN + i * third;
    doc.text(label, x, w.y + 8);
    doc.setDrawColor(...MUTED);
    doc.setLineWidth(0.2);
    doc.line(x + doc.getTextWidth(label) + 1, w.y + 8.5, x + third - 6, w.y + 8.5);
  });
  w.y += 14;

  // ── Running header and page numbers on every page ──
  const pages = doc.getNumberOfPages();
  const headerLeft = [shop.name, reportTitle].filter(Boolean).join(" · ");
  for (let p = 1; p <= pages; p++) {
    doc.setPage(p);
    doc.setFont(FONT, "normal");
    doc.setFontSize(7.5);
    doc.setTextColor(...MUTED);
    if (p > 1) {
      doc.text(headerLeft, MARGIN, 10);
      doc.text(longDate(report.date), pageWidth - MARGIN, 10, { align: "right" });
      doc.setDrawColor(...RULE);
      doc.setLineWidth(0.2);
      doc.line(MARGIN, 12, pageWidth - MARGIN, 12);
    }
    const footY = doc.internal.pageSize.getHeight() - 8;
    doc.setDrawColor(...RULE);
    doc.line(MARGIN, footY - 4, pageWidth - MARGIN, footY - 4);
    doc.text(`Generated ${dateTime(report.generatedAt)}`, MARGIN, footY);
    doc.text(`Page ${p} of ${pages}`, pageWidth - MARGIN, footY, { align: "right" });
  }
  return doc;
}

export function dailyReportFileName(report: DailyReport): string {
  return `Daily-Closing-Report-${report.date}.pdf`;
}
