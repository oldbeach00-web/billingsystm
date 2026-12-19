"use client";

import { confirmPriceChanges } from "@/components/finance/ui";
import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { db, fetchAllRows } from '@/lib/db';
import type { Category, Product } from "@/types/database";
import { Loader2, ArrowLeft, Save, AlertCircle } from "lucide-react";
import Link from "next/link";
import { isValidGstRate, lineGst } from "@/lib/billing";
import { formatCurrency } from "@/lib/utils";
import { GstRateInput } from "@/components/GstRateInput";
import { BARCODE_MAX_LENGTH, barcodeClash, barcodeProblem, normaliseBarcode } from "@/lib/barcode";

type CodeOwner = { id: string; name: string | null; sku: string | null; barcode?: string | null };

/** Every product's name, SKU and barcode, to keep barcodes unique. */
async function loadCodeOwners(): Promise<CodeOwner[] | null> {
  const { data, error } = await fetchAllRows<CodeOwner>(() =>
    (db.from("products") as unknown as { select: (s: string) => { order: (k: string) => { range: (a: number, b: number) => PromiseLike<{ data: unknown; error: { message: string } | null }> } } })
      .select("id, name, sku, barcode")
      .order("id")
  );
  return error ? null : data;
}

/** A database refusal of the barcode, in plain words (null for other errors). */
function barcodeSaveError(message: string): string | null {
  if (message.includes("products_barcode_key")) {
    return "This barcode is already used by another product. Each product needs its own barcode.";
  }
  if (message.includes("products_barcode_format")) {
    return `Barcode must be 1 to ${BARCODE_MAX_LENGTH} letters, numbers or symbols, with no spaces.`;
  }
  return null;
}

/** Common units offered as suggestions; any other unit can be typed. */
const UNIT_OPTIONS: { value: string; label: string }[] = [
  { value: "pcs", label: "Pieces (pcs)" },
  { value: "kg", label: "Kilograms (kg)" },
  { value: "g", label: "Grams (g)" },
  { value: "l", label: "Liters (l)" },
  { value: "ml", label: "Milliliters (ml)" },
  { value: "m", label: "Meters (m)" },
  { value: "box", label: "Box" },
  { value: "bag", label: "Bag" },
  { value: "packet", label: "Packet" },
];

/**
 * Tidy a typed unit: trim and collapse spaces; a known unit typed by its code
 * or full name in any case ("KG", "Kilograms", "Pieces (pcs)") becomes its code.
 */
function normalizeUnit(raw: string): string {
  const text = raw.replace(/\s+/g, " ").trim();
  const key = text.toLowerCase();
  const known = UNIT_OPTIONS.find((u) => {
    const label = u.label.toLowerCase();
    return key === u.value || key === label || key === label.replace(/\s*\(.*\)$/, "");
  });
  return known ? known.value : text;
}

interface ProductFormProps {
  initialData?: Product;
}

