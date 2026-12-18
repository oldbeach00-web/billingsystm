"use client";

import type { PriceType } from "@/lib/priceType";
import { useState, useEffect, useCallback } from "react";
import { db } from "@/lib/db";
import type { Invoice, Customer, InvoiceItem, Product } from "@/types/database";
import {
  FileText,
  Plus,
  Loader2,
  Search,
  Printer,
  Calendar,
  X,
  ChevronLeft,
  ChevronRight,
  Ban,
  Pencil,
  Undo2,
} from "lucide-react";
import { CorrectPricesModal } from "@/components/finance/CorrectPricesModal";
import Link from "next/link";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { A4InvoicePrint } from "@/components/invoices/A4InvoicePrint";
import { DatabaseStatusBanner } from "@/components/layout/DatabaseStatusBanner";
import { WALK_IN_NAME, findWalkInCustomerIds } from "@/lib/walkIn";

type CustomerKindFilter = "all" | "walk_in" | "named";

type InvoiceWithDetails = Invoice & {
  customer?: Customer;
  items?: (InvoiceItem & { product?: Product })[];
};

type InvoiceListRow = Invoice & {
  customer?: Customer | Customer[] | null;
};

type InvoiceDetailRow = Invoice & {
  customer?: Customer | Customer[] | null;
  items?: (InvoiceItem & {
    product?: Product | Product[] | null;
  })[];
};

type CustomerIdRow = {
  id: string;
};

