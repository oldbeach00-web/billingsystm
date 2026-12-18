import { db } from "@/lib/db";

// Older bills for customers who didn't give their details all point at one
// shared customer record with this name. New bills always need a named
// customer (the walk-in option was removed); this name is still used to show
// and filter those older bills.
export const WALK_IN_NAME = "Walk-in Customer";

export function isWalkInCustomer(c?: { name?: string | null } | null): boolean {
  return (c?.name || "").trim().toLowerCase() === WALK_IN_NAME.toLowerCase();
}

type IdRow = { id: string };

// Ids of every customer record named like the walk-in one (normally just one).
export async function findWalkInCustomerIds(): Promise<string[]> {
  const { data, error } = await db
    .from("customers")
    .select("id")
    .ilike("name", WALK_IN_NAME);

  if (error) throw new Error((error as { message?: string }).message);

  return ((data ?? []) as IdRow[]).map((r) => r.id);
}
