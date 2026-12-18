import type { Metadata } from "next";
import { fetchAllRows } from "@/lib/db";
import { getServerSupabase } from "@/lib/supabaseServer";
import { APP_TIME_ZONE, localDateString } from "@/lib/billing";
import { WALK_IN_NAME } from "@/lib/walkIn";
import {
  FileText,
  Users,
  Package,
  CreditCard,
  TrendingUp,
  IndianRupee,
  Box,
  AlertCircle,
  ArrowRight,
} from "lucide-react";
import Link from "next/link";
import { formatCurrency, formatDate, cn } from "@/lib/utils";
import type { Invoice, Product, Customer } from "@/types/database";
import { DatabaseStatusBanner } from "@/components/layout/DatabaseStatusBanner";

export const metadata: Metadata = {
  title: "Dashboard",
};

// Live figures: never prerender this page at build time
export const dynamic = "force-dynamic";

const quickLinks = [
  {
    label: "Create Invoice",
    description: "Generate a new invoice",
    href: "/dashboard/invoices/new",
    icon: FileText,
  },
  {
    label: "Add Customer",
    description: "Register a new customer",
    href: "/dashboard/customers",
    icon: Users,
  },
  {
    label: "Add Product",
    description: "Add a new product",
    href: "/dashboard/products/new",
    icon: Package,
  },
  {
    label: "Record Payment",
    description: "Log an invoice payment",
    href: "/dashboard/payments",
    icon: CreditCard,
  },
];

type RecentInvoice = Invoice & {
  customer?: Customer | Customer[] | null;
};

