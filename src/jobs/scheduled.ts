import { accrueAllBedDays } from "./bed-days";
import { forgetOldKeys } from "./idempotency";
import { reconcileAll } from "./reconciliation";
import { NIGHTLY_RETRY_WAITS_MS } from "./run-with-retries";
import { closeFinishedVisits, closeStaleVisits } from "./visits";

/**
 * The jobs run on a schedule, by name. With `JOBS_DRIVER=google`, Cloud
 * Scheduler calls each over HTTP (routes/internal.route.ts); on a server of
 * its own, the host's timers run each with `run-job <name>` (cli/run-job.ts,
 * docs/deployment.md §6). Each is idempotent, so a retry or a second run
 * repeats nothing. `retryWaitsMs` is how a run that failed as a whole is
 * tried again by `run-job`; the 15-minute job needs none, as the next run
 * comes soon.
 */
export const SCHEDULED_JOBS = {
  /** Charges every open admission's nights so far. 00:15 in Nairobi. */
  "bed-days": { run: () => accrueAllBedDays(), retryWaitsMs: NIGHTLY_RETRY_WAITS_MS },
  /** Checks every facility's money identities. 02:00 in Nairobi. */
  "reconciliation": { run: () => reconcileAll(), retryWaitsMs: NIGHTLY_RETRY_WAITS_MS },
  /** Closes outpatient visits 24 hours old with nothing left to do, and forgets day-old Idempotency-Keys. 03:00 in Nairobi. */
  "close-visits": {
    run: async () => {
      const tally = await closeStaleVisits();
      await forgetOldKeys();
      return tally;
    },
    retryWaitsMs: NIGHTLY_RETRY_WAITS_MS,
  },
  /** Closes outpatient visits with nothing pending, and those 24 hours old with nothing left to do. Every 15 minutes. */
  "finish-visits": {
    run: async () => {
      const finished = await closeFinishedVisits();
      const stale = await closeStaleVisits();
      return {
        facilities: finished.facilities,
        closed: finished.closed + stale.closed,
        failed: finished.failed + stale.failed,
      };
    },
    retryWaitsMs: [],
  },
} as const satisfies Record<string, { run: () => Promise<unknown>; retryWaitsMs: readonly number[] }>;

export type ScheduledJob = keyof typeof SCHEDULED_JOBS;

export function isScheduledJob(name: string | undefined): name is ScheduledJob {
  return name !== undefined && Object.hasOwn(SCHEDULED_JOBS, name);
}