export function ProductForm({ initialData }: ProductFormProps) {
  const router = useRouter();
  
  const [categories, setCategories] = useState<Category[]>([]);
  const [usedUnits, setUsedUnits] = useState<string[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [barcodeError, setBarcodeError] = useState<string | null>(null);
  const [codeOwners, setCodeOwners] = useState<CodeOwner[]>([]);
  // Guards against a second save (a double click or a second Enter) while the
  // first is still running, so one product is never created twice
  const savingRef = useRef(false);
  const savedRef = useRef(false);

  const [formData, setFormData] = useState({
    name: initialData?.name || "",
    sku: initialData?.sku || "",
    barcode: initialData?.barcode || "",
    description: initialData?.description || "",
    category_id: initialData?.category_id || "",
    unit_price: initialData?.unit_price?.toString() || "",
    wholesale_price:
      initialData?.wholesale_price !== null && initialData?.wholesale_price !== undefined
        ? String(initialData.wholesale_price)
        : "",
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

  const unitSuggestions = [
    ...UNIT_OPTIONS,
    ...Array.from(new Set(usedUnits))
      .filter((u) => !UNIT_OPTIONS.some((o) => o.value.toLowerCase() === u.toLowerCase()))
      .sort((a, b) => a.localeCompare(b))
      .map((u) => ({ value: u, label: u })),
  ];

  useEffect(() => {
    db.from("categories").select("*").order("name").then(({ data }: { data: Category[] | null; error: { message: string } | null }) => {
      if (data) setCategories(data);
    });
    // Units already used on other products are suggested too
    db.from("products").select("unit_of_measure").then(({ data }: { data: Array<{ unit_of_measure: string | null }> | null }) => {
      if (data) setUsedUnits(data.map((r) => (r.unit_of_measure || "").trim()).filter(Boolean));
    });
    // Other products' barcodes and SKUs, to warn about a repeated barcode early
    loadCodeOwners().then((owners) => {
      if (owners) setCodeOwners(owners);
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
      .ilike("sku", `${prefix}%`);

    const numbers = ((data || []) as Array<{ sku: string | null }>)
      .map((row) => row.sku?.match(new RegExp(`^GROC-${productCode}-(\\d{3,})$`, "i"))?.[1])
      .filter(Boolean)
      .map((value) => Number(value));

    const nextNumber = Math.max(0, ...numbers) + 1;

    return `${prefix}${String(nextNumber).padStart(3, "0")}`;
  };
  /** Checks the barcode against the format rule and the products loaded with the form. */
  const checkBarcode = (raw: string, owners: CodeOwner[] = codeOwners): string | null =>
    barcodeProblem(raw) ?? barcodeClash(owners, raw, initialData?.id);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingRef.current || savedRef.current) return;
    savingRef.current = true;
    setIsSaving(true);
    setError(null);
    try {
      await saveProduct();
    } finally {
      savingRef.current = false;
    }
  };

  const saveProduct = async () => {
    const barcode = normaliseBarcode(formData.barcode);

    const payload = {
      name: formData.name,
      // Saved without spaces around it; the database also refuses a SKU that differs only by letter case
      sku: formData.sku.trim(),
      // Optional; empty means the product has no barcode
      barcode: barcode || null,
      description: formData.description || null,
      category_id: formData.category_id || null,
      unit_price: parseFloat(formData.unit_price) || 0,
      wholesale_price: Math.round((parseFloat(formData.wholesale_price) || 0) * 100) / 100,
      cost_price: parseFloat(formData.cost_price) || 0,
      unit_of_measure: normalizeUnit(formData.unit_of_measure),
      min_stock_level: Math.max(0, parseFloat(formData.min_stock_level) || 0),
      // Retail and wholesale prices include GST. "No" always means 0%.
      gst_applicable: gstApplicable,
      tax_rate: gstApplicable ? Number(formData.tax_rate) : 0,
      // HSN (goods) / SAC (services) code, copied onto each bill line
      hsn_sac: formData.hsn_sac.replace(/\s+/g, "") || null,
    };

    if (formData.wholesale_price.trim() === "" || !(parseFloat(formData.wholesale_price) >= 0)) {
      setError("Enter the wholesale price (0 or more).");
      setIsSaving(false);
      return;
    }

    if (!payload.unit_of_measure || payload.unit_of_measure.length > 20) {
      setError("Unit of measure is required (up to 20 characters).");
      setIsSaving(false);
      return;
    }

    if (payload.hsn_sac && !/^\d{4,8}$/.test(payload.hsn_sac)) {
      setError("HSN / SAC code must be 4 to 8 digits.");
      setIsSaving(false);
      return;
    }

    if (barcode) {
      // Check against the products as they are now, not as they were when the
      // form opened (the database also refuses a repeated barcode)
      const owners = (await loadCodeOwners()) ?? codeOwners;
      setCodeOwners(owners);
      const problem = checkBarcode(barcode, owners);
      if (problem) {
        setBarcodeError(problem);
        setError(problem);
        setIsSaving(false);
        document.getElementById("product-barcode")?.focus();
        return;
      }
    }

    if (
      initialData &&
      !confirmPriceChanges([
        { label: "Retail price", before: Number(initialData.unit_price), after: payload.unit_price },
        ...(initialData.wholesale_price !== null && initialData.wholesale_price !== undefined
          ? [{ label: "Wholesale price", before: Number(initialData.wholesale_price), after: payload.wholesale_price }]
          : []),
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
      // The next free auto SKU; if someone else takes it at the same moment, try the next one
      let created: unknown = null;
      let insertError: { message: string; code?: string } | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        const res = await db
          .from("products")
          .insert([{
            ...payload,
            stock_quantity: 0,
            sku: await generateNextSku(getProductCode(formData.name)),
          }] as never)
          .select("id")
          .single();
        created = res.data;
        insertError = res.error;
        const skuClash = /SKU ".*" is already used|products_sku_norm_key/i.test(insertError?.message ?? "");
        if (!skuClash) break;
      }
      // Opening stock goes through adjust_stock so it shows in the stock history
      if (!insertError && openingStock > 0 && created) {
        const { error: stockError } = await db.rpc("adjust_stock", {
          p_product_id: (created as { id: string }).id,
          p_change: openingStock,
          p_movement_type: "opening_stock",
          p_notes: "Opening stock",
        });
        if (stockError) {
          // The product exists now: don't let another Save add it a second time
          savedRef.current = true;
          setError(`Product saved, but its opening stock was not: ${stockError.message}. Add it on the Stock page.`);
          setIsSaving(false);
          return;
        }
      }
      apiError = insertError;
    }

    if (apiError) {
      const friendly = barcodeSaveError(apiError.message);
      if (friendly) setBarcodeError(friendly);
      setError(friendly ?? apiError.message);
      setIsSaving(false);
    } else {
      // Saved: ignore any further submit while the page moves on
      savedRef.current = true;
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
                <label htmlFor="product-barcode" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Barcode Number
                </label>
                <input
                  id="product-barcode"
                  type="text"
                  name="barcode"
                  autoComplete="off"
                  spellCheck={false}
                  value={formData.barcode}
                  onChange={(e) => {
                    handleChange(e);
                    setBarcodeError(null);
                  }}
                  onKeyDown={(e) => {
                    // A barcode scanner types the code and presses Enter: keep
                    // the code in this box and check it, instead of saving the form
                    if (e.key !== "Enter") return;
                    e.preventDefault();
                    const code = normaliseBarcode(formData.barcode);
                    setFormData((prev) => ({ ...prev, barcode: code }));
                    setBarcodeError(checkBarcode(code));
                  }}
                  onBlur={() => {
                    const code = normaliseBarcode(formData.barcode);
                    setFormData((prev) => ({ ...prev, barcode: code }));
                    setBarcodeError(checkBarcode(code));
                  }}
                  placeholder="Scan or type the barcode"
                  aria-invalid={barcodeError ? true : undefined}
                  aria-describedby="product-barcode-help"
                  className={`w-full px-3 py-2 border rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500 ${barcodeError ? "border-red-500 dark:border-red-500" : "border-gray-300 dark:border-gray-600"}`}
                />
                {barcodeError ? (
                  <p id="product-barcode-help" role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
                    {barcodeError}
                  </p>
                ) : (
                  <p id="product-barcode-help" className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    Optional. Scan it with a barcode scanner or type it. Each product needs its own barcode.
                  </p>
                )}
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Unit of Measure
                </label>
                <input
                  type="text"
                  name="unit_of_measure"
                  list="unit-of-measure-options"
                  autoComplete="off"
                  maxLength={20}
                  required
                  value={formData.unit_of_measure}
                  onChange={handleChange}
                  onBlur={() =>
                    setFormData((prev) => ({ ...prev, unit_of_measure: normalizeUnit(prev.unit_of_measure) }))
                  }
                  placeholder="Type or pick, e.g. pcs, kg, dozen"
                  title="Type any unit (up to 20 characters) or pick one from the list"
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
                <datalist id="unit-of-measure-options">
                  {unitSuggestions.map((u) => (
                    <option key={u.value} value={u.value}>{u.label}</option>
                  ))}
                </datalist>
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  Type any unit, or pick one from the list.
                </p>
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
                  Retail Price *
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
                    Retail price including GST (MRP): a retail customer pays this.
                    {Number(formData.unit_price) > 0 && (
                      <>
                        {" "}It holds {formData.tax_rate}% GST: taxable{" "}
                        {formatCurrency(lineGst(Number(formData.unit_price), Number(formData.tax_rate), "intra", true).taxable)}
                        {" "}+ GST {formatCurrency(lineGst(Number(formData.unit_price), Number(formData.tax_rate), "intra", true).tax)}.
                      </>
                    )}
                  </p>
                )}
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Wholesale Price *
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  name="wholesale_price"
                  required
                  value={formData.wholesale_price}
                  onChange={handleChange}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  Used on Wholesale bills{gstApplicable ? " (includes GST, like the retail price)" : ""}.
                  {initialData && (initialData.wholesale_price === null || initialData.wholesale_price === undefined) && (
                    <span className="block text-amber-700 dark:text-amber-400">
                      This product has no wholesale price yet: enter one to sell it on Wholesale bills.
                    </span>
                  )}
                </p>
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
