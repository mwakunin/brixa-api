import { parseArgs } from "node:util";

import { assertConnectionsAreRestricted } from "@/db";
import { runWithRetries } from "@/jobs/run-with-retries";
import { isScheduledJob, SCHEDULED_JOBS } from "@/jobs/scheduled";
import { errorLine } from "@/lib/error-summary";
import { logger } from "@/lib/logger";

/**
 * Runs one scheduled job by name, for a server of its own
 * (`JOBS_DRIVER=local`, docs/deployment.md §6), where the host's timers do
 * what Cloud Scheduler did:
 *
 *   node ./dist/src/cli/run-job.js close-visits
 *
 * A nightly job that fails as a whole is tried again in this process, after
 * the waits in `SCHEDULED_JOBS`. A run that still fails exits 1 and logs
 * "scheduled job failed as a whole", which should alert: whether it finished
 * is unknown, and as every job is idempotent, running it again by hand
 * completes it without repeating anything.
 *
 * Each attempt first checks that the app and auth roles cannot bypass
 * row-level security, as the server's startup gate does before it serves
 * (lib/startup-gate.ts): the jobs run as the app role.
 */
const { positionals } = parseArgs({ allowPositionals: true });
const [name] = positionals;

if (!isScheduledJob(name)) {
  console.error(`Usage: run-job <${Object.keys(SCHEDULED_JOBS).join("|")}>`);
  process.exit(2);
}

const job: { run: () => Promise<unknown>; retryWaitsMs: readonly number[] } = SCHEDULED_JOBS[name];
async function verifiedRun(): Promise<unknown> {
  await assertConnectionsAreRestricted();
  return job.run();
}
runWithRetries(verifiedRun, job.retryWaitsMs, undefined, (attempt, err) => {
  // A database error's message carries its SQL parameters (CLAUDE.md rule 10).
  logger.warn({ job: name, attempt, error: errorLine(err) }, "scheduled job failed; trying again");
}).then((tally) => {
  logger.info({ job: name, tally }, "scheduled job done");
  process.exit(0);
}, (err) => {
  logger.error({ job: name, error: errorLine(err) }, "scheduled job failed as a whole");
  process.exit(1);
});
