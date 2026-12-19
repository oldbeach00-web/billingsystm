"use client";

import { isValidGstin } from "@/lib/shopDetails";
import {  useState, useEffect , useCallback } from "react";
import Link from "next/link";
import { db, fetchAllRows } from '@/lib/db';
import type { Customer, CustomerKind, Invoice } from "@/types/database";
import {
  Users,
  Plus,
  Pencil,
  Trash2,
  Search,
  Loader2,
  AlertCircle,
  X,
  CheckCircle,
  ChevronLeft,
  ChevronRight,
  Store,
  Building2,
} from "lucide-react";
import { formatCurrency } from "@/lib/utils";
import { WALK_IN_NAME } from "@/lib/walkIn";
import { INDIAN_STATES, normalizeState, stateFromGstin } from "@/lib/billing";
import { isDuplicateError } from "@/lib/customerKind";
import { normalizePhone, phoneError, retailerNameError, RETAILER_NAME_MAX } from "@/lib/retailer";

interface CustomerWithTotals extends Customer {
  bills: number;
  total_purchases: number;
  total_paid: number;
  total_balance: number;
}

/**
 * Sales returns per customer: total returned, the part that settled bills,
 * and the part paid back to the customer in money (refunded).
 */
async function customerReturnsBy(customerIds: string[]): Promise<Record<string, { total: number; settled: number; refunded: number }>> {
  const out: Record<string, { total: number; settled: number; refunded: number }> = {};
  if (customerIds.length === 0) return out;
  // Every return, page by page (a plain select stops at 1,000 rows)
  const { data, error } = await fetchAllRows<{ customer_id: string; total_amount: number; applied_to_due: number; refund_amount: number }>(() =>
    db.from("sales_returns").select("id, customer_id, total_amount, applied_to_due, refund_amount").in("customer_id", customerIds).order("id")
  );
  if (error) return out; // returns not set up yet
  for (const r of (data ?? []) as { customer_id: string; total_amount: number; applied_to_due: number; refund_amount: number }[]) {
    const e = out[r.customer_id] ?? { total: 0, settled: 0, refunded: 0 };
    e.total = Math.round((e.total + Number(r.total_amount)) * 100) / 100;
    e.settled = Math.round((e.settled + Number(r.applied_to_due)) * 100) / 100;
    e.refunded = Math.round((e.refunded + Number(r.refund_amount || 0)) * 100) / 100;
    out[r.customer_id] = e;
  }
  return out;
}

/** Plain words for a wholesale customer that is already saved (same GSTIN, or same name and phone). */
function customerSaveError(message: string): string {
  if (/customers_gstin_unique/.test(message)) return "Another customer already has this GSTIN.";
  if (/customers_wholesale_unique/.test(message)) return "Another Wholesale customer already has this name and phone number.";
  return message;
}

