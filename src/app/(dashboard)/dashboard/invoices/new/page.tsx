"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { db, fetchAllRows } from "@/lib/db";
import type { Customer, Product } from "@/types/database";
import {
  Search,
  Plus,
  Trash2,
  X,
  Loader2,
  AlertCircle,
  Eye,
  CheckCircle,
} from "lucide-react";
import { cn, formatCurrency } from "@/lib/utils";
import { matchesProductSearch, productForCode } from "@/lib/barcode";
import { asPriceType, PRICE_TYPE_LABEL, productPrice, type PriceType } from "@/lib/priceType";
import { GstRateInput } from "@/components/GstRateInput";
import { DiscountInput } from "@/components/DiscountInput";
import {
  clampNumber,
  computeInvoiceTotals,
  stateFromGstin,
  computeLineAmounts,
  computePaymentStatus,
  type DiscountType,
  isValidGstRate,
  lineNet,
  APP_TIME_ZONE,
  localDateString,
  priceLines,
  NEW_INVOICES_INCLUDE_GST,
  productGstRate,
  round2,
  splitGst,
  supplyTypeFor,
  toPaise,
  inLineOrder,
} from "@/lib/billing";
import { BillPreview } from "@/components/invoices/BillPreview";
import {
  WALK_IN_NAME,
  isWalkInCustomer,
} from "@/lib/walkIn";
import { isDuplicateError, isRetailCustomer, isWholesaleCustomer } from "@/lib/customerKind";
import {
  sameRetailerName,
  ambiguousSavedRetailer,
  matchSavedRetailer,
  normalizePhone,
  phoneError,
  retailerNameError,
  RETAILER_NAME_MAX,
} from "@/lib/retailer";

// ─── Draft Persistence ────────────────────────────────────────────────────────
const DRAFT_KEY = "new_invoice_draft_v1";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface BillLineItem {
  id: string;
  product_id: string | null;
  product?: Product;
  description: string;
  quantity: number;
  unit_price: number;
  /** "percent" (discount_percentage) or "amount" (discount_value ₹ off) */
  discount_type: DiscountType;
  discount_percentage: number;
  /** ₹ off this line when discount_type is "amount" */
  discount_value: number;
  /** GST % included in the price: the product's rate, or chosen for a custom line */
  tax_rate: number;
  discount_amount: number;
  /** GST on this line (after the overall discount; filled in pricedLines) */
  tax_amount?: number;
  /** total including GST */
  total_amount: number;
}

export interface BillCustomer {
  id: string | null;
  name: string;
  phone: string;
  billing_address: string;
  /** Decides CGST + SGST (shop's state or unknown) vs IGST (other state) */
  state?: string;
  /** Bill goes to the shared walk-in customer record (no details taken) */
  is_walk_in?: boolean;
}

/** A saved draft invoice being turned into a bill (it is cancelled once the bill is saved) */
interface SourceDraft {
  id: string;
  invoice_number: string;
}

type DraftInvoiceRow = {
  id: string;
  invoice_number: string;
  status: string;
  issue_date: string;
  due_date: string;
  notes: string | null;
  subtotal: number;
  discount_amount: number;
  overall_discount_type: string | null;
  overall_discount_value: number | null;
  price_type: string | null;
  customer: Customer | null;
  items: {
    line_no?: number | null;
    product_id: string | null;
    description: string;
    quantity: number;
    unit_price: number;
    discount_type: string | null;
    discount_percentage: number;
    discount_amount: number;
    tax_rate: number;
  }[];
};

