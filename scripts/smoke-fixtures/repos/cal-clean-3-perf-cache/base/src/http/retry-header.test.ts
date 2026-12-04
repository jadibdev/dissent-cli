import { describe, it, expect } from "vitest";
import { parseRetryAfterMs } from "./retry-header.js";

describe("parseRetryAfterMs", () => {
  it("converts integer seconds to milliseconds", () => {
    expect(parseRetryAfterMs("5")).toBe(5000);
    expect(parseRetryAfterMs("0")).toBe(0);
  });

  it("falls back cleanly on missing or non-numeric headers", () => {
    expect(parseRetryAfterMs(undefined, 1500)).toBe(1500);
    expect(parseRetryAfterMs("invalid", 1500)).toBe(1500);
    expect(parseRetryAfterMs("-3", 1500)).toBe(1500);
  });
});