export default function InvoicesPage() {
  const [invoices, setInvoices] = useState<InvoiceWithDetails[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [page, setPage] = useState(1);
  const [totalCount, setTotalCount] = useState(0);
  const pageSize = 50;

  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [customerFilter, setCustomerFilter] = useState("");
  const [debouncedCustomerFilter, setDebouncedCustomerFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [kindFilter, setKindFilter] = useState<CustomerKindFilter>("all");
  // Retail / Wholesale bills
  const [priceTypeFilter, setPriceTypeFilter] = useState<"all" | PriceType>("all");
  const [startDateFilter, setStartDateFilter] = useState("");
  const [endDateFilter, setEndDateFilter] = useState("");

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
      setDebouncedCustomerFilter(customerFilter);
      setPage(1);
    }, 400);

    return () => clearTimeout(timer);
  }, [search, customerFilter]);

  // The Customers page links here with ?customers=walk_in
  useEffect(() => {
    const kind = new URLSearchParams(window.location.search).get("customers");
    if (kind === "walk_in" || kind === "named") {
      setTimeout(() => setKindFilter(kind), 0);
    }
  }, []);

  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [correcting, setCorrecting] = useState<{ id: string; label: string } | null>(null);
  // Sales returns (credit notes) per invoice on this page: invoice id → total returned
  const [returnedBy, setReturnedBy] = useState<Record<string, number>>({});
  // Part of those returns that settled the bill (not money the customer paid)
  const [returnSettled, setReturnSettled] = useState<Record<string, number>>({});

  const [selectedInvoice, setSelectedInvoice] =
    useState<InvoiceWithDetails | null>(null);
  const [isFetchingDetail, setIsFetchingDetail] = useState(false);

  const fetchInvoices = useCallback(async () => {
    setIsLoading(true);
    setError(null);

    // Characters with meaning in PostgREST filter syntax would break (or
    // alter) the or() filters below
    const searchTerm = debouncedSearch.replace(/[,()*%\\:"]/g, " ").trim();
    const customerTerm = debouncedCustomerFilter.replace(/[,()*%\\:"]/g, " ").trim();

    try {
      let query = db
        .from("invoices")
        .select("*, customer:customers(*)", { count: "exact" });

      if (statusFilter !== "all") {
        query = query.eq("status", statusFilter);
      }

      if (priceTypeFilter !== "all") {
        query = query.eq("price_type", priceTypeFilter);
      }

      if (kindFilter !== "all") {
        const walkInIds = await findWalkInCustomerIds();
        const idList = walkInIds.join(",");

        if (kindFilter === "walk_in") {
          // Bills with no customer at all also count as walk-in
          query = walkInIds.length
            ? query.or(`customer_id.is.null,customer_id.in.(${idList})`)
            : query.is("customer_id", null);
        } else {
          query = query.not("customer_id", "is", null);
          if (walkInIds.length) {
            query = query.not("customer_id", "in", `(${idList})`);
          }
        }
      }

      if (startDateFilter) {
        query = query.gte("issue_date", startDateFilter);
      }

      if (endDateFilter) {
        query = query.lte("issue_date", endDateFilter);
      }

      if (customerTerm) {
        const { data: matchedCustomers } = await db
          .from("customers")
          .select("id")
          .ilike("name", `%${customerTerm}%`);

        const customers = (matchedCustomers ?? []) as CustomerIdRow[];
        const cIds = customers.map((c) => c.id);

        if (cIds.length > 0) {
          query = query.in("customer_id", cIds);
        } else {
          query = query.eq(
            "id",
            "00000000-0000-0000-0000-000000000000"
          );
        }
      }

      if (searchTerm) {
        const { data: matchedCustomers } = await db
          .from("customers")
          .select("id")
          .or(
            `name.ilike.%${searchTerm}%,phone.ilike.%${searchTerm}%`
          );

        const customers = (matchedCustomers ?? []) as CustomerIdRow[];
        const cIds = customers.map((c) => c.id);

        if (cIds.length > 0) {
          query = query.or(
            `invoice_number.ilike.%${searchTerm}%,customer_id.in.(${cIds.join(
              ","
            )})`
          );
        } else {
          query = query.ilike(
            "invoice_number",
            `%${searchTerm}%`
          );
        }
      }

      query = query
        .order("created_at", { ascending: false })
        .range(
          (page - 1) * pageSize,
          page * pageSize - 1
        );

      const {
        data: invs,
        count,
        error: invErr,
      } = await query;

      if (invErr) {
        throw new Error(invErr.message);
      }

      setTotalCount(count || 0);

      const rows = (invs ?? []) as InvoiceListRow[];

      const mapped: InvoiceWithDetails[] = rows.map((inv) => ({
        ...inv,
        customer: Array.isArray(inv.customer)
          ? inv.customer[0]
          : inv.customer ?? undefined,
      }));

      setInvoices(mapped);

      // Returns against these invoices (ignored if the returns table is not there yet)
      const ids = mapped.map((i) => i.id);
      const returned: Record<string, number> = {};
      const settled: Record<string, number> = {};
      if (ids.length > 0) {
        const { data: rets } = await db.from("sales_returns").select("invoice_id, total_amount, applied_to_due").in("invoice_id", ids);
        for (const r of (rets ?? []) as { invoice_id: string; total_amount: number; applied_to_due: number }[]) {
          returned[r.invoice_id] = Math.round(((returned[r.invoice_id] ?? 0) + Number(r.total_amount)) * 100) / 100;
          settled[r.invoice_id] = Math.round(((settled[r.invoice_id] ?? 0) + Number(r.applied_to_due)) * 100) / 100;
        }
      }
      setReturnedBy(returned);
      setReturnSettled(settled);
    } catch (err: unknown) {
      setError(
        err instanceof Error
          ? err.message
          : "Failed to fetch database records"
      );
    } finally {
      setIsLoading(false);
    }
  }, [
    page,
    debouncedSearch,
    statusFilter,
    kindFilter,
    priceTypeFilter,
    startDateFilter,
    endDateFilter,
    debouncedCustomerFilter,
  ]);

  useEffect(() => {
    let cancelled = false;

    const loadInvoices = async () => {
      if (cancelled) return;
      await fetchInvoices();
    };

    void loadInvoices();

    return () => {
      cancelled = true;
    };
  }, [fetchInvoices]);

  const handleOpenPrintModal = async (invoiceId: string) => {
    setIsFetchingDetail(true);

    try {
      const { data: invData, error: err } = await db
        .from("invoices")
        .select(
          "*, customer:customers(*), items:invoice_items(*, product:products(*))"
        )
        .eq("id", invoiceId)
        .single();

      if (err || !invData) {
        alert("Error loading invoice details for printing.");
        return;
      }

      const detail = invData as unknown as InvoiceDetailRow;

      const mapped: InvoiceWithDetails = {
        ...detail,
        customer: Array.isArray(detail.customer)
          ? detail.customer[0]
          : detail.customer ?? undefined,
        items: (detail.items ?? []).map((item) => ({
          ...item,
          product: Array.isArray(item.product)
            ? item.product[0]
            : item.product ?? undefined,
        })),
      };

      setSelectedInvoice(mapped);
    } finally {
      setIsFetchingDetail(false);
    }
  };

  const handleCancelInvoice = async (inv: InvoiceWithDetails) => {
    const reason = window.prompt(
      `Cancel invoice #${inv.invoice_number}?\n\nStock on this invoice will be returned. Enter the reason for cancelling:`
    );

    if (reason === null) return;

    if (!reason.trim()) {
      alert("A reason is required to cancel an invoice.");
      return;
    }

    const paid = Number(inv.amount_paid || 0);
    let refund = false;

    if (paid > 0) {
      refund = window.confirm(
        `This invoice has ${formatCurrency(paid)} paid. Cancelling will mark those payments as REFUNDED.\n\nHave you refunded the customer?`
      );
      if (!refund) return;
    }

    setCancellingId(inv.id);

    try {
      const { error: rpcErr } = await db.rpc("cancel_invoice", {
        p_invoice_id: inv.id,
        p_reason: reason.trim(),
        p_refund_payments: refund,
      });

      if (rpcErr) {
        const rpcError = rpcErr as { code?: string; message?: string };
        alert(
          rpcError.code === "PGRST202"
            ? "The database is missing the cancel_invoice function. Apply the migrations in supabase/migrations first."
            : rpcError.message || "Error cancelling invoice."
        );
        return;
      }

      await fetchInvoices();
    } finally {
      setCancellingId(null);
    }
  };

  const clearFilters = () => {
    setSearch("");
    setCustomerFilter("");
    setStatusFilter("all");
    setKindFilter("all");
    setPriceTypeFilter("all");
    setStartDateFilter("");
    setEndDateFilter("");
    setPage(1);
  };

  const hasActiveFilters =
    search ||
    customerFilter ||
    statusFilter !== "all" ||
    kindFilter !== "all" ||
    priceTypeFilter !== "all" ||
    startDateFilter ||
    endDateFilter;

  const totalPages = Math.ceil(totalCount / pageSize) || 1;

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-gray-900 dark:text-white">
            Invoice History
          </h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            Search, filter, view, print, and reprint customer invoices
          </p>
        </div>

        <Link
          href="/dashboard/invoices/new"
          className="flex items-center justify-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 transition-colors"
        >
          <Plus className="w-4 h-4" />
          New Invoice
        </Link>
      </div>

      <DatabaseStatusBanner error={error} />

      <div className="bg-white dark:bg-gray-800 p-4 rounded-xl border border-gray-200 dark:border-gray-700 space-y-3">
        <div className="flex flex-wrap gap-2">
          {(
            [
              ["all", "All bills"],
              ["walk_in", "Walk-in"],
              ["named", "Named customers"],
            ] as [CustomerKindFilter, string][]
          ).map(([value, label]) => (
            <button
              key={value}
              onClick={() => {
                setKindFilter(value);
                setPage(1);
              }}
              className={cn(
                "px-3 py-1.5 text-sm font-medium rounded-full border transition-colors",
                kindFilter === value
                  ? "bg-indigo-600 border-indigo-600 text-white"
                  : "border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
              )}
            >
              {label}
            </button>
          ))}
          <span className="mx-1 w-px self-stretch bg-gray-200 dark:bg-gray-700" aria-hidden />
          {(
            [
              ["all", "Retail + Wholesale"],
              ["retail", "Retail"],
              ["wholesale", "Wholesale"],
            ] as ["all" | PriceType, string][]
          ).map(([value, label]) => (
            <button
              key={value}
              data-price-filter={value}
              onClick={() => {
                setPriceTypeFilter(value);
                setPage(1);
              }}
              className={cn(
                "px-3 py-1.5 text-sm font-medium rounded-full border transition-colors",
                priceTypeFilter === value
                  ? value === "wholesale"
                    ? "bg-amber-500 border-amber-500 text-white"
                    : "bg-indigo-600 border-indigo-600 text-white"
                  : "border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
              )}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="relative sm:col-span-2">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
            <input
              type="text"
              placeholder="Search by Invoice #, Customer Name, or Phone..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full pl-9 pr-4 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>

          <div className="relative">
            <input
              type="text"
              placeholder="Filter by Customer..."
              value={customerFilter}
              onChange={(e) => setCustomerFilter(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>

          <div className="relative">
            <select
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
              className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
            >
              <option value="all">All Statuses</option>
              <option value="paid">Paid</option>
              <option value="partially_paid">Partially Paid</option>
              <option value="due">Due / Sent</option>
              <option value="draft">Draft</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </div>

          {hasActiveFilters && (
            <button
              onClick={clearFilters}
              className="flex items-center justify-center gap-1.5 px-3 py-2 text-sm text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-lg transition-colors border border-red-200 dark:border-red-900/50"
            >
              <X className="w-4 h-4" />
              Clear Filters
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-gray-100 dark:border-gray-700 text-xs text-gray-600 dark:text-gray-400">
          <span className="font-semibold flex items-center gap-1">
            <Calendar className="w-3.5 h-3.5" />
            Date Filter:
          </span>

          <div className="flex items-center gap-2">
            <span>From:</span>
            <input
              type="date"
              value={startDateFilter}
              onChange={(e) => {
                setStartDateFilter(e.target.value);
                setPage(1);
              }}
              className="px-2 py-1 text-xs border border-gray-300 dark:border-gray-600 rounded dark:bg-gray-700 dark:text-white"
            />
          </div>

          <div className="flex items-center gap-2">
            <span>To:</span>
            <input
              type="date"
              value={endDateFilter}
              onChange={(e) => {
                setEndDateFilter(e.target.value);
                setPage(1);
              }}
              className="px-2 py-1 text-xs border border-gray-300 dark:border-gray-600 rounded dark:bg-gray-700 dark:text-white"
            />
          </div>
        </div>
      </div>

      {isLoading ? (
        <div className="flex justify-center py-12">
          <Loader2 className="w-8 h-8 animate-spin text-indigo-600" />
        </div>
      ) : invoices.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-24 bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700">
          <FileText className="w-12 h-12 text-gray-300 dark:text-gray-600 mb-4" />

          <h3 className="text-base font-medium text-gray-900 dark:text-white mb-1">
            No invoices found
          </h3>

          <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">
            {hasActiveFilters
              ? "Try adjusting your filter criteria."
              : "Create your first invoice to view history."}
          </p>

          {!hasActiveFilters && (
            <Link
              href="/dashboard/invoices/new"
              className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 transition-colors"
            >
              <Plus className="w-4 h-4" />
              New Invoice
            </Link>
          )}
        </div>
      ) : (
        <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden flex flex-col">
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
              <thead className="bg-gray-50 dark:bg-gray-900/50">
                <tr>
                  <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                    Invoice #
                  </th>
                  <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                    Customer
                  </th>
                  <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                    Date
                  </th>
                  <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                    Total
                  </th>
                  <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                    Paid
                  </th>
                  <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                    Balance
                  </th>
                  <th className="px-6 py-3 text-center text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                    Status
                  </th>
                  <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                    Actions
                  </th>
                </tr>
              </thead>

              <tbody className="bg-white dark:bg-gray-800 divide-y divide-gray-200 dark:divide-gray-700">
                {invoices.map((inv) => {
                  const status = inv.status || "due";
                  const totalAmt = Number(inv.total_amount || 0);
                  // money actually received (a return that settled the bill is not a payment)
                  const paidAmt = Math.round((Number(inv.amount_paid || 0) - (returnSettled[inv.id] ?? 0)) * 100) / 100;
                  const balanceAmt =
                    status === "cancelled"
                      ? 0
                      : Number(
                          inv.amount_due ?? Math.max(0, totalAmt - paidAmt)
                        );

                  return (
                    <tr
                      key={inv.id}
                      className="hover:bg-gray-50 dark:hover:bg-gray-700/50"
                    >
                      <td className="px-6 py-4 whitespace-nowrap text-sm font-semibold text-indigo-600 dark:text-indigo-400">
                        {inv.invoice_number}
                        {inv.price_type === "wholesale" && (
                          <span data-wholesale className="ml-2 align-middle px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
                            Wholesale
                          </span>
                        )}
                        {returnedBy[inv.id] > 0 && (
                          <span className="block text-xs font-normal text-rose-700 dark:text-rose-400" title="Sales returns (credit notes) against this invoice">
                            Returned {formatCurrency(returnedBy[inv.id])}
                          </span>
                        )}
                        {(inv as { price_corrected_at?: string | null }).price_corrected_at && (
                          <span className="block text-xs font-normal text-amber-700 dark:text-amber-400" title="Prices on this invoice were corrected; see Change History">
                            Corrected
                          </span>
                        )}
                      </td>

                      <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-gray-900 dark:text-white">
                        {inv.customer?.name || WALK_IN_NAME}
                      </td>

                      <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                        {formatDate(inv.issue_date)}
                      </td>

                      <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-bold text-gray-900 dark:text-white">
                        {formatCurrency(totalAmt)}
                      </td>

                      <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                        {formatCurrency(paidAmt)}
                      </td>

                      <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-bold text-amber-600 dark:text-amber-400">
                        {formatCurrency(balanceAmt)}
                      </td>

                      <td className="px-6 py-4 whitespace-nowrap text-center">
                        <span
                          className={cn(
                            "inline-flex px-2.5 py-0.5 rounded-full text-xs font-bold uppercase tracking-wider",
                            status === "paid" &&
                              "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-400",
                            status === "partially_paid" &&
                              "bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-400",
                            (status === "due" || status === "sent") &&
                              "bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400",
                            status === "draft" &&
                              "bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300",
                            status === "cancelled" &&
                              "bg-gray-200 text-gray-500 line-through dark:bg-gray-700 dark:text-gray-400"
                          )}
                        >
                          {status === "paid"
                            ? "PAID"
                            : status === "partially_paid"
                              ? "PARTIALLY PAID"
                              : status === "draft"
                                ? "DRAFT"
                                : status === "cancelled"
                                  ? "CANCELLED"
                                  : "DUE"}
                        </span>
                      </td>

                      <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
                        <button
                          onClick={() => handleOpenPrintModal(inv.id)}
                          disabled={isFetchingDetail}
                          className="inline-flex items-center gap-1 px-3 py-1.5 bg-indigo-50 dark:bg-indigo-900/30 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-100 dark:hover:bg-indigo-900/50 rounded-lg transition-colors text-xs font-semibold"
                        >
                          <Printer className="w-3.5 h-3.5" />
                          Print / Reprint
                        </button>

                        {status === "draft" && (
                          <Link
                            href={`/dashboard/invoices/new?fromDraft=${inv.id}`}
                            className="ml-2 inline-flex items-center gap-1 px-3 py-1.5 bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 rounded-lg transition-colors text-xs font-semibold"
                          >
                            Make bill
                          </Link>
                        )}

                        {status !== "cancelled" && status !== "draft" && (
                          <Link
                            href={`/dashboard/invoices/${inv.id}/return`}
                            className="ml-2 inline-flex items-center gap-1 px-3 py-1.5 bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-900/50 rounded-lg transition-colors text-xs font-semibold"
                            title="Record goods returned by the customer (credit note)"
                          >
                            <Undo2 className="w-3.5 h-3.5" />
                            Return
                          </Link>
                        )}

                        {status !== "cancelled" && status !== "draft" && !returnedBy[inv.id] && (
                          <Link
                            href={`/dashboard/invoices/${inv.id}/edit`}
                            className="ml-2 inline-flex items-center gap-1 px-3 py-1.5 bg-sky-50 dark:bg-sky-900/30 text-sky-700 dark:text-sky-400 hover:bg-sky-100 dark:hover:bg-sky-900/50 rounded-lg transition-colors text-xs font-semibold"
                            title="Add, change or remove items"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                            Edit
                          </Link>
                        )}

                        {status !== "cancelled" && status !== "draft" && !returnedBy[inv.id] && (
                          <button
                            onClick={() => setCorrecting({ id: inv.id, label: `Invoice ${inv.invoice_number} · ${inv.customer?.name || WALK_IN_NAME} · ${formatDate(inv.issue_date)}` })}
                            className="ml-2 inline-flex items-center gap-1 px-3 py-1.5 bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 hover:bg-amber-100 dark:hover:bg-amber-900/50 rounded-lg transition-colors text-xs font-semibold"
                            title="Correct item prices"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                            Correct prices
                          </button>
                        )}

                        {status !== "cancelled" && !returnedBy[inv.id] && (
                          <button
                            onClick={() => handleCancelInvoice(inv)}
                            disabled={cancellingId === inv.id}
                            className="ml-2 inline-flex items-center gap-1 px-3 py-1.5 bg-red-50 dark:bg-red-900/30 text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-900/50 rounded-lg transition-colors text-xs font-semibold disabled:opacity-50"
                          >
                            {cancellingId === inv.id ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Ban className="w-3.5 h-3.5" />
                            )}
                            Cancel
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {totalPages > 1 && (
            <div className="flex flex-col sm:flex-row items-center justify-between px-6 py-3 border-t border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/50 gap-4">
              <div className="text-sm text-gray-500 dark:text-gray-400">
                Showing{" "}
                <span className="font-medium">
                  {(page - 1) * pageSize + 1}
                </span>{" "}
                to{" "}
                <span className="font-medium">
                  {Math.min(page * pageSize, totalCount)}
                </span>{" "}
                of <span className="font-medium">{totalCount}</span> invoices
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={() =>
                    setPage((p) => Math.max(1, p - 1))
                  }
                  disabled={page === 1}
                  className="flex items-center gap-1 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-200 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-md hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  <ChevronLeft className="w-4 h-4" />
                  Previous
                </button>

                <span className="text-sm text-gray-600 dark:text-gray-400 px-2 font-medium">
                  Page {page} of {totalPages}
                </span>

                <button
                  onClick={() =>
                    setPage((p) => Math.min(totalPages, p + 1))
                  }
                  disabled={page === totalPages}
                  className="flex items-center gap-1 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-200 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-md hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  Next
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {selectedInvoice && (
        <A4InvoicePrint
          invoice={selectedInvoice}
          onClose={() => setSelectedInvoice(null)}
        />
      )}
      {correcting && (
        <CorrectPricesModal
          kind="sales"
          docId={correcting.id}
          docLabel={correcting.label}
          onClose={() => setCorrecting(null)}
          onSaved={async () => { await fetchInvoices(); }}
        />
      )}
    </div>
  );
}