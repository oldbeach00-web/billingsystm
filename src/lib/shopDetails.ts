/**
 * Sample values the app was set up with. They must be replaced with the
 * shop's real details before bills are given to customers.
 */
const SAMPLE_VALUES: Record<string, string[]> = {
  GSTIN: ["22AAAAA0000A1Z5"],
  address: ["123 Main Street, Business Park"],
  phone: ["+91 98765 43210", "+919876543210", "9876543210"],
  email: ["contact@billmanager.com"],
};

function isSample(field: keyof typeof SAMPLE_VALUES, value: unknown): boolean {
  const v = String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  return v !== "" && SAMPLE_VALUES[field].some((s) => s.toLowerCase() === v);
}

/** Names of shop details that still hold the sample values. */
export function sampleShopFields(details: {
  gstin?: unknown;
  address?: unknown;
  phone?: unknown;
  email?: unknown;
}): string[] {
  return [
    isSample("GSTIN", details.gstin) && "GSTIN",
    isSample("address", details.address) && "address",
    isSample("phone", details.phone) && "phone",
    isSample("email", details.email) && "email",
  ].filter(Boolean) as string[];
}

/** 15-character GSTIN: 2-digit state code, PAN, entity number, Z, check character. */
export function isValidGstin(value: string): boolean {
  return /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(value.trim().toUpperCase());
}
