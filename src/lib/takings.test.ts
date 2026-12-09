import { describe, expect, it } from "vitest";

import { daysIn, splitInProportion } from "./takings";

describe("splitting an amount in proportion", () => {
  it.each([
    // KES 100 over a KES 500 consultation and KES 8 of tablets: 98.43 and 1.57, the shilling left to the larger remainder.
    [10_000, [50_000, 800], [9_800, 200]],
    [50_800, [50_000, 800], [50_000, 800]],
    [30_000, [10_000, 10_000, 10_000], [10_000, 10_000, 10_000]],
    // KES 1 over three equal lines: a tie, so the earliest takes it.
    [100, [10_000, 10_000, 10_000], [100, 0, 0]],
    [200, [10_000, 10_000, 10_000], [100, 100, 0]],
    [0, [50_000, 800], [0, 0]],
    [70_000, [70_000], [70_000]],
  ])("splits %i cents over %j as %j", (cents, weights, shares) => {
    expect(splitInProportion(cents, weights)).toEqual(shares);
  });

  it("always comes to the amount, in whole shillings, even past 2^53 in between", () => {
    // KES 20 million over a KES 90 million bill: the numerator passes Number's safe range.
    const shares = splitInProportion(2_000_000_000, [8_999_999_900, 100]);
    expect(shares.reduce((sum, s) => sum + s, 0)).toBe(2_000_000_000);
    expect(shares).toEqual([2_000_000_000, 0]);
    for (let shillings = 1; shillings <= 60; shillings++) {
      const split = splitInProportion(shillings * 100, [30_000, 20_000, 700, 300]);
      expect(split.reduce((sum, s) => sum + s, 0)).toBe(shillings * 100);
      expect(split.every(s => s % 100 === 0 && s >= 0)).toBe(true);
    }
  });
});

describe("a range of days", () => {
  it("counts both ends", () => {
    expect(daysIn("2026-12-09", "2026-12-09")).toBe(1);
    expect(daysIn("2026-11-30", "2026-12-30")).toBe(31);
    expect(daysIn("2028-02-28", "2028-03-01")).toBe(3);
  });
});
