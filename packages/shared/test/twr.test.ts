import { describe, expect, it } from "vitest";
import { timeWeightedReturnPct } from "../src";

describe("timeWeightedReturnPct", () => {
  it("does not double-count a deposit recorded at the first curve point", () => {
    const curve = [
      { time: 1000, equity: 0.5 },
      { time: 2000, equity: 0.50152 },
    ];
    expect(timeWeightedReturnPct(curve, [{ time: 1000, amount: 0.5 }])).toBeCloseTo(0.304, 2);
  });

  it("neutralises a later deposit", () => {
    const curve = [
      { time: 1, equity: 1 },
      { time: 2, equity: 1.1 },
      { time: 3, equity: 2.1 },
      { time: 4, equity: 2.31 },
    ];
    // +10% before the deposit, +10% after it: 21% time-weighted.
    expect(timeWeightedReturnPct(curve, [{ time: 3, amount: 1 }])).toBeCloseTo(21, 5);
  });
});
