/* eslint-disable no-console */
import { serve } from "@hono/node-server";

import app from "./app";
import { assertConnectionsAreRestricted, PrivilegedRoleError } from "./db";
import env from "./env";
import { startOutboxSweep } from "./jobs/outbox-sweep";
import { errorLine } from "./lib/error-summary";
import { logger } from "./lib/logger";
import { startingUpResponse } from "./lib/starting-up";
import { createStartupGate } from "./lib/startup-gate";

/*
 * No request is served until the app and auth roles are proven unable to
 * bypass row-level security (lib/startup-gate.ts).
 *
 * A privileged role stops the process: retrying cannot fix it. An unreachable
 * database does not: the check retries in the background, every request but
 * /health is answered 503 meanwhile, and /health shows which connection is
 * down, which is what a readiness probe needs to see.
 */
const gate = createStartupGate({
  verify: assertConnectionsAreRestricted,
  isFatal: err => err instanceof PrivilegedRoleError,
  onFatal: (err) => {
    console.error((err as Error).message);
    process.exit(1);
  },
  onRetry: err => console.warn("Database roles not verified yet; retrying:", (err as Error).message),
  refuse: startingUpResponse,
});

await gate.start();

// On a server of its own, this process sweeps the outbox, as Cloud Scheduler does on Google (docs/deployment.md §6).
// Not until the roles are verified: a job's handler runs as the app role, as a request does.
// A tick before then is skipped, and the jobs wait for a later one.
if (env.JOBS_DRIVER === "local") {
  const { drainOutbox } = await import("./jobs/outbox-worker");
  startOutboxSweep({
    drain: async () => gate.isReady() ? drainOutbox() : undefined,
    onError: err => logger.warn({ error: errorLine(err) }, "outbox sweep failed; the next one will try again"),
  });
}

const port = env.PORT;
console.log(`Server is running on http://${env.HOST ?? "localhost"}:${port}`);

serve({
  fetch: gate.wrap(app.fetch),
  port,
  hostname: env.HOST,
});
