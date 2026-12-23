import type { PgTransactionConfig } from "drizzle-orm/pg-core";

import { sql } from "drizzle-orm";

import { nudgingAfterCommit } from "@/lib/outbox-nudge";

import type { AppDb } from ".";

import { appDb } from ".";

/**
 * Runs `fn` in a transaction on the app connection with the facility set:
 * the only way a tenant transaction is opened (CLAUDE.md §4, layer 2).
 *
 * `withFacility` uses it for every tenant request; the invitation-accept route
 * and the outbox worker use it for work that belongs to one facility but
 * arrives without a request naming it.
 *
 * `set_config(..., true)` scopes the setting to the transaction, so it is
 * discarded at COMMIT or ROLLBACK and cannot reach the next borrower of the
 * pooled connection. The value is a bind parameter, never interpolated.
 *
 * Outbox jobs queued inside are nudged to the worker once it commits.
 *
 * `config` is set as the transaction begins, the only moment Postgres takes
 * an isolation level: REPEATABLE READ, for one, makes every statement see the
 * database as it stood at the first.
 */
export function runAsFacility<T>(facilityId: string, fn: (tx: AppDb) => Promise<T>, config?: PgTransactionConfig): Promise<T> {
  return nudgingAfterCommit(() => appDb.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.facility_id', ${facilityId}, true)`);
    return fn(tx);
  }, config));
}
