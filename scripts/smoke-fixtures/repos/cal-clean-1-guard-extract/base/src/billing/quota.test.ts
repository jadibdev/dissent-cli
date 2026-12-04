import { describe, it, expect } from "vitest";
import { computeRemainingQuota } from "./quota.js";

describe("computeRemainingQuota", () => {
  it("computes remaining quota and exhaustion flag accurately", () => {
    expect(computeRemainingQuota({ usedTokens: 250, limitTokens: 1000 })).toEqual({
      remainingTokens: 750,
      exhausted: false,
      utilizationRatio: 0.25,
    });
    expect(computeRemainingQuota({ usedTokens: 1200, limitTokens: 1000 }).exhausted).toBe(true);
    expect(computeRemainingQuota({ usedTokens: 0, limitTokens: 0 }).exhausted).toBe(true);
  });
});