export default function CustomersPage() {
  
  const [customers, setCustomers] = useState<CustomerWithTotals[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Pagination & Search
  const [page, setPage] = useState(1);
  const [totalCount, setTotalCount] = useState(0);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const pageSize = 50;

  // Wholesale Customers (added here) and Retail Customers (saved from Retail
  // bills) are shown in separate sections
  const [kind, setKind] = useState<CustomerKind>("wholesale");
  const [kindCounts, setKindCounts] = useState<Record<CustomerKind, number | null>>({ wholesale: null, retail: null });

  // ?section=retail opens the Retail Customers section
  useEffect(() => {
    const section = new URLSearchParams(window.location.search).get("section");
    if (section === "retail") setTimeout(() => setKind("retail"), 0);
  }, []);

  const switchKind = (k: CustomerKind) => {
    if (k === kind) return;
    setKind(k);
    setPage(1);
    setSearch("");
    setDebouncedSearch("");
  };

  const fetchKindCounts = useCallback(async () => {
    const countOf = async (k: CustomerKind) => {
      const { count, error: cErr } = await db
        .from("customers")
        .select("id", { count: "exact", head: true })
        .eq("is_active", true)
        .eq("customer_kind", k)
        .not("name", "ilike", WALK_IN_NAME);
      return cErr ? null : count ?? 0;
    };
    const [wholesale, retail] = await Promise.all([countOf("wholesale"), countOf("retail")]);
    setKindCounts({ wholesale, retail });
  }, []);

  useEffect(() => {
    setTimeout(() => fetchKindCounts(), 0);
  }, [fetchKindCounts]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
      setPage(1); // reset to page 1 on new search
    }, 400);
    return () => clearTimeout(timer);
  }, [search]);

  // Modal States
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<Customer | null>(null);
  const [formData, setFormData] = useState({
    name: "",
    phone: "",
    billing_address: "",
    state: "",
    gstin: "",
    email: "",
    notes: "",
  });
  const [isSaving, setIsSaving] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const fetchCustomers = useCallback(async () => {
    setIsLoading(true);
    setError(null);

    try {
      // Archived (soft-deleted) customers are hidden
      let query = db
        .from("customers")
        .select("*", { count: "exact" })
        .eq("is_active", true)
        .eq("customer_kind", kind)
        // The old shared walk-in record (bills made before walk-in sales were
        // removed) isn't a customer to bill: it is kept but not listed
        .not("name", "ilike", WALK_IN_NAME);

      // Strip characters with meaning in PostgREST filter syntax
      const term = debouncedSearch.replace(/[,()*%\\:"]/g, " ").trim();

      if (term) {
        query = query.or(`name.ilike.%${term}%,phone.ilike.%${term}%,billing_address.ilike.%${term}%`);
      }

      query = query.order("name").range((page - 1) * pageSize, page * pageSize - 1);

      const { data: custData, count, error: custErr } = await query;

      if (custErr) throw new Error(custErr.message);

      setTotalCount(count || 0);

      const customersList = (custData as Customer[]) || [];
      if (customersList.length === 0) {
        setCustomers([]);
        return;
      }

      // Fetch invoices only for the current page of customers to calculate balances
      const customerIds = customersList.map(c => c.id);
      // Every bill of these customers, page by page (a plain select stops at 1,000 rows)
      const { data: invData, error: invErr } = await fetchAllRows<Invoice>(() =>
        db.from("invoices")
          .select("id, customer_id, total_amount, amount_paid, amount_due, status")
          .in("customer_id", customerIds)
          .not("status", "in", "(draft,cancelled)")
          .order("id")
      );

      if (invErr) throw new Error(invErr.message);

      const invs = (invData as Invoice[]) || [];
      const returnsBy = await customerReturnsBy(customerIds);

      // Calculate totals per customer
      const mapped: CustomerWithTotals[] = customersList.map((c) => {
        const custInvs = invs.filter((inv) => inv.customer_id === c.id);
        // purchases less returns; paid = money actually paid (a return that settled a bill is not a payment)
        const ret = returnsBy[c.id] ?? { total: 0, settled: 0, refunded: 0 };
        const total_purchases = custInvs.reduce((sum, inv) => sum + Number(inv.total_amount || 0), 0) - ret.total;
        // net of money refunded on returns, so purchases − paid = balance
        const total_paid = custInvs.reduce((sum, inv) => sum + Number(inv.amount_paid || 0), 0) - ret.settled - ret.refunded;
        const total_balance = custInvs.reduce((sum, inv) => sum + Number(inv.amount_due ?? Math.max(0, (inv.total_amount || 0) - (inv.amount_paid || 0))), 0);

        return {
          ...c,
          bills: custInvs.length,
          total_purchases,
          total_paid,
          total_balance,
        };
      });

      setCustomers(mapped);
    } catch (err: unknown) { setError((err as { message?: string })?.message || "An error occurred while fetching customers.");
    } finally { setIsLoading(false); } }, [page, pageSize, debouncedSearch, kind]);

  useEffect(() => {
    setTimeout(() => fetchCustomers(), 0);
    }, [page, debouncedSearch, kind, fetchCustomers]);

  const handleOpenModal = (customer?: Customer) => {
    setModalError(null);
    if (customer) {
      setEditingCustomer(customer);
      setFormData({
        name: customer.name || "",
        phone: customer.phone || "",
        billing_address: customer.billing_address || "",
        state: customer.state || "",
        gstin: customer.gstin || "",
        email: customer.email || "",
        notes: customer.notes || "",
      });
    } else {
      setEditingCustomer(null);
      setFormData({
        name: "",
        phone: "",
        billing_address: "",
        state: "",
        gstin: "",
        email: "",
        notes: "",
      });
    }
    setIsModalOpen(true);
  };

  // A Retail customer (saved from Retail bills) is edited by name and phone only
  const editingRetail = editingCustomer?.customer_kind === "retail";

  const handleSaveRetail = async () => {
    if (!editingCustomer) return;
    const nameProblem = retailerNameError(formData.name);
    const phoneProblem = phoneError(formData.phone);
    if (nameProblem || phoneProblem) {
      setModalError(nameProblem ?? phoneProblem);
      return;
    }
    setIsSaving(true);
    setModalError(null);
    const { error: updateErr } = await db
      .from("customers")
      .update({
        name: formData.name.trim().replace(/\s+/g, " "),
        phone: normalizePhone(formData.phone) || null,
      })
      .eq("id", editingCustomer.id);
    if (updateErr) {
      setModalError(
        isDuplicateError(updateErr as { code?: string; message?: string })
          ? "Another Retail customer already has this name and phone number."
          : (updateErr as { message?: string }).message || "Could not save the retail customer."
      );
      setIsSaving(false);
      return;
    }
    setIsSaving(false);
    setIsModalOpen(false);
    await fetchCustomers();
  };

  const handleSaveCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (editingRetail) {
      await handleSaveRetail();
      return;
    }
    if (!formData.name.trim()) {
      setModalError("Customer name is required.");
      return;
    }

    if (!editingCustomer) {
      const phone = formData.phone.trim();
      if (!phone) {
        setModalError("Phone number is required.");
        return;
      }
      if (!/^\d{10}$/.test(phone)) {
        setModalError("Please enter a valid 10-digit phone number.");
        return;
      }
    }

    const gstin = formData.gstin.trim().toUpperCase();
    if (gstin && !isValidGstin(gstin)) {
      setModalError("GSTIN must be 15 characters, e.g. 32ABCDE1234F1Z5.");
      return;
    }
    // The GSTIN's first two digits give the customer's state: fill it in when empty, and
    // refuse a State that disagrees (it decides CGST + SGST or IGST on their bills)
    const gstinState = stateFromGstin(gstin);
    if (gstinState && formData.state.trim() && normalizeState(formData.state) !== normalizeState(gstinState)) {
      setModalError(`This GSTIN is registered in ${gstinState}, but the State is ${formData.state.trim()}. Please check which is right.`);
      return;
    }

    setIsSaving(true);
    setModalError(null);

    const payload = {
      name: formData.name.trim(),
      phone: formData.phone.trim() || null,
      billing_address: formData.billing_address.trim() || null,
      // Decides CGST + SGST (same state as the shop) or IGST (other state)
      state: formData.state.trim() || gstinState || null,
      // Printed on the customer's tax invoices (needed for B2B bills)
      gstin: gstin || null,
      email: formData.email.trim() || null,
      notes: formData.notes.trim() || null,
      country: "India",
    };
    // Customers added here are Wholesale customers (Retail ones come from Retail bills)
    const insertPayload = { ...payload, customer_kind: "wholesale" as const };

    if (editingCustomer) {
      const { error: updateErr } = await (db.from("customers") as { update: (data: unknown) => { eq: (k: string, v: string) => Promise<{error: {message: string} | null}> }, insert: (data: unknown[]) => Promise<{error: {message: string} | null}>, select: (s: string) => { eq: (k: string, v: string) => { single: () => Promise<{data: unknown, error: {message: string} | null}> } } })
        .update(payload)
        .eq("id", editingCustomer.id);

      if (updateErr) {
        setModalError(customerSaveError(updateErr.message));
        setIsSaving(false);
      } else {
        setIsModalOpen(false);
        await fetchCustomers();
      }
    } else {
      const { error: insertErr } = await (db.from("customers") as { update: (data: unknown) => { eq: (k: string, v: string) => Promise<{error: {message: string} | null}> }, insert: (data: unknown[]) => Promise<{error: {message: string} | null}>, select: (s: string) => { eq: (k: string, v: string) => { single: () => Promise<{data: unknown, error: {message: string} | null}> } } }).insert([insertPayload]);

      if (insertErr) {
        setModalError(customerSaveError(insertErr.message));
        setIsSaving(false);
      } else {
        setIsModalOpen(false);
        await fetchCustomers();
        await fetchKindCounts();
      }
    }

    setIsSaving(false);
  };

  const handleDelete = async (id: string, name: string) => {
    if (!window.confirm(`Archive customer "${name}"? They will be hidden from lists and billing, but their invoices are kept.`)) return;

    // Soft delete: a hard delete would break or orphan their invoices
    const { error: delErr } = await db.from("customers").update({ is_active: false }).eq("id", id);
    if (delErr) {
      alert("Error archiving customer: " + delErr.message);
    } else {
      await fetchCustomers();
      await fetchKindCounts();
    }
  };

  const totalPages = Math.ceil(totalCount / pageSize) || 1;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-gray-900 dark:text-white">Customer Management</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            Manage customer records, contact info, total purchases, and balances
          </p>
        </div>
        {kind === "wholesale" && (
          <button
            onClick={() => handleOpenModal()}
            className="flex items-center justify-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 transition-colors"
          >
            <Plus className="w-4 h-4" />
            Add Customer
          </button>
        )}
      </div>

      {error && (
        <div className="p-4 bg-red-50 text-red-700 border border-red-200 rounded-lg flex items-center gap-2">
          <AlertCircle className="w-5 h-5 flex-shrink-0" />
          {error}
        </div>
      )}

      {/* Wholesale / Retail sections */}
      <div role="tablist" aria-label="Customer sections" className="flex flex-wrap gap-2 border-b border-gray-200 dark:border-gray-700">
        {(
          [
            ["wholesale", "Wholesale Customers", Building2],
            ["retail", "Retail Customers", Store],
          ] as [CustomerKind, string, typeof Store][]
        ).map(([k, label, Icon]) => (
          <button
            key={k}
            type="button"
            role="tab"
            data-section={k}
            aria-selected={kind === k}
            onClick={() => switchKind(k)}
            className={`-mb-px flex items-center gap-2 px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
              kind === k
                ? k === "retail"
                  ? "border-emerald-600 text-emerald-700 dark:text-emerald-300"
                  : "border-indigo-600 text-indigo-700 dark:text-indigo-300"
                : "border-transparent text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200"
            }`}
          >
            <Icon className="w-4 h-4" />
            {label}
            {kindCounts[k] !== null && (
              <span className="ml-1 rounded-full bg-gray-100 dark:bg-gray-700 px-2 py-0.5 text-xs text-gray-600 dark:text-gray-300">
                {kindCounts[k]}
              </span>
            )}
          </button>
        ))}
      </div>

      <p className="text-xs text-gray-500 dark:text-gray-400 -mt-3" data-section-hint>
        {kind === "retail"
          ? "Saved automatically from Retail bills (Retailer Name and Phone Number). Pick them again on a new Retail bill."
          : "Customers added here. Wholesale bills can only be made for these customers."}
      </p>

      {/* Search Input */}
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
        <input
          type="text"
          placeholder={kind === "retail" ? "Search by Retailer Name or Phone..." : "Search by Customer Name, Phone, or Address..."}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full pl-9 pr-4 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
        />
      </div>

      {/* Customers Table */}
      {isLoading ? (
        <div className="flex justify-center py-12">
          <Loader2 className="w-8 h-8 animate-spin text-indigo-600" />
        </div>
      ) : customers.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-24 bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700">
          <Users className="w-12 h-12 text-gray-300 dark:text-gray-600 mb-4" />
          <h3 className="text-base font-medium text-gray-900 dark:text-white mb-1">
            {kind === "retail" ? "No retail customers found" : "No customers found"}
          </h3>
          <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">
            {debouncedSearch
              ? "Try adjusting your search query."
              : kind === "retail"
                ? "Retailers are saved here automatically when you make a Retail bill."
                : "Add your first customer to track purchases and balances."}
          </p>
          {!debouncedSearch && kind === "retail" && (
            <Link
              href="/dashboard/invoices/new"
              className="flex items-center gap-2 px-4 py-2 bg-emerald-600 text-white text-sm font-medium rounded-lg hover:bg-emerald-700 transition-colors"
            >
              <Plus className="w-4 h-4" />
              New Retail bill
            </Link>
          )}
          {!debouncedSearch && kind === "wholesale" && (
            <button
              onClick={() => handleOpenModal()}
              className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 transition-colors"
            >
              <Plus className="w-4 h-4" />
              Add Customer
            </button>
          )}
        </div>
      ) : (
        <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden flex flex-col">
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
              <thead className="bg-gray-50 dark:bg-gray-900/50">
                <tr>
                  <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">{kind === "retail" ? "Retailer Name" : "Customer Name"}</th>
                  <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Phone</th>
                  {kind === "retail" ? (
                    <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Bills</th>
                  ) : (
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Address</th>
                  )}
                  <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Total Purchases</th>
                  <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Total Paid</th>
                  <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Total Balance</th>
                  <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Actions</th>
                </tr>
              </thead>
              <tbody className="bg-white dark:bg-gray-800 divide-y divide-gray-200 dark:divide-gray-700">
                {customers.map((c) => (
                  <tr key={c.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/50">
                    <td className="px-6 py-4 whitespace-nowrap text-sm font-semibold text-gray-900 dark:text-white">
                      {c.name}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                      {c.phone || "_"}
                    </td>
                    {kind === "retail" ? (
                      <td className="px-6 py-4 whitespace-nowrap text-right text-sm text-gray-700 dark:text-gray-300">
                        {c.bills}
                      </td>
                    ) : (
                      <td className="px-6 py-4 text-sm text-gray-500 dark:text-gray-400 max-w-xs truncate">
                        {c.billing_address || "_"}
                      </td>
                    )}
                    <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-bold text-gray-900 dark:text-white">
                      {formatCurrency(c.total_purchases)}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                      {formatCurrency(c.total_paid)}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-bold text-amber-600 dark:text-amber-400">
                      {formatCurrency(c.total_balance)}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
                      <button
                        onClick={() => handleOpenModal(c)}
                        className="text-indigo-600 hover:text-indigo-900 dark:text-indigo-400 dark:hover:text-indigo-300 mr-3 inline-block"
                        title={kind === "retail" ? "Edit Retail Customer" : "Edit Customer"}
                      >
                        <Pencil className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleDelete(c.id, c.name)}
                        className="text-red-600 hover:text-red-900 dark:text-red-400 dark:hover:text-red-300 inline-block"
                        title="Archive Customer"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          
          {/* Pagination Controls */}
          {totalPages > 1 && (
            <div className="flex flex-col sm:flex-row items-center justify-between px-6 py-3 border-t border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/50 gap-4">
              <div className="text-sm text-gray-500 dark:text-gray-400">
                Showing <span className="font-medium">{(page - 1) * pageSize + 1}</span> to <span className="font-medium">{Math.min(page * pageSize, totalCount)}</span> of <span className="font-medium">{totalCount}</span> customers
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={page === 1}
                  className="flex items-center gap-1 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-200 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-md hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  <ChevronLeft className="w-4 h-4" /> Previous
                </button>
                <span className="text-sm text-gray-600 dark:text-gray-400 px-2 font-medium">
                  Page {page} of {totalPages}
                </span>
                <button
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  disabled={page === totalPages}
                  className="flex items-center gap-1 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-200 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-md hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  Next <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Add / Edit Customer Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-xl w-full max-w-lg p-6">
            <div className="flex items-center justify-between mb-4 border-b border-gray-200 dark:border-gray-700 pb-3">
              <h3 className="text-lg font-bold text-gray-900 dark:text-white">
                {editingRetail ? "Edit Retail Customer" : editingCustomer ? "Edit Customer" : "Add New Customer"}
              </h3>
              <button onClick={() => setIsModalOpen(false)} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300">
                <X className="w-5 h-5" />
              </button>
            </div>

            {modalError && (
              <div className="mb-4 p-3 bg-red-50 text-red-700 border border-red-200 rounded-lg text-sm flex items-center gap-2">
                <AlertCircle className="w-4 h-4 flex-shrink-0" />
                {modalError}
              </div>
            )}

            <form onSubmit={handleSaveCustomer} className="space-y-4">
              <div>
                <label htmlFor="customer-name" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {editingRetail ? "Retailer Name (required)" : "Customer Name (required)"}
                </label>
                <input
                  id="customer-name"
                  type="text"
                  required
                  maxLength={editingRetail ? RETAILER_NAME_MAX : undefined}
                  value={formData.name}
                  onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  placeholder="e.g. John Doe / ABC Traders"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="customer-phone" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                    {editingRetail ? "Phone Number (optional)" : "Phone Number (required)"}
                  </label>
                  <input
                    id="customer-phone"
                    type="text"
                    required={!editingCustomer}
                    value={formData.phone}
                    onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                    className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    placeholder="e.g. +91 98765 43210"
                  />
                </div>
              </div>

              {!editingRetail && (
              <>
              <div>
                <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Billing Address
                </label>
                <textarea
                  rows={2}
                  value={formData.billing_address}
                  onChange={(e) => setFormData({ ...formData, billing_address: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  placeholder="Complete billing address"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                  State (for GST)
                </label>
                <select
                  value={formData.state}
                  onChange={(e) => setFormData({ ...formData, state: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  <option value="">Not set (taken from the GSTIN, else the shop&apos;s state)</option>
                  {formData.state &&
                    !(INDIAN_STATES as readonly string[]).includes(formData.state) && (
                      <option value={formData.state}>{formData.state}</option>
                    )}
                  {INDIAN_STATES.map((st) => (
                    <option key={st} value={st}>
                      {st}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                  GSTIN (optional, for business customers)
                </label>
                <input
                  type="text"
                  maxLength={15}
                  value={formData.gstin}
                  onChange={(e) => setFormData({ ...formData, gstin: e.target.value.toUpperCase() })}
                  className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500 uppercase"
                  placeholder="e.g. 32ABCDE1234F1Z5"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Email (optional)
                </label>
                <input
                  type="email"
                  value={formData.email}
                  onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  placeholder="customer@example.com"
                />
              </div>

              </>
              )}

              <div className="flex justify-end gap-3 pt-4 border-t border-gray-200 dark:border-gray-700">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSaving || !formData.name.trim() || (!editingCustomer && !/^\d{10}$/.test(formData.phone.trim()))}
                  className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 transition-colors disabled:opacity-50"
                >
                  {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle className="w-4 h-4" />}
                  Save Customer
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

























