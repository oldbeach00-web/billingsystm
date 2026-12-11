"use client";

import { confirmPriceChanges } from "@/components/finance/ui";
import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { db } from '@/lib/db';
import type { Category, Product } from "@/types/database";
import { Loader2, ArrowLeft, Save, AlertCircle } from "lucide-react";
import Link from "next/link";
import { isValidGstRate } from "@/lib/billing";
import { GstRateInput } from "@/components/GstRateInput";

interface ProductFormProps {
  initialData?: Product;
}

export function ProductForm({ initialData }: ProductFormProps) {
  const router = useRouter();
  
  const [categories, setCategories] = useState<Category[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [formData, setFormData] = useState({
    name: initialData?.name || "",
    sku: initialData?.sku || "",
    description: initialData?.description || "",
    category_id: initialData?.category_id || "",
    unit_price: initialData?.unit_price?.toString() || "",
    cost_price: initialData?.cost_price?.toString() || "",
    unit_of_measure: initialData?.unit_of_measure || "pcs",
    stock_quantity: initialData?.stock_quantity?.toString() || "0",
    min_stock_level: initialData?.min_stock_level?.toString() || "0",
    gst_applicable: initialData?.gst_applicable ? "yes" : "no",
    hsn_sac: initialData?.hsn_sac || "",
    // Keep the product's own rate; a new product (or one without GST) starts at 18%
    tax_rate: isValidGstRate(Number(initialData?.tax_rate), { allowZero: false })
      ? String(Number(initialData?.tax_rate))
      : "18",
  });

  const gstApplicable = formData.gst_applicable === "yes";

  useEffect(() => {
    db.from("categories").select("*").order("name").then(({ data }: { data: Category[] | null; error: { message: string } | null }) => {
      if (data) setCategories(data);
    });
    }, []);

  const getProductCode = (name: string) => {
    const ignoredWords = new Set([
      "FRESH", "HYBRID", "PREMIUM", "REFINED", "WHITE", "RED",
      "GREEN", "BLUE", "SUNFLOWER", "COOKING", "NEW", "PURE"
    ]);

    const words = name
      .toUpperCase()
      .replace(/[^A-Z0-9\s]/g, " ")
      .split(/\s+/)
      .filter(Boolean);

    return (
      [...words]
        .reverse()
        .find((word) => !ignoredWords.has(word) && !/^\d+$/.test(word))
        ?.slice(0, 20) || "ITEM"
    );
  };
  const generateNextSku = async (productCode: string) => {
    const prefix = `GROC-${productCode}-`;
    const { data } = await db
      .from("products")
      .select("sku")
      .like("sku", `${prefix}%`);

    const numbers = ((data || []) as Array<{ sku: string | null }>)
      .map((row) => row.sku?.match(new RegExp(`^GROC-${productCode}-(\\d{3})$`))?.[1])
      .filter(Boolean)
      .map((value) => Number(value));

    const nextNumber = Math.max(0, ...numbers) + 1;

    return `${prefix}${String(nextNumber).padStart(3, "0")}`;
  };
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSaving(true);
    setError(null);

    const payload = {
      name: formData.name,
      sku: formData.sku,
      description: formData.description || null,
      category_id: formData.category_id || null,
      unit_price: parseFloat(formData.unit_price) || 0,
      cost_price: parseFloat(formData.cost_price) || 0,
      unit_of_measure: formData.unit_of_measure,
      min_stock_level: Math.max(0, parseFloat(formData.min_stock_level) || 0),
      // GST extra: the selling price excludes GST. "No" always means 0%.
      gst_applicable: gstApplicable,
      tax_rate: gstApplicable ? Number(formData.tax_rate) : 0,
      // HSN (goods) / SAC (services) code, copied onto each bill line
      hsn_sac: formData.hsn_sac.replace(/\s+/g, "") || null,
    };

    if (payload.hsn_sac && !/^\d{4,8}$/.test(payload.hsn_sac)) {
      setError("HSN / SAC code must be 4 to 8 digits.");
      setIsSaving(false);
      return;
    }

    if (
      initialData &&
      !confirmPriceChanges([
        { label: "Selling price", before: Number(initialData.unit_price), after: payload.unit_price },
        { label: "Purchase / cost price", before: Number(initialData.cost_price ?? 0), after: payload.cost_price },
      ])
    ) {
      setIsSaving(false);
      return;
    }

    let apiError;
    if (initialData) {
      const { error: updateError } = await (db.from("products") as { update: (data: unknown) => { eq: (k: string, v: string) => Promise<{error: {message: string} | null}> }, insert: (data: unknown[]) => Promise<{error: {message: string} | null}>, select: (s: string) => { eq: (k: string, v: string) => { single: () => Promise<{data: unknown, error: {message: string} | null}> } } })
        // Stock is deliberately not part of an edit: writing back the value
        // loaded with the form would undo sales made since it was opened.
        // Stock changes go through the Stock page (adjust_stock).
        .update(payload)
        .eq("id", initialData.id);
      apiError = updateError;
    } else {
      const openingStock = Math.max(0, parseFloat(formData.stock_quantity) || 0);
      const { data: created, error: insertError } = await db
        .from("products")
        .insert([{
          ...payload,
          stock_quantity: 0,
          sku: await generateNextSku(getProductCode(formData.name)),
        }] as never)
        .select("id")
        .single();
      // Opening stock goes through adjust_stock so it shows in the stock history
      if (!insertError && openingStock > 0 && created) {
        const { error: stockError } = await db.rpc("adjust_stock", {
          p_product_id: (created as { id: string }).id,
          p_change: openingStock,
          p_movement_type: "purchase",
          p_notes: "Opening stock",
        });
        if (stockError) {
          setError(`Product saved, but its opening stock was not: ${stockError.message}. Add it on the Stock page.`);
          setIsSaving(false);
          return;
        }
      }
      apiError = insertError;
    }

    if (apiError) {
      setError(apiError.message);
      setIsSaving(false);
    } else {
      router.push("/dashboard/products");
      router.refresh();
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    setFormData({ ...formData, [e.target.name]: e.target.value });
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-8">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <Link
            href="/dashboard/products"
            className="p-2 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg text-gray-500 hover:text-gray-900 dark:hover:text-white transition-colors"
          >
            <ArrowLeft className="w-5 h-5" />
          </Link>
          <div>
            <h2 className="text-2xl font-bold text-gray-900 dark:text-white">
              {initialData ? "Edit Product" : "Add New Product"}
            </h2>
            <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
              Fill in the details below to save the product.
            </p>
          </div>
        </div>
        <button
          type="submit"
          disabled={isSaving}
          className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 transition-colors disabled:opacity-50"
        >
          {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          {isSaving ? "Saving..." : "Save Product"}
        </button>
      </div>

      {error && (
        <div className="p-4 bg-red-50 text-red-700 border border-red-200 rounded-lg flex items-center gap-2">
          <AlertCircle className="w-5 h-5" />
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left Column: Basic Details */}
        <div className="lg:col-span-2 space-y-6">
          <div className="bg-white dark:bg-gray-800 p-6 rounded-xl border border-gray-200 dark:border-gray-700">
            <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-4">Basic Details</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="sm:col-span-2">
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Product Name *
                </label>
                <input
                  type="text"
                  name="name"
                  required
                  value={formData.name}
                  onChange={handleChange}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  SKU / Product Code *
                </label>
                <input
                  type="text"
                  name="sku"
                  value={formData.sku}
                  onChange={handleChange}
                  readOnly={!initialData}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Category
                </label>
                <select
                  name="category_id"
                  value={formData.category_id}
                  onChange={handleChange}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  <option value="">Select Category</option>
                  {categories.map((cat) => (
                    <option key={cat.id} value={cat.id}>{cat.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Unit of Measure
                </label>
                <select
                  name="unit_of_measure"
                  value={formData.unit_of_measure}
                  onChange={handleChange}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  <option value="pcs">Pieces (pcs)</option>
                  <option value="kg">Kilograms (kg)</option>
                  <option value="g">Grams (g)</option>
                  <option value="l">Liters (l)</option>
                  <option value="ml">Milliliters (ml)</option>
                  <option value="m">Meters (m)</option>
                  <option value="box">Box</option>
                  <option value="bag">Bag</option>
                  <option value="packet">Packet</option>
                </select>
              </div>
              <div className="sm:col-span-2">
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Description
                </label>
                <textarea
                  name="description"
                  value={formData.description}
                  onChange={handleChange}
                  rows={3}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Right Column: Pricing & Inventory */}
        <div className="space-y-6">
          <div className="bg-white dark:bg-gray-800 p-6 rounded-xl border border-gray-200 dark:border-gray-700">
            <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-4">Pricing</h3>
            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Purchase Price
                </label>
                <input
                  type="number"
                  step="0.01"
                  name="cost_price"
                  required
                  value={formData.cost_price}
                  onChange={handleChange}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Selling Price *
                </label>
                <input
                  type="number"
                  step="0.01"
                  name="unit_price"
                  required
                  value={formData.unit_price}
                  onChange={handleChange}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
                {gstApplicable && (
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    Price before GST. {formData.tax_rate}% GST is added on the bill.
                  </p>
                )}
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  GST Applicable
                </label>
                <select
                  name="gst_applicable"
                  value={formData.gst_applicable}
                  onChange={handleChange}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  <option value="no">No (0% GST)</option>
                  <option value="yes">Yes</option>
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  HSN / SAC Code
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  name="hsn_sac"
                  maxLength={8}
                  value={formData.hsn_sac}
                  onChange={handleChange}
                  placeholder="e.g. 1006"
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  Printed on tax invoices (needed on bills to GST-registered customers).
                </p>
              </div>
              {gstApplicable && (
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                    GST Rate
                  </label>
                  <GstRateInput
                    value={Number(formData.tax_rate)}
                    onChange={(rate) => setFormData((f) => ({ ...f, tax_rate: String(rate) }))}
                    allowZero={false}
                    className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    Type any rate (e.g. 0.25, 3, 18, 40) or pick a common one.
                  </p>
                </div>
              )}
            </div>
          </div>

          <div className="bg-white dark:bg-gray-800 p-6 rounded-xl border border-gray-200 dark:border-gray-700">
            <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-4">Inventory</h3>
            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Current Stock
                </label>
                <div className="relative">
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    name="stock_quantity"
                    required
                    value={formData.stock_quantity}
                    onChange={handleChange}
                    disabled={!!initialData}
                    className="w-full pl-3 pr-14 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:opacity-60 disabled:cursor-not-allowed"
                  />
                  <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-gray-500 dark:text-gray-400" aria-hidden="true">
                    {formData.unit_of_measure}
                  </span>
                </div>
                {initialData && (
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    Use the Stock page to adjust stock so every change is logged.
                  </p>
                )}
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Minimum Stock Level
                </label>
                <div className="relative">
                  <input
                    type="number"
                    step="0.01"
                    name="min_stock_level"
                    required
                    value={formData.min_stock_level}
                    onChange={handleChange}
                    className="w-full pl-3 pr-14 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                  <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-gray-500 dark:text-gray-400" aria-hidden="true">
                    {formData.unit_of_measure}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </form>
  );
}
