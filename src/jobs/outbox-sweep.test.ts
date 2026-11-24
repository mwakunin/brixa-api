import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startOutboxSweep } from "./outbox-sweep";

describe("the outbox sweep in this process", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("drains every interval until stopped", async () => {
    const drain = vi.fn(async () => {});
    const stop = startOutboxSweep({ everyMs: 60_000, drain, onError: vi.fn() });

    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(drain).toHaveBeenCalledTimes(2);

    stop();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(drain).toHaveBeenCalledTimes(2);
  });

  it("never starts a pass while the last is still running", async () => {
    let finish: () => void = () => {};
    const drain = vi.fn(() => new Promise<void>((resolve) => {
      finish = resolve;
    }));
    const stop = startOutboxSweep({ everyMs: 60_000, drain, onError: vi.fn() });

    await vi.advanceTimersByTimeAsync(180_000);
    expect(drain).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(drain).toHaveBeenCalledTimes(2);
    stop();
  });

  it("tells a failed pass and keeps sweeping", async () => {
    const onError = vi.fn();
    const drain = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("database unreachable"))
      .mockResolvedValue();
    const stop = startOutboxSweep({ everyMs: 60_000, drain, onError });

    await vi.advanceTimersByTimeAsync(120_000);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(drain).toHaveBeenCalledTimes(2);
    stop();
  });
});
