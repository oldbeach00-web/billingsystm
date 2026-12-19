/**
 * Daily Shop Closing Report: a read-only summary of one day's business.
 *
 * Nothing here writes to the database. The report is built from the same
 * sources the rest of the app uses, so its figures agree with them:
 *  • money in and out comes from the money_ledger view (the Bank & Accounts
 *    statements use it too), so an account's closing balance for a day is
 *    exactly its statement balance at the end of that day;
 *  • sales come from issued invoices (drafts and cancelled invoices are not
 *    sales), customer dues from invoice totals less what was paid by then;
 *  • supplier dues follow the supplier_balances view, as at the chosen day.
 * Dates are calendar days in the shop's timezone (APP_TIME_ZONE).
 */
import { APP_TIME_ZONE, localDateString, round2 } from "@/lib/billing";
import {
  computeProfitAndLoss,
  loadAll,
  type FinanceAccount,
  type FinanceEntry,
  type LedgerRow,
  type LedgerSource,
  type PaymentMode,
  type ProfitAndLoss,
  type SupplierBill,
} from "@/lib/finance";

// ─── Source rows ───────────────────────────────────────────────────────────

export interface ReportInvoice {
  id: string;
  invoice_number: string;
  customer_id: string | null;
  status: string;
  issue_date: string;
  subtotal: number;
  tax_amount: number;
  discount_amount: number;
  total_amount: number;
  amount_paid: number;
  amount_due: number;
  updated_at: string;
  /** Retail or Wholesale bill (older rows: retail) */
  price_type?: string | null;
}

export interface ReportPayment {
  id: string;
  invoice_id: string | null;
  payment_date: string;
  amount: number;
  payment_method: string;
  status: string;
}

export interface ReportCustomerRefund {
  id: string;
  invoice_id: string | null;
  amount: number;
  refund_date: string;
}

export interface ReportInvoiceItem {
  invoice_id: string;
  product_id: string | null;
  quantity: number;
  /** cost per unit saved when the line was billed (null on lines billed before it was saved) */
  unit_cost?: number | null;
  product: { cost_price: number | null } | null;
}

/** A returned quantity of a bill line, with that line's cost per unit */
export interface ReportReturnItem {
  return_id: string;
  quantity: number;
  unit_cost: number | null;
}

/** Cost per unit of a bill line: as saved when billed, else the product's current cost price */
export const lineUnitCost = (it: { unit_cost?: number | null; product?: { cost_price: number | null } | null }) =>
  it.unit_cost != null ? Number(it.unit_cost) : it.product?.cost_price != null ? Number(it.product.cost_price) : null;

export interface ReportStockMovement {
  id: string;
  product_id: string;
  movement_type: string;
  quantity: number;
  quantity_before: number;
  quantity_after: number;
  reference_type: string | null;
  notes: string | null;
  created_at: string;
  product: { name: string; unit_of_measure: string | null } | null;
}

export interface ReportSupplierPayment {
  id: string;
  supplier_id: string;
  payment_date: string;
  amount: number;
}

export interface ReportSupplierRefund {
  id: string;
  supplier_id: string;
  refund_date: string;
  amount: number;
}

export interface ReportShop {
  name: string;
  address: string;
  phone: string;
  gstin: string;
}

/** A sales return (credit note) or purchase return (debit note). */
export interface ReportReturn {
  id: string;
  return_number: string;
  /** invoice (sales) or supplier bill (purchase) */
  doc_id: string;
  /** customer (sales) or supplier (purchase) */
  party_id: string | null;
  return_date: string;
  total_amount: number;
  tax_amount: number;
  applied_to_due: number;
  refund_amount: number;
}

export interface DailyReportSource {
  shop: ReportShop;
  accounts: FinanceAccount[];
  /** Ledger rows up to and including the report date */
  ledger: LedgerRow[];
  invoices: ReportInvoice[];
  payments: ReportPayment[];
  customerRefunds: ReportCustomerRefund[];
  customers: { id: string; name: string; phone: string | null }[];
  /** Items of the invoices issued on the report date */
  invoiceItems: ReportInvoiceItem[];
  entries: FinanceEntry[];
  suppliers: { id: string; name: string; opening_balance: number }[];
  bills: SupplierBill[];
  supplierPayments: ReportSupplierPayment[];
  supplierRefunds: ReportSupplierRefund[];
  stockMovements: ReportStockMovement[];
  /** Returns up to the report date (empty before the returns migration) */
  salesReturns?: ReportReturn[];
  purchaseReturns?: ReportReturn[];
  /** Lines of the sales returns made on the report date, with their cost per unit */
  salesReturnItems?: ReportReturnItem[];
  /** Customer payment id → share of it that is GST */
  gstShare: Map<string, number>;
  /** Supplier payment id → share of it that is GST */
  supplierGstShare: Map<string, number>;
}

// ─── Report ────────────────────────────────────────────────────────────────

export type ModeAmounts = Record<PaymentMode, number>;

export interface SaleLine {
  invoiceNumber: string;
  customer: string;
  total: number;
  gst: number;
  discount: number;
  paidCash: number;
  paidUpi: number;
  paidBank: number;
  /** Left unpaid at the end of the day */
  credit: number;
  status: string;
}

