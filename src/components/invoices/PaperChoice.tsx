"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

/** "page": the screen's usual full-page print. "80mm": a 3-inch thermal receipt. */
export type PaperChoice = "page" | "80mm";

const LABELS: Record<PaperChoice, string> = { page: "A4", "80mm": "3\" (80mm)" };
const TITLES: Record<PaperChoice, string> = {
  page: "Print the full page on A4, as before",
  "80mm": "Print a receipt on a 3-inch (80mm) thermal roll",
};

/** Paper choice for a print button, remembered on this device under `storageKey`. */
export function usePaperChoice(storageKey: string): [PaperChoice, (paper: PaperChoice) => void] {
  const [paper, setPaper] = useState<PaperChoice>("page");

  useEffect(() => {
    try {
      if (localStorage.getItem(storageKey) === "80mm") {
        setTimeout(() => setPaper("80mm"), 0);
      }
    } catch {
      // Storage blocked: stay on the full page
    }
  }, [storageKey]);

  const choose = (next: PaperChoice) => {
    setPaper(next);
    try {
      localStorage.setItem(storageKey, next);
    } catch {
      // Storage blocked: the choice lasts until the page is left
    }
  };

  return [paper, choose];
}

/** Two-way switch shown beside a Print button. */
export function PaperChoiceToggle({
  value,
  onChange,
}: {
  value: PaperChoice;
  onChange: (paper: PaperChoice) => void;
}) {
  return (
    <div
      className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden text-sm font-medium"
      role="group"
      aria-label="Paper size"
      data-paper-choice
    >
      {(["page", "80mm"] as PaperChoice[]).map((paper) => (
        <button
          key={paper}
          type="button"
          onClick={() => onChange(paper)}
          aria-pressed={value === paper}
          className={cn(
            "px-3 py-2 transition-colors",
            value === paper
              ? "bg-indigo-600 text-white"
              : "bg-white dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-600"
          )}
          title={TITLES[paper]}
        >
          {LABELS[paper]}
        </button>
      ))}
    </div>
  );
}
