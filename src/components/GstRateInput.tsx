"use client";

import { useId, useState } from "react";
import { GST_RATE_SUGGESTIONS, isValidGstRate } from "@/lib/billing";

function formatRate(rate: number): string {
  return Number.isFinite(rate) ? String(Number(rate)) : "";
}

/**
 * GST % box: type any rate from 0 to 100 (up to two decimals), or pick a
 * common one from the suggestions. Only valid rates are passed to onChange;
 * while the typed text is invalid the box is outlined red, and on leaving it
 * the text returns to the last valid rate.
 */
export function GstRateInput({
  value,
  onChange,
  allowZero = true,
  className = "",
  ariaLabel = "GST rate",
  title,
}: {
  value: number;
  onChange: (rate: number) => void;
  allowZero?: boolean;
  className?: string;
  ariaLabel?: string;
  title?: string;
}) {
  const listId = useId();
  const [text, setText] = useState(formatRate(value));
  const [seen, setSeen] = useState(value);

  // Follow changes made outside the box (e.g. a different product picked)
  if (seen !== value) {
    setSeen(value);
    if (!(text.trim() !== "" && Number(text) === Number(value))) setText(formatRate(value));
  }

  const parsed = text.trim() === "" ? NaN : Number(text);
  const invalid = !isValidGstRate(parsed, { allowZero });
  const suggestions = allowZero ? [0, ...GST_RATE_SUGGESTIONS] : [...GST_RATE_SUGGESTIONS];

  return (
    <div className="relative">
      <input
        type="text"
        inputMode="decimal"
        autoComplete="off"
        list={listId}
        value={text}
        onChange={(e) => {
          const raw = e.target.value.replace(/[^\d.]/g, "");
          setText(raw);
          const n = raw.trim() === "" ? NaN : Number(raw);
          if (isValidGstRate(n, { allowZero })) onChange(n);
        }}
        onBlur={() => {
          if (invalid) setText(formatRate(value));
        }}
        className={`${className} pr-7 text-right ${invalid ? "!border-red-500 !ring-red-500" : ""}`}
        aria-label={ariaLabel}
        aria-invalid={invalid}
        title={title ?? `Type a GST rate from ${allowZero ? "0" : "0.01"} to 100%, e.g. 0.25, 3, 18 or 40`}
      />
      <span className="pointer-events-none absolute inset-y-0 right-2 flex items-center text-sm text-gray-500">%</span>
      <datalist id={listId}>
        {suggestions.map((r) => (
          <option key={r} value={String(r)} />
        ))}
      </datalist>
    </div>
  );
}