export interface CancelledLine {
  invoiceNumber: string;
  customer: string;
  issueDate: string;
  total: number;
}

export interface MoneyLine {
  source: LedgerSource;
  description: string;
  party: string;
  mode: PaymentMode;
  account: string;
  /** Signed: + money in, − money out */
  amount: number;
}

export interface AccountReconciliation {
  id: string;
  name: string;
  kind: PaymentMode;
  isActive: boolean;
  opening: number;
  customerReceipts: number;
  otherIncome: number;
  supplierRefunds: number;
  transfersIn: number;
  /** money put in by investors (capital, not income) */
  investments: number;
  supplierPayments: number;
  expenses: number;
  salaries: number;
  customerRefunds: number;
  transfersOut: number;
  moneyIn: number;
  moneyOut: number;
  closing: number;
}

export interface ReturnLine {
  number: string;
  party: string;
  /** invoice / supplier invoice number it is against */
  against: string;
  total: number;
  tax: number;
  /** part that reduced what was owed */
  applied: number;
  refund: number;
}

export interface PurchaseLine {
  supplier: string;
  billNumber: string;
  isPurchaseInvoice: boolean;
  amount: number;
  gst: number;
  paid: number;
  due: number;
  status: string;
}

export interface BalanceLine {
  name: string;
  phone?: string | null;
  amount: number;
}

export interface StockLine {
  product: string;
  unit: string;
  type: string;
  /** Signed change in stock: + in, − out */
  change: number;
  before: number;
  after: number;
  note: string;
  time: string;
}

export interface DailyReport {
  date: string;
  generatedAt: Date;
  shop: ReportShop;
  sales: {
    invoiceCount: number;
    /** Invoice totals (after discount, including GST) */
    totalSales: number;
    /** Before the bill (overall) discount; includes GST, like the totals */
    grossAmount: number;
    /** Retail and Wholesale bills of the day (invoice totals) */
    retailSales: number;
    retailCount: number;
    wholesaleSales: number;
    wholesaleCount: number;
    discounts: number;
    gst: number;
    /** Paid on the day, by mode, against the day's own invoices */
    paidAtSale: ModeAmounts;
    /** Part of the day's invoices still unpaid at the end of the day */
    creditSales: number;
    lines: SaleLine[];
    cancelled: CancelledLine[];
    cancelledAmount: number;
    /** Money paid back to customers on the day, by mode */
    refunds: ModeAmounts;
    refundTotal: number;
    /** Sales returns (credit notes) dated on the day */
    returns: ReturnLine[];
    returnsTotal: number;
    returnsTax: number;
    /** Total sales less the day's sales returns */
    netSales: number;
  };
  collections: {
    /** All customer payments received on the day, by mode */
    received: ModeAmounts;
    total: number;
    /** Of which, for invoices issued on earlier days */
    againstEarlierInvoices: number;
    againstTodaysInvoices: number;
    paymentCount: number;
    /** Customers who still owe money at the end of the day */
    outstanding: BalanceLine[];
    outstandingTotal: number;
  };
  purchases: {
    billCount: number;
    purchaseInvoiceCount: number;
    amount: number;
    gst: number;
    lines: PurchaseLine[];
    /** Paid to suppliers on the day, by mode */
    paid: ModeAmounts;
    paidTotal: number;
    /** Money suppliers paid back on the day, by mode */
    refunds: ModeAmounts;
    refundTotal: number;
    /** Suppliers still owed money at the end of the day */
    outstanding: BalanceLine[];
    outstandingTotal: number;
    /** Suppliers paid in advance (they owe the shop goods or money) */
    advances: BalanceLine[];
    advancesTotal: number;
    /** Purchase returns (debit notes) dated on the day */
    returns: ReturnLine[];
    returnsTotal: number;
    returnsTax: number;
  };
  expenses: {
    lines: MoneyLine[];
    byMode: ModeAmounts;
    total: number;
    salaries: MoneyLine[];
    salaryByMode: ModeAmounts;
    salaryTotal: number;
    otherIncome: MoneyLine[];
    otherIncomeByMode: ModeAmounts;
    otherIncomeTotal: number;
  };
  /** Money put into the business by investors on the day (not income) */
  investments: {
    lines: MoneyLine[];
    byMode: ModeAmounts;
    total: number;
  };
  accounts: AccountReconciliation[];
  /** Totals of the account reconciliations, per mode */
  modeTotals: (Omit<AccountReconciliation, "id" | "name" | "isActive"> & { accountCount: number })[];
  /** Money on the day not linked to any account (no default account was set) */
  unlinked: MoneyLine[];
  dayBook: MoneyLine[];
  stock: {
    lines: StockLine[];
    purchasedQty: number;
    soldQty: number;
    returnedQty: number;
    adjustedQty: number;
    damagedQty: number;
    /** new products' opening stock */
    openingQty: number;
    /** goods sent back to suppliers (purchase returns) */
    returnedToSupplierQty: number;
    productsMoved: number;
  };
  profit: {
    /** Cash basis: money actually received and paid on the day */
    cash: ProfitAndLoss;
    /** Sales of the day before GST */
    salesExGst: number;
    /** Cost of the goods sold on the day, at the products' current purchase prices */
    /** value (before GST) of goods brought back on the day */
    returnsExGst: number;
    costOfGoods: number;
    /** cost of the goods brought back on the day */
    returnedCost: number;
    /** Invoice lines with no product (custom lines) have no cost */
    linesWithoutCost: number;
    grossProfit: number;
  };
}

