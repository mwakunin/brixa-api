import { describe, expect, it, vi } from "vitest";

import { runWithRetries } from "./run-with-retries";

const noWait = vi.fn(async (_ms: number) => {});

describe("a job run with retries", () => {
  it("answers the first success, waiting for nothing", async () => {
    const sleep = vi.fn(async (_ms: number) => {});

    expect(await runWithRetries(async () => "done", [1_000, 2_000], sleep)).toBe("done");
    expect(sleep).not.toHaveBeenCalled();
  });

  it("tries again after each wait in turn, telling each failure, until one succeeds", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const onRetry = vi.fn();
    const run = vi.fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("database unreachable"))
      .mockRejectedValueOnce(new Error("still unreachable"))
      .mockResolvedValueOnce("done");

    expect(await runWithRetries(run, [1_000, 2_000], sleep, onRetry)).toBe("done");
    expect(sleep.mock.calls).toEqual([[1_000], [2_000]]);
    expect(onRetry.mock.calls.map(([attempt]) => attempt)).toEqual([1, 2]);
  });

  it("gives up with the last failure once every wait is spent", async () => {
    const run = vi.fn(async () => {
      throw new Error("database unreachable");
    });

    await expect(runWithRetries(run, [1_000], noWait)).rejects.toThrow("database unreachable");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("runs once with no waits", async () => {
    const run = vi.fn(async () => {
      throw new Error("refused");
    });

    await expect(runWithRetries(run, [], noWait)).rejects.toThrow("refused");
    expect(run).toHaveBeenCalledTimes(1);
  });
});
