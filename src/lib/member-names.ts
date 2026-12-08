import { eq, inArray } from "drizzle-orm";

import type { AppDb } from "@/db";

import { memberships, user } from "@/db/schema";

/** The names of the people these memberships belong to, by membership id. */
export async function memberNames(tx: AppDb, ids: (string | null)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0)
    return new Map();
  const rows = await tx.select({ id: memberships.id, name: user.name }).from(memberships).innerJoin(user, eq(user.id, memberships.userId)).where(inArray(memberships.id, wanted));
  return new Map(rows.map(r => [r.id, r.name]));
}

/** One membership's name, or null for none. */
export function nameIn(names: Map<string, string>, id: string | null): string | null {
  return id === null ? null : names.get(id) ?? null;
}