const MODES: PaymentMode[] = ["cash", "upi", "bank"];

function zeroModes(): ModeAmounts {
  return { cash: 0, upi: 0, bank: 0 };
}

/** Customer payment method → cash / upi / bank, as money_ledger maps it. */
export function paymentMode(method: string): PaymentMode {
  return method === "cash" ? "cash" : method === "upi" ? "upi" : "bank";
}

/** Calendar date of a timestamp in the shop's timezone. */
export function shopDate(timestamp: string, timeZone = APP_TIME_ZONE): string {
  return localDateString(new Date(timestamp), timeZone);
}

/** Today's date in the shop's timezone. */
export function shopToday(timeZone = APP_TIME_ZONE): string {
  return localDateString(new Date(), timeZone);
}

/** "12 Dec 2026, 05:40 pm" in the shop's timezone. */
export function reportDateTime(value: Date, timeZone = APP_TIME_ZONE): string {
  return new Intl.DateTimeFormat("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZone,
  }).format(value);
}

/** The day after a YYYY-MM-DD date. */
export function nextDate(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return next.toISOString().slice(0, 10);
}

/** Minutes the timezone is ahead of UTC at a given instant. */
function zoneOffsetMinutes(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - instant.getTime()) / 60000);
}

/** The instant a calendar day starts in the timezone, as an ISO timestamp. */
export function dayStartInstant(date: string, timeZone = APP_TIME_ZONE): string {
  const [y, m, d] = date.split("-").map(Number);
  const guess = new Date(Date.UTC(y, m - 1, d));
  const offset = zoneOffsetMinutes(guess, timeZone);
  let start = new Date(guess.getTime() - offset * 60000);
  // Around a DST change the offset at the true start can differ from the guess
  const offset2 = zoneOffsetMinutes(start, timeZone);
  if (offset2 !== offset) start = new Date(guess.getTime() - offset2 * 60000);
  return start.toISOString();
}

const sum = (values: number[]) => round2(values.reduce((s, v) => s + v, 0));

/**
 * Builds the report for `date` from loaded rows. Pure: no database access,
 * so it can be checked against known data.
 */
