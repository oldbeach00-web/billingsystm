// Title shown in the top header for each page. More specific paths first.
const PAGE_TITLES: [prefix: string, title: string][] = [
  ["/dashboard/invoices/new", "New Bill"],
  ["/dashboard/invoices/", "Invoice"],
  ["/dashboard/invoices", "Invoices"],
  ["/dashboard/customers", "Customers"],
  ["/dashboard/due", "Balance Amount"],
  ["/dashboard/products/new", "Add Product"],
  ["/dashboard/products/", "Edit Product"],
  ["/dashboard/products", "Products"],
  ["/dashboard/categories", "Categories"],
  ["/dashboard/payments", "Payments"],
  ["/dashboard/stock", "Stock"],
  ["/dashboard/income-expense", "Income & Expenses"],
  ["/dashboard/investments", "Investments"],
  ["/dashboard/profit-loss", "Profit & Loss"],
  ["/dashboard/staff", "Staff & Salaries"],
  ["/dashboard/accounts", "Bank & Accounts"],
  ["/dashboard/suppliers/purchases/new", "New Purchase Invoice"],
  ["/dashboard/suppliers/purchases/", "Purchase Invoice"],
  ["/dashboard/suppliers/purchases", "Purchase Invoices"],
  ["/dashboard/suppliers", "Suppliers"],
  ["/dashboard/returns/", "Return Note"],
  ["/dashboard/returns", "Returns"],
  ["/dashboard/reports/daily", "Daily Closing Report"],
  ["/dashboard/reports", "Reports"],
  ["/dashboard/history", "Change History"],
  ["/dashboard/settings", "Settings"],
];

export function pageTitle(pathname: string | null | undefined): string {
  const path = (pathname || "").replace(/\/+$/, "");
  for (const [prefix, title] of PAGE_TITLES) {
    if (prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix || path.startsWith(`${prefix}/`)) {
      return title;
    }
  }
  return "Dashboard";
}
