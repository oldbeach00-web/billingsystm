// Checks for the Customer / Retailer details on a new invoice.
// Retailer name is required; phone number is optional but, when given,
// must be a 10-digit number (the same rule as the Customers page).

export const RETAILER_NAME_MIN = 2;
export const RETAILER_NAME_MAX = 100;

/** Why the retailer name can't be saved, or null when it is fine */
export function retailerNameError(name: string | null | undefined): string | null {
  const n = (name ?? "").trim();
  if (!n) return "Enter the retailer name before saving the invoice.";
  if (n.length < RETAILER_NAME_MIN) {
    return `Retailer name must be at least ${RETAILER_NAME_MIN} characters.`;
  }
  if (n.length > RETAILER_NAME_MAX) {
    return `Retailer name must be ${RETAILER_NAME_MAX} characters or fewer.`;
  }
  if (!/[\p{L}\p{N}]/u.test(n)) {
    return "Retailer name must contain letters or numbers.";
  }
  return null;
}

/**
 * Phone as it will be saved: digits only, with spaces, dashes, brackets,
 * a leading +91 / 91 country code or a leading 0 taken off.
 * Returns "" for an empty field.
 */
export function normalizePhone(phone: string | null | undefined): string {
  const raw = (phone ?? "").trim();
  if (!raw) return "";
  let d = raw.replace(/[\s\-().]/g, "");
  if (/^\+91\d{10}$/.test(d)) d = d.slice(3);
  else if (/^91\d{10}$/.test(d)) d = d.slice(2);
  else if (/^0\d{10}$/.test(d)) d = d.slice(1);
  return d;
}

/** Why the phone number can't be saved, or null when it is empty or fine */
export function phoneError(phone: string | null | undefined): string | null {
  const d = normalizePhone(phone);
  if (!d) return null;
  if (!/^\d{10}$/.test(d)) {
    return "Phone number must be 10 digits (or leave it empty).";
  }
  return null;
}

/** Same name, ignoring case and extra spaces */
export function sameRetailerName(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (s: string | null | undefined) => (s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  return norm(a) !== "" && norm(a) === norm(b);
}

type SavedRetailer = { id: string; name: string; phone?: string | null };

/** Saved retailers with that exact name whose phone doesn't rule them out */
function fittingSavedRetailers<T extends SavedRetailer>(saved: T[], name: string, phone: string): T[] {
  const typedPhone = normalizePhone(phone);
  return saved.filter((c) => {
    if (!sameRetailerName(c.name, name)) return false;
    const theirs = normalizePhone(c.phone);
    return !typedPhone || !theirs || theirs === typedPhone;
  });
}

/**
 * A saved retailer to use for a name typed (not picked from the list), so a
 * second record isn't made for the same shop. Uses the one saved retailer
 * with that exact name when the phone numbers don't disagree. Returns null
 * when there is none (a new retailer is added) or more than one could fit.
 */
export function matchSavedRetailer<T extends SavedRetailer>(
  saved: T[],
  name: string,
  phone: string
): T | null {
  const fits = fittingSavedRetailers(saved, name, phone);
  return fits.length === 1 ? fits[0] : null;
}

/**
 * True when a typed name fits more than one saved retailer and the phone
 * doesn't say which: the user should pick the right one from the list.
 */
export function ambiguousSavedRetailer(
  saved: SavedRetailer[],
  name: string,
  phone: string
): boolean {
  return fittingSavedRetailers(saved, name, phone).length > 1;
}