interface CustomerInsertData {
  id: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Keeps every numeric input inside its valid range (no negative quantities,
// or prices; percentages within 0–100).
function sanitizeLine<T extends BillLineItem | Omit<BillLineItem, "discount_amount" | "total_amount">>(
  line: T
): T {
  return {
    ...line,
    quantity: clampNumber(Number(line.quantity), 0),
    unit_price: clampNumber(Number(line.unit_price), 0),
    discount_type: line.discount_type === "amount" ? "amount" : "percent",
    discount_percentage: clampNumber(Number(line.discount_percentage), 0, 100),
    discount_value: round2(clampNumber(Number(line.discount_value), 0)),
    // A product line always carries the product's own GST setting; a custom
    // line may use any rate from 0 to 100% (anything else falls back to 0%).
    tax_rate: line.product
      ? productGstRate(line.product)
      : isValidGstRate(Number(line.tax_rate))
      ? Number(line.tax_rate)
      : 0,
  };
}

// Line amounts before the overall discount (the overall discount is applied
// in pricedLines below).
function computeLine(
  line: Omit<BillLineItem, "discount_amount" | "total_amount">
): BillLineItem {
  const clean = sanitizeLine(line);
  const amounts = computeLineAmounts(clean, 0, "intra", undefined, NEW_INVOICES_INCLUDE_GST);

  return {
    ...clean,
    discount_amount: amounts.discount_amount,
    total_amount: amounts.total_amount,
  };
}

function newLineItem(product?: Product, priceType: PriceType = "retail"): BillLineItem {
  const draft = {
    id: crypto.randomUUID(),
    product_id: product?.id ?? null,
    product,
    description: product?.name ?? "",
    quantity: 1,
    unit_price: product ? productPrice(product, priceType) ?? Number(product.unit_price) : 0,
    discount_type: "percent" as DiscountType,
    discount_percentage: 0,
    discount_value: 0,
    tax_rate: productGstRate(product),
    discount_amount: 0,
    total_amount: 0,
  };

  return computeLine(draft);
}

// ─── Main Component ───────────────────────────────────────────────────────────

export default function NewInvoicePage() {
  const router = useRouter();

  // Data
  const [products, setProducts] = useState<Product[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  // Settings → Business State; decides CGST + SGST vs IGST
  const [shopState, setShopState] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  // Draft persistence
  const [draftRestored, setDraftRestored] = useState(false);
  const [sourceDraft, setSourceDraft] = useState<SourceDraft | null>(null);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Bill state
  const [issueDate, setIssueDate] = useState(() => localDateString());
  const [dueDate, setDueDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() + 30);
    return localDateString(d);
  });
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<BillLineItem[]>([newLineItem()]);
  const [globalDiscount, setGlobalDiscount] = useState(0);
  // Overall discount as a % of the bill or a fixed ₹ amount
  const [globalDiscountType, setGlobalDiscountType] = useState<DiscountType>("percent");
  // Retail or Wholesale bill: decides which product price new lines use
  const [priceType, setPriceType] = useState<PriceType>("retail");

  // Stage 6 Payment state: the bill can be paid by Cash, UPI or both
  const [cashInput, setCashInput] = useState("0");
  const [upiInput, setUpiInput] = useState("0");

  // Customer state
  const [customer, setCustomer] = useState<BillCustomer>({
    id: null,
    name: "",
    phone: "",
    billing_address: "",
  });
  const [showCustomerDropdown, setShowCustomerDropdown] = useState(false);
  // Problems with the retailer name / phone, shown under each field
  const [customerErrors, setCustomerErrors] = useState<{ name?: string; phone?: string }>({});
  const customerRef = useRef<HTMLDivElement>(null);
  const retailerNameRef = useRef<HTMLInputElement>(null);
  const retailerPhoneRef = useRef<HTMLInputElement>(null);

  // Product search
  const [productSearch, setProductSearch] = useState("");
  const [showProductDropdown, setShowProductDropdown] = useState(false);
  const productRef = useRef<HTMLDivElement>(null);

  // Preview modal
  const [showPreview, setShowPreview] = useState(false);

  // ─── Load data + restore draft ────────────────────────────────────────────

  useEffect(() => {
    let cancelled = false;

    const loadData = async () => {
      const [{ data: prods }, { data: custs }, { data: stateRow }] = await Promise.all([
        fetchAllRows<Product>(() =>
          db.from("products").select("*").eq("is_active", true).order("name")
        ),
        fetchAllRows<Customer>(() =>
          db.from("customers").select("*").eq("is_active", true).order("name")
        ),
        db.from("settings").select("value").eq("key", "shop_state").maybeSingle(),
      ]);

      if (cancelled) return;

      const loadedProducts = (prods || []) as Product[];
      const loadedCustomers = (custs || []) as Customer[];

      setProducts(loadedProducts);
      setCustomers(loadedCustomers);
      setShopState(
        String((stateRow as { value?: unknown } | null)?.value ?? "").trim()
      );

      // ── Open a saved draft invoice (Invoices → "Make bill") ─────────────
      const fromDraftId = new URLSearchParams(window.location.search).get("fromDraft");
      if (fromDraftId) {
        const { data: draftData, error: draftErr } = await db
          .from("invoices")
          .select("id, invoice_number, status, issue_date, due_date, notes, subtotal, discount_amount, overall_discount_type, overall_discount_value, price_type, customer:customers(*), items:invoice_items(line_no, product_id, description, quantity, unit_price, discount_type, discount_percentage, discount_amount, tax_rate)")
          .eq("id", fromDraftId)
          .maybeSingle();
        if (cancelled) return;
        const draftInv = draftData as unknown as DraftInvoiceRow | null;

        if (draftErr || !draftInv) {
          setError("That draft could not be loaded.");
        } else if (draftInv.status !== "draft") {
          setError(`Invoice #${draftInv.invoice_number} is not a draft any more.`);
        } else {
          const c = draftInv.customer;
          if (!c || isWalkInCustomer(c)) {
            // Walk-in bills are no longer made: choose the customer before confirming
            setCustomer({ id: null, name: "", phone: "", billing_address: "" });
          } else {
            setCustomer({
              id: c.id,
              name: c.name,
              phone: c.phone || "",
              billing_address: c.billing_address || "",
              state: c.state || stateFromGstin(c.gstin) || "",
            });
          }
          setLines(
            draftInv.items.length > 0
              ? inLineOrder(draftInv.items).map((it) =>
                  computeLine({
                    id: crypto.randomUUID(),
                    product_id: it.product_id,
                    product: it.product_id
                      ? loadedProducts.find((pr) => pr.id === it.product_id)
                      : undefined,
                    description: it.description,
                    quantity: Number(it.quantity),
                    unit_price: Number(it.unit_price),
                    discount_type: it.discount_type === "amount" ? "amount" : "percent",
                    discount_percentage: Number(it.discount_percentage),
                    discount_value: it.discount_type === "amount" ? Number(it.discount_amount) : 0,
                    tax_rate: Number(it.tax_rate),
                  })
                )
              : [newLineItem()]
          );
          // The overall discount as entered (% or ₹). Drafts saved before
          // ₹ discounts only stored the amount: turn it back into a %.
          const sub = Number(draftInv.subtotal);
          if (draftInv.overall_discount_value !== null && draftInv.overall_discount_value !== undefined) {
            const t: DiscountType = draftInv.overall_discount_type === "amount" ? "amount" : "percent";
            setGlobalDiscountType(t);
            setGlobalDiscount(
              t === "amount"
                ? round2(clampNumber(Number(draftInv.overall_discount_value), 0))
                : clampNumber(Number(draftInv.overall_discount_value), 0, 100)
            );
          } else {
            setGlobalDiscountType("percent");
            setGlobalDiscount(
              sub > 0 ? clampNumber(round2((Number(draftInv.discount_amount) / sub) * 100), 0, 100) : 0
            );
          }
          setIssueDate(localDateString());
          setDueDate(draftInv.due_date);
          setNotes(draftInv.notes ?? "");
          setPriceType(asPriceType(draftInv.price_type));
          setCashInput("0");
          setUpiInput("0");
          setSourceDraft({ id: draftInv.id, invoice_number: draftInv.invoice_number });
          localStorage.removeItem(DRAFT_KEY);
        }
        setIsLoading(false);
        return;
      }

      // ── Restore draft from localStorage ──────────────────────────────────
      try {
        const raw = localStorage.getItem(DRAFT_KEY);

        if (raw) {
          const saved = JSON.parse(raw) as {
            customer: BillCustomer;
            /** drafts saved before the Retailer Name field: text typed in the search box */
            customerSearch?: string;
            lines: BillLineItem[];
            globalDiscount: number;
            globalDiscountType?: DiscountType;
            issueDate: string;
            dueDate: string;
            notes: string;
            cashInput?: string;
            upiInput?: string;
            paidAmountInput?: string; // drafts saved before split payments
            sourceDraft?: SourceDraft | null;
            priceType?: PriceType;
          };

          // Re-link product objects from freshly loaded products
          const relinkedLines = saved.lines.map((l) => {
            const freshProduct = l.product_id
              ? loadedProducts.find((p) => p.id === l.product_id)
              : undefined;

            // Drafts saved before GST have no tax_rate; a product line takes
            // the product's current GST setting either way.
            return computeLine({
              ...l,
              tax_rate: Number(l.tax_rate) || 0,
              product: freshProduct ?? (l.product_id ? l.product : undefined),
            });
          });

          // A draft saved as a walk-in sale starts with no customer chosen
          if (saved.customer?.is_walk_in || isWalkInCustomer(saved.customer)) {
            saved.customer = { id: null, name: "", phone: "", billing_address: "" };
            saved.customerSearch = "";
          }

          // Older drafts kept a name typed in the search box apart from the customer
          if (!saved.customer.id && !saved.customer.name && saved.customerSearch) {
            saved.customer = { ...saved.customer, name: saved.customerSearch };
          }

          // The bill no longer asks for a state: only a saved customer's state counts
          if (!saved.customer.id) {
            saved.customer = { ...saved.customer, state: "" };
          }

          // Refresh the customer's state, which may have been set since
          const savedCustomer = saved.customer.id
            ? loadedCustomers.find((c) => c.id === saved.customer.id)
            : undefined;
          setCustomer(
            savedCustomer
              ? { ...saved.customer, state: savedCustomer.state || stateFromGstin(savedCustomer.gstin) || "" }
              : saved.customer
          );
          setLines(
            relinkedLines.length > 0
              ? relinkedLines
              : [newLineItem()]
          );
          const savedType: DiscountType = saved.globalDiscountType === "amount" ? "amount" : "percent";
          setGlobalDiscountType(savedType);
          setGlobalDiscount(
            savedType === "amount"
              ? round2(clampNumber(Number(saved.globalDiscount ?? 0), 0))
              : clampNumber(Number(saved.globalDiscount ?? 0), 0, 100)
          );
          // An unfinished bill restored on a later day is billed today, so the
          // bill and any cash/UPI taken are booked on the day they happen.
          const today = localDateString(new Date(), APP_TIME_ZONE);
          const restoredIssue = saved.issueDate && saved.issueDate >= today ? saved.issueDate : today;
          setIssueDate(restoredIssue);
          setDueDate(saved.dueDate && saved.dueDate >= restoredIssue ? saved.dueDate : restoredIssue);
          setNotes(saved.notes ?? "");
          setCashInput(saved.cashInput ?? saved.paidAmountInput ?? "0");
          setUpiInput(saved.upiInput ?? "0");
          setSourceDraft(saved.sourceDraft ?? null);
          setPriceType(asPriceType(saved.priceType));
          setDraftRestored(true);
        }
      } catch {
        localStorage.removeItem(DRAFT_KEY);
      }

      setIsLoading(false);
    };

    void loadData();

    return () => {
      cancelled = true;
    };
  }, []);

  // ─── Auto-save draft to localStorage ─────────────────────────────────────

  useEffect(() => {
    if (isLoading) return;

    if (draftTimerRef.current) {
      clearTimeout(draftTimerRef.current);
    }

    draftTimerRef.current = setTimeout(() => {
      const draft = {
        customer,
        lines,
        globalDiscount,
        globalDiscountType,
        issueDate,
        dueDate,
        notes,
        cashInput,
        upiInput,
        sourceDraft,
        priceType,
      };

      try {
        localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
      } catch {
        // Storage quota exceeded — silently ignore
      }
    }, 600);

    return () => {
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
      }
    };
  }, [
    customer,
    lines,
    globalDiscount,
    globalDiscountType,
    issueDate,
    dueDate,
    notes,
    cashInput,
    upiInput,
    sourceDraft,
    priceType,
    isLoading,
  ]);

  // ─── Clear draft helper ──────────────────────────────────────────────────

  const clearDraft = () => {
    localStorage.removeItem(DRAFT_KEY);

    setCustomer({
      id: null,
      name: "",
      phone: "",
      billing_address: "",
    });

    setCustomerErrors({});
    setLines([newLineItem()]);
    setGlobalDiscount(0);
    setGlobalDiscountType("percent");
    setIssueDate(localDateString());

    const d = new Date();
    d.setDate(d.getDate() + 30);

    setDueDate(localDateString(d));
    setNotes("");
    setCashInput("0");
    setUpiInput("0");
    setDraftRestored(false);
    setSourceDraft(null);
    setPriceType("retail");
    setError(null);
  };

  // ─── Close dropdowns on outside click ────────────────────────────────────

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (
        customerRef.current &&
        !customerRef.current.contains(e.target as Node)
      ) {
        setShowCustomerDropdown(false);
      }

