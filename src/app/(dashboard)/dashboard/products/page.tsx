"use client";

import { useState, useEffect, useCallback } from "react";
import { db, fetchAllRows } from "@/lib/db";
import type { Product, Category } from "@/types/database";
import {
  Plus,
  Pencil,
  Trash2,
  Package,
  Loader2,
  AlertCircle,
  Search,
  Filter,
} from "lucide-react";
import Link from "next/link";
import { cn, formatCurrency } from "@/lib/utils";

type ProductWithCategory = Product & {
  category?: Category;
};

type FetchDataResult = {
  products: ProductWithCategory[];
  categories: Category[];
  error: string | null;
};

export default function ProductsPage() {
  const [products, setProducts] = useState<ProductWithCategory[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("");

  const fetchData = useCallback(async (): Promise<FetchDataResult> => {
    const { data: cats } = await db
      .from("categories")
      .select("*");

    // Archived (soft-deleted) products are hidden
    const { data: prods, error: prodsError } = await fetchAllRows<Product>(() =>
      db
        .from("products")
        .select("*, category:categories(*)")
        .eq("is_active", true)
        .order("created_at", { ascending: false })
    );

    if (prodsError) {
      return {
        products: [],
        categories: cats || [],
        error: prodsError.message,
      };
    }

    const mapped: ProductWithCategory[] =
      (
        prods as Array<
          Product & {
            category?: Category | Category[];
          }
        >
      )?.map((p) => ({
        ...p,
        category: Array.isArray(p.category)
          ? p.category[0]
          : p.category,
      })) || [];

    return {
      products: mapped,
      categories: cats || [],
      error: null,
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    const loadData = async () => {
      const result = await fetchData();

      if (cancelled) return;

      setCategories(result.categories);
      setProducts(result.products);
      setError(result.error);
      setIsLoading(false);
    };

    void loadData();

    return () => {
      cancelled = true;
    };
  }, [fetchData]);

  const refreshData = async () => {
    const result = await fetchData();

    setCategories(result.categories);
    setProducts(result.products);
    setError(result.error);
    setIsLoading(false);
  };

  const handleDelete = async (id: string) => {
    if (
      !window.confirm(
        "Archive this product? It will be hidden from billing and lists, but past invoices and stock history are kept."
      )
    ) {
      return;
    }

    // Soft delete: a hard delete would break or orphan past invoice lines
    const { error } = await db
      .from("products")
      .update({ is_active: false })
      .eq("id", id);

    if (error) {
      alert("Error archiving product: " + error.message);
    } else {
      await refreshData();
    }
  };

  const filteredProducts = products.filter((prod) => {
    const matchesSearch =
      prod.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      prod.sku.toLowerCase().includes(searchQuery.toLowerCase());

    const matchesCategory = selectedCategory
      ? prod.category_id === selectedCategory
      : true;

    return matchesSearch && matchesCategory;
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-gray-900 dark:text-white">
            Products
          </h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            Manage your product catalog and inventory
          </p>
        </div>

        <Link
          href="/dashboard/products/new"
          className="flex items-center justify-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 transition-colors"
        >
          <Plus className="w-4 h-4" />
          Add Product
        </Link>
      </div>

      {error && (
        <div className="p-4 bg-red-50 text-red-700 border border-red-200 rounded-lg flex items-center gap-2">
          <AlertCircle className="w-5 h-5" />
          {error}
        </div>
      )}

      <div className="flex flex-col sm:flex-row gap-4">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />

          <input
            type="text"
            placeholder="Search by name or SKU..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-9 pr-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
        </div>

        <div className="relative sm:w-64">
          <Filter className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />

          <select
            value={selectedCategory}
            onChange={(e) => setSelectedCategory(e.target.value)}
            className="w-full pl-9 pr-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500 appearance-none"
          >
            <option value="">All Categories</option>

            {categories.map((cat) => (
              <option key={cat.id} value={cat.id}>
                {cat.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {isLoading ? (
        <div className="flex justify-center py-12">
          <Loader2 className="w-8 h-8 animate-spin text-indigo-600" />
        </div>
      ) : products.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-24 bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700">
          <Package className="w-12 h-12 text-gray-300 dark:text-gray-600 mb-4" />

          <h3 className="text-base font-medium text-gray-900 dark:text-white mb-1">
            No products yet
          </h3>

          <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">
            Products will appear here once you add them.
          </p>

          <Link
            href="/dashboard/products/new"
            className="flex items-center gap-2 px-4 py-2 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 text-sm font-medium rounded-lg hover:bg-gray-50 dark:hover:bg-gray-600 transition-colors"
          >
            <Plus className="w-4 h-4" />
            Add Product
          </Link>
        </div>
      ) : filteredProducts.length === 0 ? (
        <div className="text-center py-12 bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700">
          <p className="text-gray-500 dark:text-gray-400">
            No products match your search criteria.
          </p>
        </div>
      ) : (
        <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden overflow-x-auto">
          <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
            <thead className="bg-gray-50 dark:bg-gray-900/50">
              <tr>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                  Product
                </th>

                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                  Category
                </th>

                <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                  Retail / Wholesale
                </th>

                <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                  Stock
                </th>

                <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                  Actions
                </th>
              </tr>
            </thead>

            <tbody className="bg-white dark:bg-gray-800 divide-y divide-gray-200 dark:divide-gray-700">
              {filteredProducts.map((prod) => (
                <tr
                  key={prod.id}
                  className="hover:bg-gray-50 dark:hover:bg-gray-700/50"
                >
                  <td className="px-6 py-4 whitespace-nowrap">
                    <div className="flex flex-col">
                      <span className="text-sm font-medium text-gray-900 dark:text-white">
                        {prod.name}
                      </span>

                      <span className="text-xs text-gray-500 dark:text-gray-400">
                        SKU: {prod.sku}
                      </span>
                    </div>
                  </td>

                  <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                    {prod.category?.name || "—"}
                  </td>

                  <td className="px-6 py-4 whitespace-nowrap text-right">
                    <span className="text-sm font-medium text-gray-900 dark:text-white" title="Retail price">
                      {formatCurrency(prod.unit_price)}
                    </span>
                    <p className="text-xs text-gray-500 dark:text-gray-400" title="Wholesale price">
                      {prod.wholesale_price !== null && prod.wholesale_price !== undefined
                        ? `Wholesale ${formatCurrency(Number(prod.wholesale_price))}`
                        : "No wholesale price"}
                    </p>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {prod.gst_applicable ? `incl. ${Number(prod.tax_rate)}% GST` : "No GST"}
                    </p>
                  </td>

                  <td className="px-6 py-4 whitespace-nowrap text-right">
                    <span
                      className={cn(
                        "text-sm font-medium",
                        prod.stock_quantity <= prod.min_stock_level
                          ? "text-red-600 dark:text-red-400"
                          : "text-gray-900 dark:text-white"
                      )}
                    >
                      {prod.stock_quantity} {prod.unit_of_measure}
                    </span>
                  </td>

                  <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
                    <Link
                      href={`/dashboard/products/${prod.id}`}
                      className="text-indigo-600 hover:text-indigo-900 dark:text-indigo-400 dark:hover:text-indigo-300 mr-4 inline-block"
                    >
                      <Pencil className="w-4 h-4" />
                    </Link>

                    <button
                      onClick={() => handleDelete(prod.id)}
                      className="text-red-600 hover:text-red-900 dark:text-red-400 dark:hover:text-red-300 inline-block"
                      title="Archive Product"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}