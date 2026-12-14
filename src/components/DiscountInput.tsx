"use client";

import { cn } from "@/lib/utils";
import type { DiscountType } from "@/lib/billing";

/**
 * A discount box with a % / ₹ switch. The value is whatever the user typed
 * (a number or the raw text); the page decides how to use and check it.
 */
export function DiscountInput({
  type,
  value,
  onValueChange,
  onTypeChange,
  invalid = false,
  ariaLabel = "Discount",
  className,
}: {
  type: DiscountType;
  value: number | string;
  onValueChange: (value: string) => void;
  onTypeChange: (type: DiscountType) => void;
  invalid?: boolean;
  ariaLabel?: string;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex items-stretch rounded border bg-white dark:bg-gray-700 focus-within:ring-1 focus-within:ring-indigo-500",
        invalid ? "border-red-500" : "border-gray-200 dark:border-gray-600",
        className
      )}
    >
      <input
        type="number"
        inputMode="decimal"
        min="0"
        max={type === "percent" ? 100 : undefined}
        step="0.01"
        value={value}
        onChange={(e) => onValueChange(e.target.value)}
        aria-label={`${ariaLabel} (${type === "percent" ? "%" : "₹"})`}
        aria-invalid={invalid || undefined}
        className="w-full min-w-0 px-2 py-1.5 text-sm text-right bg-transparent dark:text-white focus:outline-none"
      />
      <button
        type="button"
        onClick={() => onTypeChange(type === "percent" ? "amount" : "percent")}
        title={type === "percent" ? "Discount in % — click for a ₹ amount" : "Discount in ₹ — click for %"}
        aria-label={`${ariaLabel}: switch to ${type === "percent" ? "rupees" : "percent"}`}
        className="shrink-0 px-2 text-xs font-semibold border-l border-gray-200 dark:border-gray-600 text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-900/30 hover:bg-indigo-100 dark:hover:bg-indigo-900/50 rounded-r"
      >
        {type === "percent" ? "%" : "₹"}
      </button>
    </div>
  );
}