export default async function DashboardPage() {
  let invoices: Invoice[] | null = null;
  let totalCustomers: number | null = 0;
  let products: Product[] | null = null;
  let recentInvoices: RecentInvoice[] | null = null;
  let salesReturns: { total_amount: number; return_date: string }[] = [];
  let fetchError: string | null = null;

  // Server-side client that carries the signed-in session (RLS needs it).
  // Reading cookies also makes this page render per request instead of being
  // prerendered once at build time.
  const supabase = await getServerSupabase();

  if (!supabase) {
    fetchError = "Database connection is not configured.";
  } else {
    try {
      // Settle the session once before the parallel queries below; otherwise
      // each query resolves the access token on its own and one can go out
      // with a stale token (seen as a single 401 right after login)
      // getSession avoids a network round trip unless a refresh is due; the
      // database verifies the token on every query
      const {
        data: { session },
      } = await supabase.auth.getSession();

      if (!session) {
        throw new Error(
          "Your database session has expired. Please log out and log in again."
        );
      }

      const [invoiceRes, customerRes, productRes, recentRes, returnRes] = await Promise.all([
        fetchAllRows<Invoice>(() =>
          supabase
            .from("invoices")
            .select("id, status, total_amount, amount_due, issue_date")
            .not("status", "in", "(draft,cancelled)")
            .order("id")
        ),
        supabase
          .from("customers")
          .select("id", { count: "exact", head: true })
          .eq("is_active", true)
          // The shared walk-in record isn't a real customer
          .not("name", "ilike", WALK_IN_NAME),
        fetchAllRows<Product>(() =>
          supabase
            .from("products")
            .select(
              "id, name, sku, stock_quantity, min_stock_level, unit_of_measure"
            )
            .eq("is_active", true)
            .order("id")
        ),
        supabase
          .from("invoices")
          .select(
            "id, invoice_number, total_amount, status, created_at, customer:customers(name)"
          )
          .order("created_at", { ascending: false })
          .limit(5),
        // Goods brought back: sales are shown after returns, as on the Daily report
        fetchAllRows<{ total_amount: number; return_date: string }>(() =>
          supabase.from("sales_returns").select("total_amount, return_date").order("id")
        ),
      ]);

      const firstError =
        invoiceRes.error ?? customerRes.error ?? productRes.error ?? recentRes.error ?? returnRes.error;
      if (firstError) throw new Error(firstError.message);

      invoices = invoiceRes.data;
      totalCustomers = customerRes.count;
      products = productRes.data;
      recentInvoices = (recentRes.data as unknown as RecentInvoice[]) || [];
      salesReturns = returnRes.data || [];
    } catch (err: unknown) {
      fetchError =
        err instanceof Error
          ? err.message
          : "Failed to fetch database data";
    }
  }

  // "Today" in the shop's timezone — the server itself usually runs in UTC
  const today = localDateString(new Date(), APP_TIME_ZONE);

  let totalSales = 0;
  let todaysSales = 0;
  let pendingBalance = 0;
  const totalInvoices = invoices?.length || 0;

  // Drafts and cancelled invoices are already excluded by the query
  invoices?.forEach((inv: Invoice) => {
    totalSales += Number(inv.total_amount);

    if (inv.issue_date === today) {
      todaysSales += Number(inv.total_amount);
    }

    pendingBalance += Number(inv.amount_due);
  });

  // Returns reduce sales on the day the goods came back
  salesReturns.forEach((r) => {
    totalSales -= Number(r.total_amount);
    if (r.return_date === today) todaysSales -= Number(r.total_amount);
  });

  const totalProducts = products?.length || 0;
  let currentStock = 0;
  let productsInStock = 0;
  // Quantities in different units (pcs, kg, litres) can't be added up
  const stockUnits = new Set<string>();
  let lowStockCount = 0;
  const lowStockProducts: Product[] = [];

  products?.forEach((prod: Product) => {
    const stock = Number(prod.stock_quantity);
    const minStock = Number(prod.min_stock_level);

    currentStock += stock;
    stockUnits.add((prod.unit_of_measure || "pcs").trim().toLowerCase());
    if (stock > 0) productsInStock++;

    if (stock <= minStock) {
      lowStockCount++;
      lowStockProducts.push(prod);
    }
  });

  lowStockProducts.sort(
    (a, b) =>
      Number(a.stock_quantity) - Number(b.stock_quantity)
  );

  const recentLowStock = lowStockProducts.slice(0, 5);

  const stats = [
    {
      label: "Today's Sales",
      value: formatCurrency(todaysSales),
      icon: TrendingUp,
      iconBg: "bg-emerald-100 dark:bg-emerald-900/30",
      iconColor: "text-emerald-600 dark:text-emerald-400",
    },
    {
      label: "Total Sales",
      value: formatCurrency(totalSales),
      icon: IndianRupee,
      iconBg: "bg-indigo-100 dark:bg-indigo-900/30",
      iconColor: "text-indigo-600 dark:text-indigo-400",
    },
    {
      label: "Total Invoices",
      value: totalInvoices.toString(),
      icon: FileText,
      iconBg: "bg-blue-100 dark:bg-blue-900/30",
      iconColor: "text-blue-600 dark:text-blue-400",
    },
    {
      label: "Pending Balance",
      value: formatCurrency(pendingBalance),
      icon: CreditCard,
      iconBg: "bg-amber-100 dark:bg-amber-900/30",
      iconColor: "text-amber-600 dark:text-amber-400",
    },
    {
      label: "Total Customers",
      value: (totalCustomers || 0).toString(),
      icon: Users,
      iconBg: "bg-violet-100 dark:bg-violet-900/30",
      iconColor: "text-violet-600 dark:text-violet-400",
    },
    {
      label: "Total Products",
      value: totalProducts.toString(),
      icon: Package,
      iconBg: "bg-fuchsia-100 dark:bg-fuchsia-900/30",
      iconColor: "text-fuchsia-600 dark:text-fuchsia-400",
    },
    {
      label: stockUnits.size > 1 ? "Products in Stock" : "Current Stock",
      value:
        stockUnits.size > 1
          ? productsInStock.toString()
          : `${Math.round(currentStock * 100) / 100}${stockUnits.size === 1 ? ` ${[...stockUnits][0]}` : ""}`,
      icon: Box,
      iconBg: "bg-cyan-100 dark:bg-cyan-900/30",
      iconColor: "text-cyan-600 dark:text-cyan-400",
    },
    {
      label: "Low Stock Items",
      value: lowStockCount.toString(),
      icon: AlertCircle,
      iconBg: "bg-rose-100 dark:bg-rose-900/30",
      iconColor: "text-rose-600 dark:text-rose-400",
    },
  ];

  return (
    <div className="space-y-6">
      <DatabaseStatusBanner error={fetchError} />

      <div>
        <h2 className="text-2xl font-bold text-gray-900 dark:text-white">
          Dashboard
        </h2>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
          Overview of your billing and inventory status
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {stats.map((stat) => {
          const Icon = stat.icon;

          return (
            <div
              key={stat.label}
              className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-5 shadow-sm"
            >
              <div className="flex items-center justify-between mb-3">
                <div
                  className={`w-10 h-10 rounded-lg ${stat.iconBg} flex items-center justify-center`}
                >
                  <Icon className={`w-5 h-5 ${stat.iconColor}`} />
                </div>
              </div>

              <div>
                <p className="text-2xl font-bold text-gray-900 dark:text-white">
                  {stat.value}
                </p>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
                  {stat.label}
                </p>
              </div>
            </div>
          );
        })}
      </div>

      <div>
        <h3 className="text-lg font-semibold text-gray-900 dark:text-white mb-3">
          Quick Actions
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {quickLinks.map((link) => {
            const Icon = link.icon;

            return (
              <Link
                key={link.href}
                href={link.href}
                className="group bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-5 hover:border-indigo-300 dark:hover:border-indigo-600 hover:shadow-sm transition-all"
              >
                <div className="flex items-center gap-3 mb-2">
                  <div className="w-9 h-9 rounded-lg bg-indigo-50 dark:bg-indigo-900/30 flex items-center justify-center group-hover:bg-indigo-100 dark:group-hover:bg-indigo-900/50 transition-colors">
                    <Icon className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                  </div>

                  <ArrowRight className="w-4 h-4 text-gray-300 dark:text-gray-600 ml-auto group-hover:text-indigo-400 transition-colors" />
                </div>

                <p className="text-sm font-semibold text-gray-900 dark:text-white">
                  {link.label}
                </p>

                <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                  {link.description}
                </p>
              </Link>
            );
          })}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-5 shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-lg font-semibold text-gray-900 dark:text-white">
              Recent Invoices
            </h3>

            <Link
              href="/dashboard/invoices"
              className="text-sm text-indigo-600 dark:text-indigo-400 hover:underline"
            >
              View all
            </Link>
          </div>

          {recentInvoices && recentInvoices.length > 0 ? (
            <div className="space-y-4">
              {recentInvoices.map((inv) => {
                const customer = Array.isArray(inv.customer)
                  ? inv.customer[0]
                  : inv.customer;

                return (
                  <div
                    key={inv.id}
                    className="flex items-center justify-between p-3 rounded-lg bg-gray-50 dark:bg-gray-700/50"
                  >
                    <div>
                      <p className="text-sm font-medium text-gray-900 dark:text-white">
                        {inv.invoice_number}
                      </p>

                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                        {customer?.name || "Unknown"} •{" "}
                        {formatDate(inv.created_at)}
                      </p>
                    </div>

                    <div className="text-right">
                      <p className="text-sm font-semibold text-gray-900 dark:text-white">
                        {formatCurrency(Number(inv.total_amount))}
                      </p>

                      <span
                        className={cn(
                          "text-xs font-medium px-2 py-0.5 rounded-full mt-1 inline-block",
                          inv.status === "paid" &&
                            "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400",
                          inv.status === "overdue" &&
                            "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
                          inv.status === "draft" &&
                            "bg-gray-200 text-gray-700 dark:bg-gray-600 dark:text-gray-300",
                          !["paid", "overdue", "draft"].includes(
                            inv.status
                          ) &&
                            "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400"
                        )}
                      >
                        {inv.status.charAt(0).toUpperCase() +
                          inv.status.slice(1)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="text-center py-8">
              <FileText className="w-10 h-10 text-gray-300 dark:text-gray-600 mx-auto mb-2" />
              <p className="text-sm text-gray-500 dark:text-gray-400">
                No invoices yet.
              </p>
            </div>
          )}
        </div>

        <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-5 shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-lg font-semibold text-gray-900 dark:text-white">
              Low Stock Alerts
            </h3>

            <Link
              href="/dashboard/products"
              className="text-sm text-indigo-600 dark:text-indigo-400 hover:underline"
            >
              Manage stock
            </Link>
          </div>

          {recentLowStock && recentLowStock.length > 0 ? (
            <div className="space-y-4">
              {recentLowStock.map((prod: Product) => (
                <div
                  key={prod.id}
                  className="flex items-center justify-between p-3 rounded-lg bg-gray-50 dark:bg-gray-700/50"
                >
                  <div>
                    <p className="text-sm font-medium text-gray-900 dark:text-white">
                      {prod.name}
                    </p>

                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                      SKU: {prod.sku}
                    </p>
                  </div>

                  <div className="text-right flex items-center gap-3">
                    <div>
                      <p className="text-sm font-bold text-red-600 dark:text-red-400">
                        {prod.stock_quantity} {prod.unit_of_measure}
                      </p>

                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                        Min: {prod.min_stock_level}
                      </p>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-center py-8">
              <Box className="w-10 h-10 text-gray-300 dark:text-gray-600 mx-auto mb-2" />
              <p className="text-sm text-gray-500 dark:text-gray-400">
                All products are adequately stocked.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}