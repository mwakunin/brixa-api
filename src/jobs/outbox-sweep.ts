/** How often the outbox is swept in this process: as often as Cloud Scheduler swept it. */
export const OUTBOX_SWEEP_MS = 60_000;

/**
 * Drains the outbox every `everyMs` in this process, for a server of its own
 * (`JOBS_DRIVER=local`), where no Cloud Scheduler sweeps it. It retries jobs
 * that backed off and delivers anything a nudge after a commit missed, as the
 * Scheduler sweep did. A pass never starts while the last still runs; the
 * worker's leases keep a pass and a nudge from sending one job twice.
 *
 * Answers the function that stops it.
 */
export function startOutboxSweep(options: {
  everyMs?: number;
  drain: () => Promise<unknown>;
  onError: (error: unknown) => void;
}): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running)
      return;
    running = true;
    options.drain()
      .catch(options.onError)
      .finally(() => {
        running = false;
      });
  }, options.everyMs ?? OUTBOX_SWEEP_MS);
  return () => clearInterval(timer);
}