export function buildDailyReport(
  src: DailyReportSource,
  date: string,
  generatedAt: Date = new Date(),
  timeZone = APP_TIME_ZONE
): DailyReport {
  const customerName = new Map(src.customers.map((c) => [c.id, c.name]));
  const accountName = new Map(src.accounts.map((a) => [a.id, a.name]));

  const ledgerToDate = src.ledger.filter((r) => r.entry_date <= date);
  const dayLedger = ledgerToDate.filter((r) => r.entry_date === date);
  const toMoneyLine = (r: LedgerRow): MoneyLine => ({
    source: r.source,
    description: r.description,
    party: r.party,
    mode: r.mode,
    account: r.account_id ? accountName.get(r.account_id) ?? "Unknown account" : "Not linked to an account",
    amount: round2(r.direction * r.amount),
  });
  const byModeOf = (rows: LedgerRow[]) => {
    const out = zeroModes();
    for (const r of rows) out[r.mode] = round2(out[r.mode] + r.amount);
    return out;
  };
  const daySource = (source: LedgerSource) => dayLedger.filter((r) => r.source === source);

  // ── Sales: invoices issued on the day ──
  const isSale = (i: ReportInvoice) => i.status !== "draft" && i.status !== "cancelled";
  const daySales = src.invoices.filter((i) => isSale(i) && i.issue_date === date);
  const completedPayments = src.payments.filter((p) => p.status === "completed");
  const paymentDate = (p: ReportPayment) => shopDate(p.payment_date, timeZone);

  const saleLines: SaleLine[] = daySales.map((inv) => {
    const paidToday = completedPayments.filter((p) => p.invoice_id === inv.id && paymentDate(p) === date);
    const refundedToday = src.customerRefunds
      .filter((r) => r.invoice_id === inv.id && r.refund_date === date)
      .reduce((s, r) => s + r.amount, 0);
    const paid = zeroModes();
    for (const p of paidToday) {
      const mode = paymentMode(p.payment_method);
      paid[mode] = round2(paid[mode] + p.amount);
    }
    const paidNet = paid.cash + paid.upi + paid.bank - refundedToday;
    // Goods returned against the bill by the end of the day are not owed
    // (any refunded part of a return is already taken off paidNet above)
    const returnedByDay = (src.salesReturns ?? [])
      .filter((r) => r.doc_id === inv.id && r.return_date <= date)
      .reduce((s, r) => s + r.total_amount, 0);
    return {
      invoiceNumber: inv.invoice_number,
      customer: (inv.customer_id && customerName.get(inv.customer_id)) || "Walk-in customer",
      total: inv.total_amount,
      gst: inv.tax_amount,
      discount: inv.discount_amount,
      paidCash: paid.cash,
      paidUpi: paid.upi,
      paidBank: paid.bank,
      credit: round2(Math.max(0, inv.total_amount - paidNet - returnedByDay)),
      status: inv.status,
    };
  });

  // Cancelled on the day (or issued on the day and since cancelled). The
  // cancel step is the invoice's last change, so updated_at dates it.
  const cancelled: CancelledLine[] = src.invoices
    .filter(
      (i) => i.status === "cancelled" && (i.issue_date === date || shopDate(i.updated_at, timeZone) === date)
    )
    .map((i) => ({
      invoiceNumber: i.invoice_number,
      customer: (i.customer_id && customerName.get(i.customer_id)) || "Walk-in customer",
      issueDate: i.issue_date,
      total: i.total_amount,
    }));

  const paidAtSale: ModeAmounts = {
    cash: sum(saleLines.map((l) => l.paidCash)),
    upi: sum(saleLines.map((l) => l.paidUpi)),
    bank: sum(saleLines.map((l) => l.paidBank)),
  };
  const customerRefundRows = daySource("customer_refund");
  const refunds = byModeOf(customerRefundRows);

  // ── Collections: every customer payment received on the day ──
  const receiptRows = daySource("customer_payment");
  const received = byModeOf(receiptRows);
  const daySaleIds = new Set(daySales.map((i) => i.id));
  // Every invoice issued on the day, including ones cancelled since: money
  // taken for those is still "for this day's invoices"
  const issuedTodayIds = new Set(
    src.invoices.filter((i) => i.issue_date === date && i.status !== "draft").map((i) => i.id)
  );
  const paymentInvoice = new Map(src.payments.map((p) => [p.id, p.invoice_id]));
  const againstTodays = sum(
    receiptRows.filter((r) => issuedTodayIds.has(paymentInvoice.get(r.source_id) ?? "")).map((r) => r.amount)
  );
  const receivedTotal = sum(receiptRows.map((r) => r.amount));

  // Customer dues at the end of the day: issued invoices up to the day, less
  // payments received by then, plus any money paid back after a price cut.
  const paidByInvoice = new Map<string, number>();
  for (const p of completedPayments) {
    if (!p.invoice_id || paymentDate(p) > date) continue;
    paidByInvoice.set(p.invoice_id, (paidByInvoice.get(p.invoice_id) ?? 0) + p.amount);
  }
  for (const r of src.customerRefunds) {
    if (!r.invoice_id || r.refund_date > date) continue;
    paidByInvoice.set(r.invoice_id, (paidByInvoice.get(r.invoice_id) ?? 0) - r.amount);
  }
  // A sales return settles its whole value against the bill (any part above
  // the due was refunded, and that refund is added back just above)
  for (const r of src.salesReturns ?? []) {
    if (r.return_date > date) continue;
    paidByInvoice.set(r.doc_id, (paidByInvoice.get(r.doc_id) ?? 0) + r.total_amount);
  }
  const dueByCustomer = new Map<string, number>();
  for (const inv of src.invoices) {
    if (!isSale(inv) || inv.issue_date > date) continue;
    const due = round2(inv.total_amount - (paidByInvoice.get(inv.id) ?? 0));
    if (due <= 0) continue;
    const key = inv.customer_id ?? "";
    dueByCustomer.set(key, round2((dueByCustomer.get(key) ?? 0) + due));
  }
  const customerPhone = new Map(src.customers.map((c) => [c.id, c.phone]));
  const customerOutstanding: BalanceLine[] = Array.from(dueByCustomer, ([id, amount]) => ({
    name: customerName.get(id) || "Walk-in customer",
    phone: customerPhone.get(id) ?? null,
    amount,
  })).sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name));

  // ── Purchases ──
  const supplierName = new Map(src.suppliers.map((s) => [s.id, s.name]));
  const liveBills = src.bills.filter((b) => b.status !== "cancelled");
  const dayBills = liveBills.filter((b) => b.bill_date === date);
  const purchaseLines: PurchaseLine[] = dayBills.map((b) => ({
    supplier: supplierName.get(b.supplier_id) ?? "",
    billNumber: b.bill_number ?? "",
    isPurchaseInvoice: Boolean(b.is_purchase_invoice),
    amount: b.amount,
    gst: Number(b.tax_amount ?? 0),
    paid: b.amount_paid,
    due: b.amount_due,
    status: b.status,
  }));
  const supplierPaymentRows = daySource("supplier_payment");
  const supplierRefundRows = daySource("supplier_refund");

  const supplierBalance = new Map<string, number>();
  for (const s of src.suppliers) supplierBalance.set(s.id, Number(s.opening_balance) || 0);
  const addTo = (id: string, v: number) => supplierBalance.set(id, (supplierBalance.get(id) ?? 0) + v);
  for (const b of liveBills) if (b.bill_date <= date) addTo(b.supplier_id, b.amount);
  for (const p of src.supplierPayments) if (p.payment_date <= date) addTo(p.supplier_id, -p.amount);
  for (const r of src.supplierRefunds) if (r.refund_date <= date) addTo(r.supplier_id, r.amount);
  for (const r of src.purchaseReturns ?? []) if (r.return_date <= date && r.party_id) addTo(r.party_id, -r.total_amount);
  const supplierOutstanding: BalanceLine[] = [];
  const supplierAdvances: BalanceLine[] = [];
  for (const [id, raw] of supplierBalance) {
    const amount = round2(raw);
    if (amount > 0) supplierOutstanding.push({ name: supplierName.get(id) ?? "", amount });
    else if (amount < 0) supplierAdvances.push({ name: supplierName.get(id) ?? "", amount: -amount });
  }
  supplierOutstanding.sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name));
  supplierAdvances.sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name));

  // ── Expenses, salaries, other income ──
  const expenseRows = daySource("expense");
  const salaryRows = daySource("salary");
  const incomeRows = daySource("income");

  // ── Account reconciliation: opening + the day's money = closing ──
  const accounts: AccountReconciliation[] = [];
  for (const a of src.accounts) {
    const rows = ledgerToDate.filter((r) => r.account_id === a.id);
    const before = rows.filter((r) => r.entry_date < date);
    const today = rows.filter((r) => r.entry_date === date);
    if (!a.is_active && today.length === 0 && round2(a.opening_balance + sum(before.map((r) => r.direction * r.amount))) === 0) {
      continue; // closed account with nothing in it
    }
    const of = (source: LedgerSource) => sum(today.filter((r) => r.source === source).map((r) => r.amount));
    const opening = round2(a.opening_balance + sum(before.map((r) => r.direction * r.amount)));
    const moneyIn = sum(today.filter((r) => r.direction > 0).map((r) => r.amount));
    const moneyOut = sum(today.filter((r) => r.direction < 0).map((r) => r.amount));
    accounts.push({
      id: a.id,
      name: a.name,
      kind: a.kind,
      isActive: a.is_active,
      opening,
      customerReceipts: of("customer_payment"),
      otherIncome: of("income"),
      supplierRefunds: of("supplier_refund"),
      transfersIn: of("transfer_in"),
      investments: of("investment"),
      supplierPayments: of("supplier_payment"),
      expenses: of("expense"),
      salaries: of("salary"),
      customerRefunds: of("customer_refund"),
      transfersOut: of("transfer_out"),
      moneyIn,
      moneyOut,
      closing: round2(opening + moneyIn - moneyOut),
    });
  }
  const kindOrder = (k: PaymentMode) => MODES.indexOf(k);
  accounts.sort((x, y) => kindOrder(x.kind) - kindOrder(y.kind) || x.name.localeCompare(y.name));

  const numericKeys = [
    "opening", "customerReceipts", "otherIncome", "supplierRefunds", "transfersIn", "investments",
    "supplierPayments", "expenses", "salaries", "customerRefunds", "transfersOut",
    "moneyIn", "moneyOut", "closing",
  ] as const;
  const modeTotals = MODES.map((kind) => {
    const list = accounts.filter((a) => a.kind === kind);
    const total = { kind, accountCount: list.length } as DailyReport["modeTotals"][number];
    for (const k of numericKeys) total[k] = sum(list.map((a) => a[k]));
    return total;
  });

  // ── Stock ──
  const stockLines: StockLine[] = src.stockMovements
    .filter((m) => shopDate(m.created_at, timeZone) === date)
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map((m) => ({
      product: m.product?.name ?? "Deleted product",
      unit: m.product?.unit_of_measure ?? "",
      type: m.movement_type,
      change: round2(Number(m.quantity_after) - Number(m.quantity_before)),
      before: Number(m.quantity_before),
      after: Number(m.quantity_after),
      note: m.notes ?? "",
      time: new Intl.DateTimeFormat("en-IN", {
        timeZone,
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
      }).format(new Date(m.created_at)),
    }));
  const qtyOf = (type: string) =>
    round2(stockLines.filter((l) => l.type === type).reduce((s, l) => s + Math.abs(l.change), 0));

  // ── Profit ──
  const cash = computeProfitAndLoss(
    src.ledger, src.entries, date, date, "all", src.gstShare, src.supplierGstShare
  );
  const salesExGst = sum(daySales.map((i) => i.total_amount - i.tax_amount));
  const dayItems = src.invoiceItems.filter((it) => daySaleIds.has(it.invoice_id));
  // Cost of what was sold: each line's cost when it was billed (older lines: today's cost price)
  const costOfGoods = sum(
    dayItems.map((it) => (it.product_id ? Number(it.quantity) * (lineUnitCost(it) ?? 0) : 0))
  );
  const linesWithoutCost = dayItems.filter((it) => !it.product_id || !lineUnitCost(it)).length;
  // Goods brought back today: their value leaves sales and their cost leaves the cost of goods
  const dayReturnIds = new Set((src.salesReturns ?? []).filter((r) => r.return_date === date).map((r) => r.id));
  const returnsExGst = sum(
    (src.salesReturns ?? []).filter((r) => dayReturnIds.has(r.id)).map((r) => r.total_amount - r.tax_amount)
  );
  const returnedCost = sum(
    (src.salesReturnItems ?? []).filter((it) => dayReturnIds.has(it.return_id)).map((it) => it.quantity * (it.unit_cost ?? 0))
  );

  const invoiceNumber = new Map(src.invoices.map((i) => [i.id, i.invoice_number]));
  const billNumber = new Map(src.bills.map((b) => [b.id, b.bill_number ?? "(no number)"]));
  const toReturnLine = (r: ReportReturn, party: Map<string, string>, against: Map<string, string>): ReturnLine => ({
    number: r.return_number,
    party: (r.party_id && party.get(r.party_id)) || "",
    against: against.get(r.doc_id) ?? "",
    total: r.total_amount,
    tax: r.tax_amount,
    applied: r.applied_to_due,
    refund: r.refund_amount,
  });
  const daySalesReturns = (src.salesReturns ?? []).filter((r) => r.return_date === date)
    .map((r) => toReturnLine(r, customerName, invoiceNumber));
  const dayPurchaseReturns = (src.purchaseReturns ?? []).filter((r) => r.return_date === date)
    .map((r) => toReturnLine(r, supplierName, billNumber));

  const totalSales = sum(daySales.map((i) => i.total_amount));
  const discounts = sum(daySales.map((i) => i.discount_amount));
  const gst = sum(daySales.map((i) => i.tax_amount));

  return {
    date,
    generatedAt,
    shop: src.shop,
    sales: {
      invoiceCount: daySales.length,
      totalSales,
      // total + bill discount: right for bills with GST on top and inside the price
      grossAmount: round2(totalSales + discounts),
      retailSales: sum(daySales.filter((i) => i.price_type !== "wholesale").map((i) => i.total_amount)),
      retailCount: daySales.filter((i) => i.price_type !== "wholesale").length,
      wholesaleSales: sum(daySales.filter((i) => i.price_type === "wholesale").map((i) => i.total_amount)),
      wholesaleCount: daySales.filter((i) => i.price_type === "wholesale").length,
      discounts,
      gst,
      paidAtSale,
      creditSales: sum(saleLines.map((l) => l.credit)),
      lines: saleLines,
      cancelled,
      cancelledAmount: sum(cancelled.map((c) => c.total)),
      refunds,
      refundTotal: sum(customerRefundRows.map((r) => r.amount)),
      returns: daySalesReturns,
      returnsTotal: sum(daySalesReturns.map((r) => r.total)),
      returnsTax: sum(daySalesReturns.map((r) => r.tax)),
      netSales: round2(totalSales - sum(daySalesReturns.map((r) => r.total))),
    },
    collections: {
      received,
      total: receivedTotal,
      againstEarlierInvoices: round2(receivedTotal - againstTodays),
      againstTodaysInvoices: againstTodays,
      paymentCount: receiptRows.length,
      outstanding: customerOutstanding,
      outstandingTotal: sum(customerOutstanding.map((c) => c.amount)),
    },
    purchases: {
      billCount: dayBills.length,
      purchaseInvoiceCount: dayBills.filter((b) => b.is_purchase_invoice).length,
      amount: sum(dayBills.map((b) => b.amount)),
      gst: sum(dayBills.map((b) => Number(b.tax_amount ?? 0))),
      lines: purchaseLines,
      paid: byModeOf(supplierPaymentRows),
      paidTotal: sum(supplierPaymentRows.map((r) => r.amount)),
      refunds: byModeOf(supplierRefundRows),
      refundTotal: sum(supplierRefundRows.map((r) => r.amount)),
      returns: dayPurchaseReturns,
      returnsTotal: sum(dayPurchaseReturns.map((r) => r.total)),
      returnsTax: sum(dayPurchaseReturns.map((r) => r.tax)),
      outstanding: supplierOutstanding,
      outstandingTotal: sum(supplierOutstanding.map((s) => s.amount)),
      advances: supplierAdvances,
      advancesTotal: sum(supplierAdvances.map((s) => s.amount)),
    },
    expenses: {
      lines: expenseRows.map(toMoneyLine),
      byMode: byModeOf(expenseRows),
      total: sum(expenseRows.map((r) => r.amount)),
      salaries: salaryRows.map(toMoneyLine),
      salaryByMode: byModeOf(salaryRows),
      salaryTotal: sum(salaryRows.map((r) => r.amount)),
      otherIncome: incomeRows.map(toMoneyLine),
      otherIncomeByMode: byModeOf(incomeRows),
      otherIncomeTotal: sum(incomeRows.map((r) => r.amount)),
    },
    investments: {
      lines: daySource("investment").map(toMoneyLine),
      byMode: byModeOf(daySource("investment")),
      total: sum(daySource("investment").map((r) => r.amount)),
    },
    accounts,
    modeTotals,
    unlinked: dayLedger.filter((r) => !r.account_id).map(toMoneyLine),
    dayBook: dayLedger.map(toMoneyLine),
    stock: {
      lines: stockLines,
      purchasedQty: qtyOf("purchase"),
      soldQty: qtyOf("sale"),
      returnedQty: qtyOf("return"),
      adjustedQty: qtyOf("adjustment"),
      damagedQty: qtyOf("damage"),
      openingQty: qtyOf("opening_stock"),
      returnedToSupplierQty: qtyOf("purchase_return"),
      productsMoved: new Set(src.stockMovements.filter((m) => shopDate(m.created_at, timeZone) === date).map((m) => m.product_id)).size,
    },
    profit: {
      cash,
      salesExGst,
      returnsExGst,
      costOfGoods,
      returnedCost,
      linesWithoutCost,
      grossProfit: round2(salesExGst - returnsExGst - (costOfGoods - returnedCost)),
    },
  };
}

