// Older bills for customers who didn't give their details all point at one
// shared customer record with this name. That record and its bills are kept,
// but it is no longer offered or listed as a customer (the walk-in option was
// removed); this name is used to keep it out of the customer lists.
export const WALK_IN_NAME = "Walk-in Customer";

export function isWalkInCustomer(c?: { name?: string | null } | null): boolean {
  return (c?.name || "").trim().toLowerCase() === WALK_IN_NAME.toLowerCase();
}
