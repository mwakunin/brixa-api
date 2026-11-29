/** How long a nightly job waits before each retry: as Cloud Scheduler was set to back off (docs/deployment.md §2). */
export const NIGHTLY_RETRY_WAITS_MS = [5 * 60_000, 15 * 60_000] as const;

const sleeping = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Runs `run`, and after a failure tries again once per wait in `waitsMs`,
 * waiting that long first. Answers the first success; gives up with the last
 * failure once every wait is spent. For idempotent jobs only: a failure may
 * come after part of the work committed, and the retry repeats nothing.
 */
export async function runWithRetries<T>(
  run: () => Promise<T>,
  waitsMs: readonly number[],
  sleep: (ms: number) => Promise<void> = sleeping,
  onRetry?: (attempt: number, error: unknown) => void,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    }
    catch (err) {
      if (attempt >= waitsMs.length)
        throw err;
      onRetry?.(attempt + 1, err);
      await sleep(waitsMs[attempt]);
    }
  }
}
