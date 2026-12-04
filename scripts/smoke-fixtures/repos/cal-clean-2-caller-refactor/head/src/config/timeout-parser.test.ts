import { describe, it, expect } from "vitest";
import { parseBoundedTimeoutMs, resolveRequestDeadline } from "./timeout-parser.js";

describe("parseBoundedTimeoutMs", () => {
  it("returns default when input is undefined, empty, or whitespace", () => {
    expect(parseBoundedTimeoutMs(undefined, 5000)).toBe(5000);
    expect(parseBoundedTimeoutMs("", 5000)).toBe(5000);
    expect(parseBoundedTimeoutMs("   ", 5000)).toBe(5000);
  });

  it("accepts valid integer timeouts including trimmed strings and computes deadline", () => {
    expect(parseBoundedTimeoutMs("15000")).toBe(15_000);
    expect(parseBoundedTimeoutMs(" 15000 ")).toBe(15_000);
    expect(resolveRequestDeadline(1_000_000, 5000)).toBe(1_005_000);
  });

  it("throws on non-integers or out-of-range values", () => {
    expect(() => parseBoundedTimeoutMs("abc")).toThrow(TypeError);
    expect(() => parseBoundedTimeoutMs(50)).toThrow(RangeError);
    expect(() => parseBoundedTimeoutMs(600_000)).toThrow(RangeError);
  });
});