// ─── Loading ───────────────────────────────────────────────────────────────

const num = (v: unknown) => Number(v ?? 0);

/** Splits a list so `in (...)` filters stay a sensible URL length. */
function chunks<T>(list: T[], size = 100): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Reads everything the report for `date` needs. Read-only: only selects.
 * Rows dated after the report day are left out where the date allows it,
 * so a past day's report shows the books as they stood that evening.
 */
export async function loadDailyReportSource(date: string, timeZone = APP_TIME_ZONE): Promise<DailyReportSource> {
  const dayEnd = dayStartInstant(nextDate(date), timeZone);
  const dayStart = dayStartInstant(date, timeZone);

  const [
    settings, accounts, ledger, invoices, payments, customerRefunds, customers,
    entries, suppliers, bills, supplierPayments, supplierRefunds, stockMovements, supplierPaymentBills,
  ] = await Promise.all([
    loadAll<{ id: string; key: string; value: unknown }>("settings", "key", true, (q) =>
      q.in("key", ["shop_name", "shop_address", "shop_phone", "shop_gstin"])
    ),
    loadAll<FinanceAccount>("finance_accounts", "name"),
    loadAll<LedgerRow>("money_ledger", "entry_date", true, (q) => q.lte("entry_date", date)),
    loadAll<ReportInvoice>("invoices", "issue_date", true, (q) =>
      q.select(
        "id, invoice_number, customer_id, status, issue_date, subtotal, tax_amount, discount_amount, total_amount, amount_paid, amount_due, updated_at, price_type"
      )
    ),
    loadAll<ReportPayment>("payments", "payment_date", true, (q) =>
      q.select("id, invoice_id, payment_date, amount, payment_method, status").lt("payment_date", dayEnd)
    ),
    loadAll<ReportCustomerRefund>("customer_refunds", "refund_date", true, (q) =>
      q.select("id, invoice_id, amount, refund_date").lte("refund_date", date)
    ),
    loadAll<{ id: string; name: string; phone: string | null }>("customers", "name", true, (q) =>
      q.select("id, name, phone")
    ),
    loadAll<FinanceEntry>("finance_entries", "entry_date", true, (q) => q.eq("entry_date", date)),
    loadAll<{ id: string; name: string; opening_balance: number }>("suppliers", "name", true, (q) =>
      q.select("id, name, opening_balance")
    ),
    loadAll<SupplierBill>("supplier_bills", "bill_date", true, (q) => q.lte("bill_date", date)),
    loadAll<ReportSupplierPayment>("supplier_payments", "payment_date", true, (q) =>
      q.select("id, supplier_id, payment_date, amount").lte("payment_date", date)
    ),
    loadAll<ReportSupplierRefund>("supplier_refunds", "refund_date", true, (q) =>
      q.select("id, supplier_id, refund_date, amount").lte("refund_date", date)
    ),
    loadAll<ReportStockMovement>("stock_movements", "created_at", true, (q) =>
      q
        .select(
          "id, product_id, movement_type, quantity, quantity_before, quantity_after, reference_type, notes, created_at, product:products(name, unit_of_measure)"
        )
        .gte("created_at", dayStart)
        .lt("created_at", dayEnd)
    ),
    // Each supplier payment of the day with its bill, for the GST in it
    loadAll<{ id: string; bill: { amount: number; tax_amount: number | null } | null }>(
      "supplier_payments", "id", true, (q) =>
        q.select("id, bill:supplier_bills!supplier_bill_id(amount, tax_amount)").eq("payment_date", date)
    ),
  ]);

  // Returns up to the day (the tables exist once the returns migration is run)
  type RawReturn = { id: string; return_number: string; invoice_id?: string; bill_id?: string; customer_id?: string | null; supplier_id?: string; return_date: string; total_amount: number; tax_amount: number; applied_to_due: number; refund_amount: number };
  const [salesReturnRows, purchaseReturnRows] = await Promise.all([
    loadAll<RawReturn>("sales_returns", "return_date", true, (q) =>
      q.select("id, return_number, invoice_id, customer_id, return_date, total_amount, tax_amount, applied_to_due, refund_amount").lte("return_date", date)
    ).catch(() => [] as RawReturn[]),
    loadAll<RawReturn>("purchase_returns", "return_date", true, (q) =>
      q.select("id, return_number, bill_id, supplier_id, return_date, total_amount, tax_amount, applied_to_due, refund_amount").lte("return_date", date)
    ).catch(() => [] as RawReturn[]),
  ]);

  // Lines of the day's sales returns, with the cost per unit of the bill line they came from
  type RawReturnItem = { return_id: string; invoice_item_id: string | null; quantity: number };
  type RawItemCost = { id: string; unit_cost: number | null; product: { cost_price: number | null } | null };
  const dayReturnIds = salesReturnRows.filter((r) => r.return_date === date).map((r) => r.id);
  const returnItemRows = (await Promise.all(
    chunks(dayReturnIds).map((ids) =>
      loadAll<RawReturnItem>("sales_return_items", "id", true, (q) =>
        q.select("id, return_id, invoice_item_id, quantity").in("return_id", ids)
      ).catch(() => [] as RawReturnItem[])
    )
  )).flat();
  const returnedLineIds = [...new Set(returnItemRows.map((r) => r.invoice_item_id).filter((x): x is string => !!x))];
  const returnedLineCost = new Map(
    (await Promise.all(
      chunks(returnedLineIds).map((ids) =>
        loadAll<RawItemCost>("invoice_items", "id", true, (q) =>
          q.select("id, unit_cost, product:products(cost_price)").in("id", ids)
        )
      )
    )).flat().map((it) => [it.id, lineUnitCost(it)])
  );
  const salesReturnItems: ReportReturnItem[] = returnItemRows.map((r) => ({
    return_id: r.return_id,
    quantity: num(r.quantity),
    unit_cost: r.invoice_item_id ? returnedLineCost.get(r.invoice_item_id) ?? null : null,
  }));
  const toReturn = (r: RawReturn): ReportReturn => ({
    id: r.id, return_number: r.return_number, doc_id: (r.invoice_id ?? r.bill_id) as string,
    party_id: (r.customer_id ?? r.supplier_id) ?? null, return_date: r.return_date,
    total_amount: num(r.total_amount), tax_amount: num(r.tax_amount),
    applied_to_due: num(r.applied_to_due), refund_amount: num(r.refund_amount),
  });

  const setting = (k: string) => {
    const v = settings.find((s) => s.key === k)?.value;
    return typeof v === "string" ? v.trim() : "";
  };

  const invoiceRows = invoices.map((i) => ({
    ...i,
    subtotal: num(i.subtotal),
    tax_amount: num(i.tax_amount),
    discount_amount: num(i.discount_amount),
    total_amount: num(i.total_amount),
    amount_paid: num(i.amount_paid),
    amount_due: num(i.amount_due),
  }));
  const invoiceById = new Map(invoiceRows.map((i) => [i.id, i]));

  // Items of the day's invoices, for the cost of goods sold
  const dayInvoiceIds = invoiceRows
    .filter((i) => i.issue_date === date && i.status !== "draft" && i.status !== "cancelled")
    .map((i) => i.id);
  const itemPages = await Promise.all(
    chunks(dayInvoiceIds).map((ids) =>
      loadAll<ReportInvoiceItem>("invoice_items", "id", true, (q) =>
        q.select("id, invoice_id, product_id, quantity, unit_cost, product:products(cost_price)").in("invoice_id", ids)
      )
    )
  );

  // GST share of each customer payment, as on the Profit & Loss page
  const gstShare = new Map<string, number>();
  for (const p of payments) {
    const inv = p.invoice_id ? invoiceById.get(p.invoice_id) : undefined;
    if (inv && inv.total_amount > 0 && inv.tax_amount > 0) gstShare.set(p.id, inv.tax_amount / inv.total_amount);
  }
  const supplierGstShare = new Map<string, number>();
  for (const p of supplierPaymentBills) {
    const total = num(p.bill?.amount);
    const tax = num(p.bill?.tax_amount);
    if (total > 0 && tax > 0) supplierGstShare.set(p.id, tax / total);
  }

  return {
    shop: {
      name: setting("shop_name"),
      address: setting("shop_address"),
      phone: setting("shop_phone"),
      gstin: setting("shop_gstin"),
    },
    accounts: accounts.map((a) => ({ ...a, opening_balance: num(a.opening_balance) })),
    ledger,
    invoices: invoiceRows,
    payments: payments.map((p) => ({ ...p, amount: num(p.amount) })),
    customerRefunds: customerRefunds.map((r) => ({ ...r, amount: num(r.amount) })),
    customers,
    invoiceItems: itemPages.flat().map((it) => ({ ...it, quantity: num(it.quantity) })),
    entries: entries.map((e) => ({ ...e, amount: num(e.amount) })),
    suppliers: suppliers.map((s) => ({ ...s, opening_balance: num(s.opening_balance) })),
    bills: bills.map((b) => ({
      ...b,
      amount: num(b.amount),
      amount_paid: num(b.amount_paid),
      amount_due: num(b.amount_due),
      tax_amount: num(b.tax_amount),
    })),
    supplierPayments: supplierPayments.map((p) => ({ ...p, amount: num(p.amount) })),
    supplierRefunds: supplierRefunds.map((r) => ({ ...r, amount: num(r.amount) })),
    salesReturns: salesReturnRows.map(toReturn),
    salesReturnItems,
    purchaseReturns: purchaseReturnRows.map(toReturn),
    stockMovements: stockMovements.map((m) => ({
      ...m,
      quantity: num(m.quantity),
      quantity_before: num(m.quantity_before),
      quantity_after: num(m.quantity_after),
    })),
    gstShare,
    supplierGstShare,
  };
}

/** Loads and builds the report in one step. */
export async function generateDailyReport(date: string): Promise<DailyReport> {
  const source = await loadDailyReportSource(date);
  return buildDailyReport(source, date, new Date());
}