      if (
        productRef.current &&
        !productRef.current.contains(e.target as Node)
      ) {
        setShowProductDropdown(false);
      }
    }

    document.addEventListener("mousedown", handleClick);

    return () => {
      document.removeEventListener("mousedown", handleClick);
    };
  }, []);

  // ─── Computed totals & Stage 6 Payment Logic ─────────────────────────────

  // The overall discount is spread across lines. Amounts are rounded to paise
  // per line; the server recomputes them identically in create_invoice().
  // GST: CGST + SGST within the shop's state, IGST when the customer's state
  // is set and differs. Mirrors create_invoice() on the server.
  const supplyType = supplyTypeFor(shopState, customer.state);

  // Lines that will be saved (blank rows are left out). A ₹ overall
  // discount is split across exactly these lines, as the server does.
  const billableLines = lines.filter((l) => l.description.trim());
  const overallDiscount = { type: globalDiscountType, value: globalDiscount };
  // The selling price includes GST: GST is taken out of each line's amount
  const billablePriced = priceLines(billableLines, overallDiscount, supplyType, NEW_INVOICES_INCLUDE_GST, true);
  const pricedById = new Map(billableLines.map((l, i) => [l.id, billablePriced[i]]));

  const pricedLines: BillLineItem[] = lines.map((l) => {
    const amounts =
      pricedById.get(l.id) ??
      computeLineAmounts(l, globalDiscountType === "percent" ? globalDiscount : 0, supplyType, undefined, NEW_INVOICES_INCLUDE_GST);
    return {
      ...l,
      discount_amount: amounts.discount_amount,
      tax_amount: amounts.tax_amount,
      total_amount: amounts.total_amount,
    };
  });

  const totals = computeInvoiceTotals(billablePriced);
  // Bill value after item discounts: the most a ₹ overall discount can be
  const netBeforeOverall = round2(billableLines.reduce((sum, l) => sum + lineNet(l), 0));

  const subtotal = totals.subtotal;
  const globalDiscountAmt = totals.discount_amount;
  const grandTotal = totals.total_amount;

  const taxableAmount = totals.taxable_amount;
  const gstAmount = totals.tax_amount;
  const gstSplit = splitGst(gstAmount, supplyType);

  const parsedCash = parseFloat(cashInput);
  const parsedUpi = parseFloat(upiInput);
  const isPaidNegative =
    (Number.isFinite(parsedCash) && parsedCash < 0) ||
    (Number.isFinite(parsedUpi) && parsedUpi < 0);
  const cashAmount = round2(clampNumber(parsedCash, 0));
  const upiAmount = round2(clampNumber(parsedUpi, 0));
  const paidAmount = round2(cashAmount + upiAmount);

  const isPaidExceedingTotal = toPaise(paidAmount) > toPaise(grandTotal);

  const balanceAmount = round2(Math.max(0, grandTotal - paidAmount));

  const computedStatus = computePaymentStatus(grandTotal, paidAmount);

  // ─── Customer handlers ──────────────────────────────────────────────────

  // Saved retailers matching what is typed in Retailer Name (or Phone Number)
  const typedName = customer.name.trim().toLowerCase();
  const typedPhone = normalizePhone(customer.phone);
  const filteredCustomers = customer.id
    ? []
    : customers
        .filter(
          (c) =>
            isRetailCustomer(c) &&
            ((typedName !== "" && c.name.toLowerCase().includes(typedName)) ||
              (typedPhone.length >= 3 && normalizePhone(c.phone).includes(typedPhone)))
        )
        .slice(0, 50);

  // Wholesale bills: saved Wholesale customers only, searched by name or phone
  const wholesaleSearch = customer.name.trim().toLowerCase();
  const wholesaleSearchDigits = normalizePhone(customer.name);
  const wholesaleChoices = customers
    .filter(
      (c) =>
        isWholesaleCustomer(c) &&
        (wholesaleSearch === "" ||
          c.name.toLowerCase().includes(wholesaleSearch) ||
          (wholesaleSearchDigits.length >= 3 && normalizePhone(c.phone).includes(wholesaleSearchDigits)) ||
          (c.phone || "").includes(customer.name.trim()))
    )
    .slice(0, 50);

  // Phone the picked retailer already has on record ("" when none yet)
  const savedPhoneOfPicked = customer.id
    ? (customers.find((c) => c.id === customer.id)?.phone || "").trim()
    : "";

  const selectExistingCustomer = (c: Customer) => {
    setCustomer((prev) => ({
      id: c.id,
      name: c.name,
      // Retail: keep a phone typed before picking when the record has none
      phone: c.phone || (priceType === "retail" ? prev.phone : "") || "",
      billing_address: c.billing_address || "",
      state: c.state || stateFromGstin(c.gstin) || "",
    }));

    setShowCustomerDropdown(false);
    setCustomerErrors({});
  };


  const clearCustomer = () => {
    setCustomer({
      id: null,
      name: "",
      phone: "",
      billing_address: "",
    });

    setCustomerErrors({});
    setShowCustomerDropdown(false);
  };

  // ─── Line item handlers ─────────────────────────────────────────────────

  const addProduct = (product: Product) => {
    if (productPrice(product, priceType) === null) {
      setError(
        `"${product.name}" has no wholesale price yet. Add it under Products → Edit, or make this a Retail bill.`
      );
      setProductSearch("");
      setShowProductDropdown(false);
      return;
    }
    const existing = lines.findIndex(
      (l) => l.product_id === product.id
    );

    if (existing >= 0) {
      updateLine(
        lines[existing].id,
        "quantity",
        lines[existing].quantity + 1
      );
    } else {
      setLines((prev) => [
        ...prev,
        newLineItem(product, priceType),
      ]);
    }

    setProductSearch("");
    setShowProductDropdown(false);
  };

  const addEmptyLine = () =>
    setLines((prev) => [
      ...prev,
      newLineItem(),
    ]);

  // Make the whole bill Retail or Wholesale: product lines take that price
  // (a price typed by hand on a product line is replaced)
  const switchPriceType = (type: PriceType) => {
    if (type === priceType) return;
    const missing = lines
      .filter((l) => l.product && productPrice(l.product, type) === null)
      .map((l) => l.description.trim() || l.product?.name || "item");
    if (missing.length > 0) {
      setError(
        `No wholesale price yet for: ${missing.join(", ")}. Add it under Products → Edit, or remove ${missing.length > 1 ? "those items" : "that item"} first.`
      );
      return;
    }
    setLines((prev) =>
      prev.map((l) =>
        l.product ? computeLine({ ...l, unit_price: productPrice(l.product, type) ?? l.unit_price }) : l
      )
    );
    // Retail and Wholesale customers are kept apart: a customer picked for
    // the other kind of bill is let go (a typed retailer name stays)
    if (customer.id) {
      const picked = customers.find((c) => c.id === customer.id);
      const fits = type === "wholesale" ? isWholesaleCustomer(picked) : isRetailCustomer(picked);
      if (!fits) {
        setCustomer((prev) => ({
          id: null,
          name: type === "retail" ? prev.name : "",
          phone: type === "retail" ? prev.phone : "",
          billing_address: "",
        }));
      }
    }
    setCustomerErrors({});
    setPriceType(type);
    setError(null);
  };

  const removeLine = (id: string) => {
    setLines((prev) =>
      prev.filter((l) => l.id !== id)
    );
  };

  const updateLine = useCallback(
    (
      id: string,
      field: keyof BillLineItem,
      value: number | string
    ) => {
      setLines((prev) =>
        prev.map((l) => {
          if (l.id !== id) return l;

          const updated = {
            ...l,
            [field]: value,
          };

          return computeLine(updated);
        })
      );
    },
    []
  );

  // Switch a line between % and ₹, keeping the same discount in rupees
  const setLineDiscountType = useCallback((id: string, type: DiscountType) => {
    setLines((prev) =>
      prev.map((l) => {
        if (l.id !== id || l.discount_type === type) return l;
        const gross = round2(l.quantity * l.unit_price);
        const off = computeLineAmounts(l).discount_amount;
        return computeLine(
          type === "amount"
            ? { ...l, discount_type: "amount", discount_value: off }
            : {
                ...l,
                discount_type: "percent",
                discount_percentage: gross > 0 ? clampNumber(round2((off / gross) * 100), 0, 100) : 0,
              }
        );
      })
    );
  }, []);

  const searchLower =
    productSearch.trim().toLowerCase();

  const filteredProducts =
    searchLower.length >= 2
      ? products.filter((p) =>
          matchesProductSearch(p, searchLower)
        )
      : [];

  // ─── STAGE 7: CONFIRM INVOICE & STOCK MANAGEMENT ─────────────────────────

  const handleSave = async (
    overrideStatus?: "draft"
  ) => {
    if (isSaving) return;

    const isWholesale = priceType === "wholesale";
    // A wholesale bill needs a customer already saved under Customers
    const savedWholesaleCustomer =
      isWholesale && customer.id
        ? customers.some((c) => c.id === customer.id && isWholesaleCustomer(c))
        : false;

    // ── Retailer details: name required, phone optional (10 digits) ──
    const nameProblem = isWholesale
      ? savedWholesaleCustomer
        ? null
        : customer.id
          ? customers.some((c) => c.id === customer.id && isRetailCustomer(c))
            ? `"${customer.name.trim()}" is a Retail customer. Pick a saved Wholesale customer for this wholesale bill.`
            : "This customer is no longer in Customers. Pick a saved customer for this wholesale bill."
          : !customer.name.trim()
            ? "Pick a saved customer for this wholesale bill."
            : customers.some((c) => isWholesaleCustomer(c) && sameRetailerName(c.name, customer.name))
              ? `Pick "${customer.name.trim()}" from the list to make this wholesale bill.`
              : customers.some((c) => isRetailCustomer(c) && sameRetailerName(c.name, customer.name))
                ? `"${customer.name.trim()}" is a Retail customer. Wholesale bills are only for Wholesale customers: add them in Customers first, then pick them here.`
                : `"${customer.name.trim()}" isn't in Customers. Wholesale bills are only for saved customers: add them in Customers first, then pick them here.`
      : retailerNameError(customer.name) ??
      // Walk-in sales were removed: every bill needs a real customer
      (!customer.id && isWalkInCustomer(customer)
        ? `Enter the retailer's own name (not "${WALK_IN_NAME}").`
        : null) ??
      (!customer.id &&
      ambiguousSavedRetailer(
        customers.filter(isRetailCustomer),
        customer.name,
        customer.phone
      )
        ? `More than one saved retailer is called "${customer.name.trim()}". Pick the right one from the list.`
        : null);
    // A picked retailer's phone on record isn't checked again
    const phoneProblem =
      isWholesale || (customer.id && savedPhoneOfPicked) ? null : phoneError(customer.phone);

    if (nameProblem || phoneProblem) {
      setCustomerErrors({
        name: nameProblem ?? undefined,
        phone: phoneProblem ?? undefined,
      });
      setError(nameProblem ?? phoneProblem);
      setSuccessMessage(null);
      const field = nameProblem ? retailerNameRef.current : retailerPhoneRef.current;
      field?.focus();
      field?.scrollIntoView?.({ block: "center", behavior: "smooth" });
      return;
    }
    setCustomerErrors({});

    const retailerName = customer.name.trim().replace(/\s+/g, " ");
    const retailerPhone = normalizePhone(customer.phone);

    const validLines = lines.filter(
      (l) => l.description.trim()
    );

    if (validLines.length === 0) {
      setError(
        "Please add at least one valid item to the bill."
      );
      return;
    }

    const hasInvalidLine = validLines.some(
      (l) =>
        !(Number(l.quantity) > 0) ||
        !(Number(l.unit_price) >= 0) ||
        !(l.discount_percentage >= 0 && l.discount_percentage <= 100)
    );

    if (hasInvalidLine) {
      setError(
        "Quantity must be greater than 0, prices cannot be negative, and discount must be between 0 and 100%."
      );
      return;
    }

    const tooMuchOff = validLines.find(
      (l) =>
        l.discount_type === "amount" &&
        toPaise(l.discount_value) > toPaise(round2(Number(l.quantity) * Number(l.unit_price)))
    );
    if (tooMuchOff) {
      setError(
        `The ₹ discount on "${tooMuchOff.description.trim()}" (${formatCurrency(tooMuchOff.discount_value)}) is more than the line amount (${formatCurrency(round2(Number(tooMuchOff.quantity) * Number(tooMuchOff.unit_price)))}).`
      );
      return;
    }

    if (globalDiscountType === "percent" && !(globalDiscount >= 0 && globalDiscount <= 100)) {
      setError("Overall discount must be between 0 and 100%.");
      return;
    }
    if (globalDiscountType === "amount" && !(globalDiscount >= 0)) {
      setError("Overall discount cannot be negative.");
      return;
    }
    if (globalDiscountType === "amount" && toPaise(globalDiscount) > toPaise(netBeforeOverall)) {
      setError(
        `Overall discount (${formatCurrency(globalDiscount)}) cannot be more than the bill amount after item discounts (${formatCurrency(netBeforeOverall)}).`
      );
      return;
    }

    if (isPaidNegative) {
      setError("Paid amount cannot be negative.");
      return;
    }

    const isDraft = overrideStatus === "draft";

    if (isDraft && paidAmount > 0) {
      setError(
        "A draft cannot include a payment. Set Paid Amount to 0 or confirm the invoice."
      );
      return;
    }

    if (grandTotal < 0) {
      setError("Grand Total cannot be negative.");
      return;
    }

    if (isPaidExceedingTotal) {
      setError(
        `Paid Amount (${formatCurrency(
          paidAmount
        )}) cannot exceed Total Amount (${formatCurrency(
          grandTotal
        )}).`
      );
      return;
    }

    setIsSaving(true);
    setError(null);
    setSuccessMessage(null);

    try {
      const {
        data: { user },
      } = await db.auth.getUser();

      if (!user) {
        throw new Error(
          "Your database session has expired. Please log out and log in again."
        );
      }

      // ── 3. CREATE / GET CUSTOMER ────────────────────────────────────────

      let customerId = customer.id;

      // A typed name that is already a saved retailer uses that record
      // instead of adding the same shop twice
      if (!customerId && !isWholesale) {
        const existing = matchSavedRetailer(
          customers.filter(isRetailCustomer),
          retailerName,
          retailerPhone
        );
        if (existing) {
          customerId = existing.id;
          const existingId = existing.id;
          setCustomer((c) => ({
            ...c,
            id: existingId,
            name: existing.name,
            phone: existing.phone || retailerPhone,
            billing_address: existing.billing_address || "",
            state: existing.state || stateFromGstin(existing.gstin) || "",
          }));
        }
      }

      // Phone typed for a saved retailer who has none on record yet
      if (customerId && retailerPhone && !isWholesale) {
        const rec = customers.find((c) => c.id === customerId);
        if (rec && !(rec.phone || "").trim()) {
          const { error: phoneErr } = await db
            .from("customers")
            .update({ phone: retailerPhone })
            .eq("id", customerId);
          if (phoneErr) {
            throw new Error(
              "Error saving the phone number: " + phoneErr.message
            );
          }
          const recId = customerId;
          setCustomers((list) =>
            list.map((c) => (c.id === recId ? { ...c, phone: retailerPhone } : c))
          );
        }
      }

      if (!customerId && isWholesale) {
        throw new Error("Pick a saved customer for this wholesale bill.");
      }

      if (!customerId) {
        const {
          data: rawNewCust,
          error: custErr,
        } = await db
          .from("customers")
          .insert([
            {
              name: retailerName,
              phone: retailerPhone || null,
              billing_address:
                customer.billing_address || null,
              // State isn't asked on the bill; set it under Customers (GST split)
              state: null,
              country: "India",
              // Saved under Customers → Retail Customers
              customer_kind: "retail",
            },
          ])
          .select()
          .single();

        let newCust =
          rawNewCust as CustomerInsertData | null;

        if (custErr && isDuplicateError(custErr as { code?: string; message?: string })) {
          // The same retailer was saved a moment ago (another tab or a
          // double click): use that record instead of a second one
          const { data: again } = await db
            .from("customers")
            .select("*")
            .eq("is_active", true)
            .eq("customer_kind", "retail");
          const same = matchSavedRetailer(
            ((again ?? []) as Customer[]).filter(isRetailCustomer),
            retailerName,
            retailerPhone
          );
          if (same) {
            newCust = same as unknown as CustomerInsertData;
            const fresh = same;
            setCustomers((list) =>
              list.some((c) => c.id === fresh.id) ? list : [...list, fresh]
            );
          }
        }

        if (custErr && !newCust?.id) {
          throw new Error(
            "Error creating customer: " +
              custErr.message
          );
        }

        if (!newCust?.id) {
          throw new Error(
            "Customer record was not created."
          );
        }

        customerId = newCust.id;

        // Remember the new customer so a retry after a failed save doesn't
        // create a duplicate customer record
        const createdId = newCust.id;
        setCustomer((c) => ({ ...c, id: createdId }));
        const createdRow = newCust as unknown as Customer;
        setCustomers((list) =>
          list.some((c) => c.id === createdId) ? list : [...list, createdRow]
        );
      }

      if (!customerId) {
        throw new Error(
          "Customer record missing."
        );
      }

      // ── 4. CREATE INVOICE ATOMICALLY ────────────────────────────────────
      // create_invoice() recomputes all amounts, checks and deducts stock
      // under row locks, assigns the next sequential invoice number and
      // records the initial payment — all in one transaction. There is no
      // client-side fallback: a partial save is worse than a failed one.

      const itemsPayload = validLines.map((l) => ({
        product_id: l.product_id || null,
        description: l.description.trim(),
        quantity: l.quantity,
        unit_price: l.unit_price,
        discount_type: l.discount_type,
        discount_percentage: l.discount_type === "percent" ? l.discount_percentage : 0,
        discount_amount: l.discount_type === "amount" ? round2(l.discount_value) : 0,
        // Only used for custom lines; product lines use the product's GST
        tax_rate: l.tax_rate,
      }));

      // A bill made from a saved draft goes through create_invoice_from_draft, which locks the
      // draft, makes the bill and cancels the draft in one step, so the draft can't become two bills.
      const { data: rpcRes, error: rpcErr } = await db.rpc(
        sourceDraft ? "create_invoice_from_draft" : "create_invoice",
        {
          ...(sourceDraft ? { p_draft_id: sourceDraft.id } : {}),
          p_customer_id: customerId,
          p_is_draft: isDraft,
          p_issue_date: issueDate,
          p_due_date: dueDate,
          p_overall_discount_type: globalDiscountType,
          p_overall_discount_value: globalDiscount,
          p_notes: notes || null,
          p_items: itemsPayload,
          // One payment row per method, e.g. ₹200 UPI + ₹300 Cash
          p_price_type: priceType,
          p_payments: isDraft
            ? []
            : [
                { method: "cash", amount: cashAmount },
                { method: "upi", amount: upiAmount },
              ].filter((p) => p.amount > 0),
        }
      );

      if (rpcErr) {
        const rpcError = rpcErr as { code?: string; message?: string };
        throw new Error(
          rpcError.code === "PGRST202"
            ? "The database is missing the discount-aware create_invoice function. Run supabase/migrations/20261215000000_fixed_discounts.sql first."
            : rpcError.message || "Error creating invoice."
        );
      }

      const created = rpcRes as {
        invoice_number?: string;
      } | null;

      if (!created?.invoice_number) {
        throw new Error("Invoice was not created.");
      }

      localStorage.removeItem(DRAFT_KEY);

      // The draft this bill came from was cancelled in the same step
      const draftNote = sourceDraft ? ` Draft #${sourceDraft.invoice_number} was replaced.` : "";

      setSuccessMessage(
        `Invoice #${created.invoice_number} ${
          isDraft ? "saved as draft" : "confirmed & created successfully"
        }!${draftNote}`
      );

      setTimeout(() => {
        router.push("/dashboard/invoices");
        router.refresh();
      }, 1500);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "An error occurred while saving the invoice."
      );

      setIsSaving(false);
    }
  };

  // ─── Render ──────────────────────────────────────────────────────────────

  if (isLoading) {
    return (
      <div className="flex justify-center items-center min-h-[60vh]">
        <Loader2 className="w-8 h-8 animate-spin text-indigo-600" />
      </div>
    );
  }

  return (
    <>
      <div className="space-y-6 max-w-7xl mx-auto">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-2xl font-bold text-gray-900 dark:text-white">
              New Invoice
            </h2>
            <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
              Invoice number is assigned when saved
            </p>
          </div>

          <div className="flex gap-3">
            {draftRestored && (
              <button
                onClick={clearDraft}
                className="flex items-center gap-2 px-4 py-2 bg-amber-50 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-600 text-amber-700 dark:text-amber-300 text-sm font-medium rounded-lg hover:bg-amber-100 dark:hover:bg-amber-900/50 transition-colors"
              >
                <X className="w-4 h-4" />
                Clear Draft
              </button>
            )}

            <button
              onClick={() => {
                if (
                  !customer.name.trim() ||
                  lines.every(
                    (l) => !l.description.trim()
                  )
                ) {
                  setError(
                    "Add a customer and at least one item to preview."
                  );
                  return;
                }

                if (isPaidExceedingTotal) {
                  setError(
                    `Paid Amount (${formatCurrency(
                      paidAmount
                    )}) cannot exceed Total Amount (${formatCurrency(
                      grandTotal
                    )}).`
                  );
                  return;
                }

                setError(null);
                setShowPreview(true);
              }}
              className="flex items-center gap-2 px-4 py-2 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 text-sm font-medium rounded-lg hover:bg-gray-50 dark:hover:bg-gray-600 transition-colors"
            >
              <Eye className="w-4 h-4" />
              Preview
            </button>

            <button
              onClick={() =>
                handleSave("draft")
              }
              disabled={
                isSaving ||
                isPaidExceedingTotal
              }
              className="flex items-center gap-2 px-4 py-2 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 text-sm font-medium rounded-lg hover:bg-gray-50 dark:hover:bg-gray-600 transition-colors disabled:opacity-50"
            >
              {isSaving ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : null}
              Save Draft
            </button>

            <button
              onClick={() => handleSave()}
              disabled={
                isSaving ||
                isPaidExceedingTotal
              }
              className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 transition-colors disabled:opacity-50"
            >
              {isSaving ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <CheckCircle className="w-4 h-4" />
              )}
              Confirm Invoice
            </button>
          </div>
        </div>

        {sourceDraft && (
          <div className="p-3 bg-indigo-50 dark:bg-indigo-900/20 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-700 rounded-lg text-sm">
            Making a bill from draft #{sourceDraft.invoice_number}. Check the items and payment, then
            confirm. The draft is removed once this bill is saved.
          </div>
        )}

        {draftRestored && (
          <div className="p-3 bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-700 rounded-lg flex items-center justify-between text-sm">
            <span>
              📋 Draft restored — your previous invoice data has been loaded.
            </span>

            <button
              onClick={clearDraft}
              className="ml-4 text-amber-600 dark:text-amber-400 hover:text-amber-800 dark:hover:text-amber-200 font-medium underline"
            >
              Clear Draft
            </button>
          </div>
        )}

        {error && (
          <div className="p-4 bg-red-50 text-red-700 border border-red-200 rounded-lg flex items-center gap-2">
            <AlertCircle className="w-5 h-5 flex-shrink-0" />
            {error}
          </div>
        )}

        {successMessage && (
          <div className="p-4 bg-emerald-50 text-emerald-800 border border-emerald-200 rounded-lg flex items-center gap-2 font-medium">
            <CheckCircle className="w-5 h-5 flex-shrink-0 text-emerald-600" />
            {successMessage}
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* LEFT */}
          <div className="lg:col-span-2 space-y-6">
            {/* Customer Section */}
            <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-5">
              <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300 uppercase tracking-wider">
                  {priceType === "wholesale" ? "Customer" : "Customer / Retailer"}
                </h3>
                <div className="flex items-center gap-2" data-price-type={priceType}>
                  <span className="text-xs font-medium text-gray-500 dark:text-gray-400">Bill type</span>
                  <div role="radiogroup" aria-label="Bill type" className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden text-sm font-medium">
                    {(["retail", "wholesale"] as PriceType[]).map((t) => (
                      <button
                        key={t}
                        type="button"
                        role="radio"
                        aria-checked={priceType === t}
                        onClick={() => switchPriceType(t)}
                        className={cn(
                          "px-3 py-1.5 transition-colors",
                          priceType === t
                            ? t === "wholesale"
                              ? "bg-amber-500 text-white"
                              : "bg-indigo-600 text-white"
                            : "bg-white dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-600"
                        )}
                        title={t === "wholesale" ? "Use each product's wholesale price" : "Use each product's retail price"}
                      >
                        {PRICE_TYPE_LABEL[t]}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {priceType === "wholesale" ? (
                <div className="space-y-3" data-wholesale-customer>
                  {customer.id ? (
                    <>
                      <div className="flex items-center justify-between">
                        <span className="text-sm font-medium text-gray-900 dark:text-white">
                          {customer.name}
                        </span>
                        <button
                          type="button"
                          onClick={clearCustomer}
                          className="text-gray-400 hover:text-red-500"
                          title="Choose another customer"
                          aria-label="Choose another customer"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {[
                          ["Name", customer.name],
                          ["Phone", customer.phone || "No phone"],
                        ].map(([label, value]) => (
                          <div key={label}>
                            <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
                              {label}
                            </label>
                            <input
                              value={value}
                              readOnly
                              className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white"
                            />
                          </div>
                        ))}
                        <div className="sm:col-span-2">
                          <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
                            Address
                          </label>
                          <input
                            value={customer.billing_address}
                            readOnly
                            placeholder="No address saved"
                            className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white"
                          />
                        </div>
                      </div>
                    </>
                  ) : (
                    <div ref={customerRef} className="relative">
                      <label
                        htmlFor="wholesale-customer"
                        className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1"
                      >
                        Customer <span className="text-red-500">*</span>
                      </label>
                      <div className="relative">
                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                        <input
                          id="wholesale-customer"
                          ref={retailerNameRef}
                          value={customer.name}
                          onChange={(e) => {
                            const name = e.target.value;
                            setCustomer((c) => ({ ...c, name }));
                            setShowCustomerDropdown(true);
                            if (customerErrors.name) {
                              setCustomerErrors((er) => ({ ...er, name: undefined }));
                            }
                          }}
                          onFocus={() => setShowCustomerDropdown(true)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") setShowCustomerDropdown(false);
                          }}
                          aria-required="true"
                          aria-invalid={!!customerErrors.name}
                          aria-describedby={customerErrors.name ? "wholesale-customer-error" : "wholesale-customer-hint"}
                          autoComplete="off"
                          className={cn(
                            "w-full pl-9 pr-4 py-2 border rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2",
                            customerErrors.name
                              ? "border-red-500 focus:ring-red-500"
                              : "border-gray-300 dark:border-gray-600 focus:ring-indigo-500"
                          )}
                          placeholder="Search saved customer by name or phone..."
                        />
                      </div>

                      {customerErrors.name ? (
                        <p id="wholesale-customer-error" role="alert" className="mt-1 text-xs text-red-600">
                          {customerErrors.name}
                        </p>
                      ) : (
                        <p id="wholesale-customer-hint" className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                          Wholesale bills are only for customers already added in{" "}
                          <Link href="/dashboard/customers" className="text-indigo-600 dark:text-indigo-400 underline">
                            Customers
                          </Link>
                          .
                        </p>
                      )}

                      {showCustomerDropdown && (
                        <div className="absolute top-full left-0 right-0 mt-1 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg shadow-lg z-20 max-h-60 overflow-y-auto">
                          {wholesaleChoices.length > 0 ? (
                            wholesaleChoices.map((c) => (
                              <button
                                key={c.id}
                                type="button"
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => selectExistingCustomer(c)}
                                className="w-full text-left px-4 py-3 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
                              >
                                <p className="text-sm font-medium text-gray-900 dark:text-white">{c.name}</p>
                                <p className="text-xs text-gray-500 dark:text-gray-400">{c.phone || "No phone"}</p>
                              </button>
                            ))
                          ) : (
                            <div className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">
                              No saved customers found. Add the customer in Customers first.
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ) : (
              <div className="space-y-3" data-retailer-details>
                {customer.id && (
                  <div className="flex items-center justify-between gap-2 rounded-lg bg-indigo-50 dark:bg-indigo-900/20 px-3 py-2">
                    <span className="text-sm text-indigo-800 dark:text-indigo-200">
                      Saved retailer: <span className="font-medium">{customer.name}</span>
                    </span>
                    <button
                      type="button"
                      onClick={clearCustomer}
                      className="inline-flex items-center gap-1 text-xs font-medium text-gray-500 hover:text-red-600"
                      title="Choose another retailer"
                    >
                      <X className="w-4 h-4" />
                      Change
                    </button>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div ref={customerRef} className="relative">
                    <label
                      htmlFor="retailer-name"
                      className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1"
                    >
                      Retailer Name <span className="text-red-500">*</span>
                    </label>

                    <div className="relative">
                      {!customer.id && (
                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                      )}
                      <input
                        id="retailer-name"
                        ref={retailerNameRef}
                        value={customer.name}
                        onChange={(e) => {
                          const name = e.target.value;
                          setCustomer((c) => ({ ...c, name }));
                          setShowCustomerDropdown(true);
                          if (customerErrors.name) {
                            setCustomerErrors((er) => ({ ...er, name: undefined }));
                          }
                        }}
                        onFocus={() => {
                          if (!customer.id) setShowCustomerDropdown(true);
                        }}
                        onBlur={() => {
                          // Tidy spaces once the field is left
                          if (!customer.id) {
                            setCustomer((c) => ({ ...c, name: c.name.trim().replace(/\s+/g, " ") }));
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") setShowCustomerDropdown(false);
                        }}
                        readOnly={!!customer.id}
                        required
                        aria-required="true"
                        aria-invalid={!!customerErrors.name}
                        aria-describedby={customerErrors.name ? "retailer-name-error" : undefined}
                        maxLength={RETAILER_NAME_MAX}
                        autoComplete="off"
                        className={cn(
                          "w-full py-2 text-sm border rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2",
                          customer.id ? "px-3" : "pl-9 pr-3",
                          customerErrors.name
                            ? "border-red-500 focus:ring-red-500"
                            : "border-gray-300 dark:border-gray-600 focus:ring-indigo-500"
                        )}
                        placeholder="Type or search retailer name"
                      />
                    </div>

                    {customerErrors.name && (
                      <p id="retailer-name-error" role="alert" className="mt-1 text-xs text-red-600">
                        {customerErrors.name}
                      </p>
                    )}

                    {showCustomerDropdown && !customer.id && filteredCustomers.length > 0 && (
                      <div className="absolute top-full left-0 right-0 mt-1 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg shadow-lg z-20 max-h-60 overflow-y-auto">
                        <p className="px-4 pt-2 pb-1 text-[11px] font-medium uppercase tracking-wider text-gray-400">
                          Saved Retail Customers
                        </p>
                        {filteredCustomers.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => selectExistingCustomer(c)}
                            className="w-full text-left px-4 py-2.5 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
                          >
                            <p className="text-sm font-medium text-gray-900 dark:text-white">
                              {c.name}
                            </p>
                            <p className="text-xs text-gray-500 dark:text-gray-400">
                              {c.phone || "No phone"}
                            </p>
                          </button>
                        ))}
                        <p className="border-t border-gray-200 dark:border-gray-700 px-4 py-2 text-xs text-gray-500 dark:text-gray-400">
                          Not in the list? Keep typing: a new retailer is saved to Retail Customers when you save.
                        </p>
                      </div>
                    )}
                  </div>

                  <div>
                    <label
                      htmlFor="retailer-phone"
                      className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1"
                    >
                      Phone Number <span className="font-normal text-gray-400">(optional)</span>
                    </label>

                    <input
                      id="retailer-phone"
                      ref={retailerPhoneRef}
                      type="tel"
                      inputMode="tel"
                      value={customer.phone}
                      onChange={(e) => {
                        const phone = e.target.value;
                        setCustomer((c) => ({ ...c, phone }));
                        if (!customer.id) setShowCustomerDropdown(true);
                        if (customerErrors.phone) {
                          setCustomerErrors((er) => ({ ...er, phone: undefined }));
                        }
                      }}
                      readOnly={!!customer.id && !!savedPhoneOfPicked}
                      aria-invalid={!!customerErrors.phone}
                      aria-describedby={customerErrors.phone ? "retailer-phone-error" : undefined}
                      maxLength={16}
                      autoComplete="off"
                      className={cn(
                        "w-full px-3 py-2 text-sm border rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2",
                        customerErrors.phone
                          ? "border-red-500 focus:ring-red-500"
                          : "border-gray-300 dark:border-gray-600 focus:ring-indigo-500"
                      )}
                      placeholder="10-digit mobile number"
                    />

                    {customerErrors.phone ? (
                      <p id="retailer-phone-error" role="alert" className="mt-1 text-xs text-red-600">
                        {customerErrors.phone}
                      </p>
                    ) : customer.id && !savedPhoneOfPicked ? (
                      <p className="mt-1 text-xs text-gray-400">
                        No phone saved for this retailer yet. One typed here is added to their record.
                      </p>
                    ) : null}
                  </div>

                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
                      Address <span className="font-normal text-gray-400">(optional)</span>
                    </label>

                    <input
                      value={customer.billing_address}
                      onChange={(e) =>
                        setCustomer((c) => ({
                          ...c,
                          billing_address: e.target.value,
                        }))
                      }
                      className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      placeholder="Billing address"
                      readOnly={!!customer.id}
                    />
                  </div>

                </div>
              </div>
              )}
            </div>

            {/* Line Items */}
            <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-5">
              <div className="flex items-center justify-between mb-4">
                <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300 uppercase tracking-wider">
                  Items
                </h3>
              </div>

              {/* Product Search */}
              <div
                ref={productRef}
                className="relative mb-4"
              >
                <div className="relative">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />

                  <input
                    value={productSearch}
                    onChange={(e) => {
                      setProductSearch(
                        e.target.value
                      );
                      setShowProductDropdown(
                        true
                      );
                    }}
                    onFocus={() =>
                      setShowProductDropdown(
                        true
                      )}
                    onKeyDown={(e) => {
                      // Barcode scanners type the code and press Enter:
                      // add the product with that barcode or SKU (or the only match)
                      if (e.key !== "Enter") return;
                      e.preventDefault();
                      const scanned = productForCode(products, productSearch);
                      if (scanned) addProduct(scanned);
                    }}
                    className="w-full pl-9 pr-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    placeholder="Scan a barcode, or search products by name or SKU..."
                    aria-label="Scan a barcode or search products"
                  />
                </div>

                {showProductDropdown &&
                  productSearch.trim().length >=
                    2 && (
                    <div className="absolute top-full left-0 right-0 mt-1 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg shadow-lg z-20 max-h-64 overflow-y-auto">
                      {filteredProducts.length >
                      0 ? (
                        filteredProducts.map(
                          (p) => (
                            <button
                              key={p.id}
                              onClick={() =>
                                addProduct(p)
                              }
                              className="w-full text-left px-4 py-3 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
                            >
                              <div className="flex justify-between">
                                <div>
                                  <p className="text-sm font-medium text-gray-900 dark:text-white">
                                    {p.name}
                                  </p>

                                  <p className="text-xs text-gray-500 dark:text-gray-400">
                                    SKU:{" "}
                                    {p.sku} •
                                    Stock:{" "}
                                    <span
                                      className={cn(
                                        p.stock_quantity <=
                                          p.min_stock_level
                                          ? "text-red-500 font-bold"
                                          : ""
                                      )}
                                    >
                                      {
                                        p.stock_quantity
                                      }{" "}
                                      {
                                        p.unit_of_measure
                                      }
                                    </span>
                                  </p>
                                </div>

                                <div className="text-right">
                                  <p className="text-sm font-medium text-gray-900 dark:text-white">
                                    {productPrice(p, priceType) === null
                                      ? "No wholesale price"
                                      : formatCurrency(productPrice(p, priceType) ?? 0)}
                                  </p>
                                </div>
                              </div>
                            </button>
                          )
                        )
                      ) : (
                        <div className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">
                          No products found
                        </div>
                      )}
                    </div>
                  )}
              </div>

              {/* Line Items Table */}
              <div className="overflow-x-auto">
                <table className="min-w-full">
                  <thead>
                    <tr className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                      <th className="pb-2 text-left">
                        Description
                      </th>
                      <th className="pb-2 text-right w-20">
                        Qty
                      </th>
                      <th className="pb-2 text-right w-28">
                        Price
                      </th>
                      <th className="pb-2 text-right w-28">
                        Disc (% / ₹)
                      </th>
                      <th className="pb-2 text-right w-20">
                        GST
                      </th>
                      <th className="pb-2 text-right w-28">
                        Total
                      </th>
                      <th className="pb-2 w-8"></th>
                    </tr>
                  </thead>

                  <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                    {pricedLines.map((line) => (
                      <tr key={line.id}>
                        <td className="py-2 pr-2">
                          <input
                            value={
                              line.description
                            }
                            onChange={(e) =>
                              updateLine(
                                line.id,
                                "description",
                                e.target.value
                              )
                            }
                            className="w-full px-2 py-1.5 text-sm border border-gray-200 dark:border-gray-600 rounded dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-1 focus:ring-indigo-500"
                            placeholder="Item description"
                          />
                        </td>

                        <td className="py-2 px-1">
                          <input
                            type="number"
                            min="0.01"
                            step="0.01"
                            value={
                              line.quantity
                            }
                            onChange={(e) =>
                              updateLine(
                                line.id,
                                "quantity",
                                parseFloat(
                                  e.target.value
                                ) || 0
                              )
                            }
                            className="w-full px-2 py-1.5 text-sm text-right border border-gray-200 dark:border-gray-600 rounded dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-1 focus:ring-indigo-500"
                          />
                        </td>

                        <td className="py-2 px-1">
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={
                              line.unit_price
                            }
                            onChange={(e) =>
                              updateLine(
                                line.id,
                                "unit_price",
                                parseFloat(
                                  e.target.value
                                ) || 0
                              )
                            }
                            className={cn(
                              "w-full px-2 py-1.5 text-sm text-right border rounded dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-1 focus:ring-indigo-500",
                              line.product &&
                                Number(line.unit_price) !== Number(productPrice(line.product, priceType) ?? line.product.unit_price)
                                ? "border-amber-400 bg-amber-50 dark:border-amber-500"
                                : "border-gray-200 dark:border-gray-600"
                            )}
                          />
                          {/* A changed price is allowed (bargaining, offers) but made visible */}
                          {line.product &&
                            Number(line.unit_price) !== Number(productPrice(line.product, priceType) ?? line.product.unit_price) && (
                              <button
                                type="button"
                                onClick={() =>
                                  updateLine(line.id, "unit_price", Number(productPrice(line.product, priceType) ?? line.product?.unit_price ?? 0))
                                }
                                className="mt-0.5 block w-full text-right text-[10px] text-amber-700 dark:text-amber-400 hover:underline"
                                title="Reset to the product's price"
                              >
                                {PRICE_TYPE_LABEL[priceType]} {formatCurrency(Number(productPrice(line.product, priceType) ?? line.product.unit_price))} ↺
                              </button>
                            )}
                          {/* Selling below cost is allowed but shown, so it isn't missed */}
                          {line.product &&
                            Number(line.product.cost_price) > 0 &&
                            Number(line.quantity) > 0 &&
                            (Number(line.quantity) * Number(line.unit_price) - Number(line.discount_amount || 0)) / Number(line.quantity) <
                              Number(line.product.cost_price) && (
                              <span
                                className="mt-0.5 block text-right text-[10px] text-red-600 dark:text-red-400"
                                data-testid="below-cost"
                              >
                                Below cost {formatCurrency(Number(line.product.cost_price))}
                              </span>
                            )}
                        </td>

                        <td className="py-2 px-1">
                          <DiscountInput
                            type={line.discount_type}
                            value={
                              line.discount_type === "amount"
                                ? line.discount_value
                                : line.discount_percentage
                            }
                            invalid={
                              line.discount_type === "amount" &&
                              toPaise(line.discount_value) >
                                toPaise(round2(line.quantity * line.unit_price))
                            }
                            onValueChange={(v) =>
                              updateLine(
                                line.id,
                                line.discount_type === "amount"
                                  ? "discount_value"
                                  : "discount_percentage",
                                parseFloat(v) || 0
                              )
                            }
                            onTypeChange={(t) => setLineDiscountType(line.id, t)}
                            ariaLabel={`Discount for ${line.description || "item"}`}
                          />
                          {line.discount_amount > 0 && (
                            <span className="mt-0.5 block text-right text-[10px] text-gray-500 dark:text-gray-400">
                              {line.discount_type === "amount"
                                ? `${round2((line.discount_amount / (round2(line.quantity * line.unit_price) || 1)) * 100)}%`
                                : `− ${formatCurrency(line.discount_amount)}`}
                            </span>
                          )}
                        </td>

                        <td className="py-2 px-1 text-right text-sm text-gray-700 dark:text-gray-300 whitespace-nowrap">
                          {line.product ? (
                            line.tax_rate > 0 ? `${line.tax_rate}%` : "No GST"
                          ) : (
                            <GstRateInput
                              value={Number(line.tax_rate)}
                              onChange={(rate) =>
                                updateLine(line.id, "tax_rate", rate)
                              }
                              className="w-full px-1 py-1.5 text-sm border border-gray-200 dark:border-gray-600 rounded dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-1 focus:ring-indigo-500"
                              ariaLabel="GST rate for this custom item"
                            />
                          )}
                        </td>

                        <td className="py-2 pl-1 text-right text-sm font-medium text-gray-900 dark:text-white whitespace-nowrap">
                          {formatCurrency(
                            line.total_amount
                          )}
                        </td>

                        <td className="py-2 pl-2">
                          <button
                            onClick={() =>
                              removeLine(
                                line.id
                              )
                            }
                            className="text-gray-300 hover:text-red-500 dark:text-gray-600 dark:hover:text-red-400 transition-colors"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <button
                onClick={addEmptyLine}
                className="mt-3 flex items-center gap-1 text-sm text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 dark:hover:text-indigo-300 transition-colors"
              >
                <Plus className="w-4 h-4" />
                Add custom line item
              </button>
            </div>

            {/* Invoice dates & notes */}
            <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-5">
              <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300 uppercase tracking-wider mb-4">
                Details
              </h3>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
                    Issue Date
                  </label>

                  <input
                    type="date"
                    value={issueDate}
                    max={localDateString(new Date(), APP_TIME_ZONE)}
                    onChange={(e) =>
                      setIssueDate(
                        e.target.value
                      )
                    }
                    className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
                    Due Date
                  </label>

                  <input
                    type="date"
                    value={dueDate}
                    onChange={(e) =>
                      setDueDate(
                        e.target.value
                      )
                    }
                    className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">
                    Notes
                  </label>

                  <textarea
                    value={notes}
                    onChange={(e) =>
                      setNotes(e.target.value)
                    }
                    rows={2}
                    className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    placeholder="Additional notes for this invoice..."
                  />
                </div>
              </div>
            </div>
          </div>

          {/* RIGHT: Summary */}
          <div className="space-y-4">
            <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-5 sticky top-6">
              <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300 uppercase tracking-wider mb-4">
                Summary
              </h3>

              <div className="space-y-3 text-sm">
                <div className="flex justify-between">
                  <span className="text-gray-500 dark:text-gray-400">
                    Subtotal <span className="text-xs">(prices incl. GST)</span>
                  </span>

                  <span className="text-gray-900 dark:text-white font-medium">
                    {formatCurrency(
                      subtotal
                    )}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-gray-500 dark:text-gray-400 whitespace-nowrap">
                    Overall Discount
                  </span>

                  <DiscountInput
                    type={globalDiscountType}
                    value={globalDiscount}
                    invalid={
                      globalDiscountType === "amount" &&
                      toPaise(globalDiscount) > toPaise(netBeforeOverall)
                    }
                    onValueChange={(v) => {
                      const n = parseFloat(v);
                      setGlobalDiscount(
                        globalDiscountType === "percent"
                          ? clampNumber(n, 0, 100)
                          : clampNumber(n, 0)
                      );
                    }}
                    onTypeChange={(t) => {
                      // Keep the same discount when switching % ⇄ ₹
                      if (t === "amount") {
                        setGlobalDiscount(totals.discount_amount);
                      } else {
                        setGlobalDiscount(
                          netBeforeOverall > 0
                            ? clampNumber(round2((totals.discount_amount / netBeforeOverall) * 100), 0, 100)
                            : 0
                        );
                      }
                      setGlobalDiscountType(t);
                    }}
                    ariaLabel="Overall discount"
                    className="w-32"
                  />
                </div>

                {globalDiscountAmt > 0 && (
                  <div className="flex justify-between text-red-600 dark:text-red-400">
                    <span>
                      Discount
                      {globalDiscountType === "percent" ? ` (${globalDiscount}%)` : ""}
                    </span>

                    <span>
                      -{" "}
                      {formatCurrency(
                        globalDiscountAmt
                      )}
                    </span>
                  </div>
                )}

                {gstAmount > 0 && (
                  <>
                    <div className="flex justify-between">
                      <span className="text-gray-500 dark:text-gray-400">
                        Taxable value (excl. GST)
                      </span>
                      <span className="text-gray-900 dark:text-white font-medium">
                        {formatCurrency(taxableAmount)}
                      </span>
                    </div>
                    {supplyType === "inter" ? (
                      <div className="flex justify-between">
                        <span className="text-gray-500 dark:text-gray-400">IGST</span>
                        <span className="text-gray-900 dark:text-white font-medium">
                          {formatCurrency(gstSplit.igst)}
                        </span>
                      </div>
                    ) : (
                      <>
                        <div className="flex justify-between">
                          <span className="text-gray-500 dark:text-gray-400">CGST</span>
                          <span className="text-gray-900 dark:text-white font-medium">
                            {formatCurrency(gstSplit.cgst)}
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-gray-500 dark:text-gray-400">SGST</span>
                          <span className="text-gray-900 dark:text-white font-medium">
                            {formatCurrency(gstSplit.sgst)}
                          </span>
                        </div>
                      </>
                    )}
                    <div className="flex justify-between">
                      <span className="text-gray-500 dark:text-gray-400">
                        GST included
                      </span>
                      <span className="text-gray-900 dark:text-white font-medium">
                        {formatCurrency(gstAmount)}
                      </span>
                    </div>
                  </>
                )}

                {/* Payment Section */}
                <div className="border-t border-gray-200 dark:border-gray-700 pt-4 mt-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                      Payment Section
                    </span>

                    <span
                      className={cn(
                        "px-2.5 py-0.5 rounded-full text-xs font-bold uppercase tracking-wider",
                        computedStatus ===
                          "paid" &&
                          "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-400",
                        computedStatus ===
                          "partially_paid" &&
                          "bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-400",
                        computedStatus ===
                          "due" &&
                          "bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400"
                      )}
                    >
                      {computedStatus ===
                      "paid"
                        ? "PAID"
                        : computedStatus ===
                            "partially_paid"
                          ? "PARTIALLY PAID"
                          : "DUE"}
                    </span>
                  </div>

                  <div className="flex justify-between items-center bg-gray-50 dark:bg-gray-900/50 p-2.5 rounded-lg border border-gray-200 dark:border-gray-700">
                    <span className="text-sm font-semibold text-gray-700 dark:text-gray-300">
                      Total Amount
                    </span>

                    <span className="text-lg font-bold text-indigo-600 dark:text-indigo-400">
                      {formatCurrency(
                        grandTotal
                      )}
                    </span>
                  </div>

                  <div>
                    <span className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                      Received (₹) — split between Cash and UPI if needed
                    </span>
                    <div className="grid grid-cols-2 gap-2">
                      {([
                        ["Cash", cashInput, setCashInput],
                        ["UPI", upiInput, setUpiInput],
                      ] as const).map(([label, value, setValue]) => (
                        <label key={label} className="block">
                          <span className="block text-xs text-gray-500 dark:text-gray-400 mb-0.5">{label}</span>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            max={grandTotal}
                            name={`paid_${label.toLowerCase()}`}
                            aria-label={`${label} received`}
                            value={value}
                            onChange={(e) => setValue(e.target.value)}
                            onFocus={(e) => e.target.select()}
                            className={cn(
                              "w-full px-3 py-2 text-base font-semibold text-right border rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2",
                              isPaidExceedingTotal
                                ? "border-red-500 focus:ring-red-500 text-red-600"
                                : "border-gray-300 dark:border-gray-600 focus:ring-indigo-500 text-emerald-600 dark:text-emerald-400"
                            )}
                            placeholder="0.00"
                          />
                        </label>
                      ))}
                    </div>

                    <div className="flex justify-between items-center mt-2 text-sm">
                      <span className="text-gray-600 dark:text-gray-400">Paid Amount</span>
                      <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                        {formatCurrency(paidAmount)}
                      </span>
                    </div>

                    {isPaidExceedingTotal && (
                      <p className="text-xs text-red-600 dark:text-red-400 mt-1 font-medium flex items-center gap-1">
                        <AlertCircle className="w-3.5 h-3.5 inline" />
                        Cash + UPI cannot exceed Total Amount (
                        {formatCurrency(
                          grandTotal
                        )}
                        )
                      </p>
                    )}
                  </div>

                  <div className="flex justify-between items-center bg-amber-50 dark:bg-amber-900/20 p-2.5 rounded-lg border border-amber-200 dark:border-amber-800/50">
                    <span className="text-sm font-semibold text-amber-900 dark:text-amber-300">
                      Balance Amount
                    </span>

                    <span className="text-base font-bold text-amber-900 dark:text-amber-300">
                      {formatCurrency(
                        balanceAmount
                      )}
                    </span>
                  </div>
                </div>
              </div>

              <div className="mt-6 space-y-3">
                <button
                  onClick={() => {
                    if (
                      !customer.name.trim() ||
                      lines.every(
                        (l) =>
                          !l.description.trim()
                      )
                    ) {
                      setError(
                        "Add a customer and at least one item to preview."
                      );
                      return;
                    }

                    if (
                      isPaidExceedingTotal
                    ) {
                      setError(
                        `Paid Amount (${formatCurrency(
                          paidAmount
                        )}) cannot exceed Total Amount (${formatCurrency(
                          grandTotal
                        )}).`
                      );
                      return;
                    }

                    setError(null);
                    setShowPreview(true);
                  }}
                  className="w-full flex items-center justify-center gap-2 px-4 py-2 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 text-sm font-medium rounded-lg hover:bg-gray-50 dark:hover:bg-gray-600 transition-colors"
                >
                  <Eye className="w-4 h-4" />
                  Preview Bill
                </button>

                <button
                  onClick={() =>
                    handleSave()
                  }
                  disabled={
                    isSaving ||
                    isPaidExceedingTotal
                  }
                  className="w-full flex items-center justify-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 transition-colors disabled:opacity-50"
                >
                  {isSaving ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <CheckCircle className="w-4 h-4" />
                  )}
                  Confirm &amp; Save Invoice
                </button>
              </div>

              <p className="mt-4 text-xs text-center text-gray-400 dark:text-gray-500">
                {
                  lines.filter(
                    (l) =>
                      l.description.trim()
                  ).length
                }{" "}
                item(s) • Stock decreases ONLY upon confirmed invoice
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Bill Preview Modal */}
      {showPreview && (
        <BillPreview
          invoiceNumber="Assigned on save"
          issueDate={issueDate}
          dueDate={dueDate}
          customer={customer}
          lines={pricedLines.filter(
            (l) => l.description.trim()
          )}
          subtotal={subtotal}
          globalDiscountAmt={
            globalDiscountAmt
          }
          taxableAmount={taxableAmount}
          gstAmount={gstAmount}
          pricesIncludeGst={NEW_INVOICES_INCLUDE_GST}
          priceType={priceType}
          supplyType={supplyType}
          grandTotal={grandTotal}
          paidAmount={paidAmount}
          balanceAmount={balanceAmount}
          paymentStatus={computedStatus}
          notes={notes}
          onClose={() =>
            setShowPreview(false)
          }
          onConfirm={() => {
            setShowPreview(false);
            handleSave();
          }}
          isSaving={isSaving}
        />
      )}
    </>
  );
}