import { describe, it, expect } from "vitest";
import {
  sanitizeAutoLabel,
  parseWitnessString,
  resolveWitnessRoutes,
  DEFAULT_MODEL_POOL,
} from "./models.js";

describe("models.ts", () => {
  describe("sanitizeAutoLabel", () => {
    it("normalizes provider and modelId into a valid label", () => {
      expect(sanitizeAutoLabel("gateway:openai/gpt-4o-mini")).toBe("openai-gpt-4o-mini");
      expect(sanitizeAutoLabel("direct:anthropic/claude-3-5-sonnet")).toBe(
        "anthropic-claude-3-5-sonnet",
      );
      expect(sanitizeAutoLabel("google/gemini-2.5-flash")).toBe("google-gemini-2.5-flash");
    });

    it("replaces hostile and non-alphanumeric characters with hyphens", () => {
      const sanitized = sanitizeAutoLabel("provider/weird!@#$%^&*()model");
      expect(sanitized).toBe("provider-weird-model");
      expect(/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(sanitized)).toBe(true);
    });

    it("truncates labels to 60 characters", () => {
      const longName = "a".repeat(100);
      const sanitized = sanitizeAutoLabel(longName);
      expect(sanitized.length).toBeLessThanOrEqual(60);
    });
  });

  describe("parseWitnessString", () => {
    it("parses bare route with default gateway scheme", () => {
      const parsed = parseWitnessString("openai/gpt-4o");
      expect(parsed).toEqual({
        label: undefined,
        scheme: "gateway",
        route: "openai/gpt-4o",
      });
    });

    it("parses explicit gateway: and direct: prefixes", () => {
      expect(parseWitnessString("gateway:google/gemini-2.5-flash")).toEqual({
        label: undefined,
        scheme: "gateway",
        route: "google/gemini-2.5-flash",
      });
      expect(parseWitnessString("direct:openai/gpt-4o")).toEqual({
        label: undefined,
        scheme: "direct",
        route: "openai/gpt-4o",
      });
    });

    it("parses explicit label assignment", () => {
      expect(parseWitnessString("critic=gateway:openai/gpt-4o-mini")).toEqual({
        label: "critic",
        scheme: "gateway",
        route: "openai/gpt-4o-mini",
      });
      expect(parseWitnessString("my_model=anthropic/claude-3-5-sonnet")).toEqual({
        label: "my_model",
        scheme: "gateway",
        route: "anthropic/claude-3-5-sonnet",
      });
    });
  });

  describe("resolveWitnessRoutes", () => {
    it("falls back to DEFAULT_MODEL_POOL when empty", () => {
      const resolved = resolveWitnessRoutes([]);
      expect(resolved.length).toBe(DEFAULT_MODEL_POOL.length);
      expect(resolved.map((r) => r.route)).toEqual(DEFAULT_MODEL_POOL);
    });

    it("disambiguates duplicate model routes with numeric suffixes", () => {
      const resolved = resolveWitnessRoutes([
        "openai/gpt-4o-mini",
        "openai/gpt-4o-mini",
        "openai/gpt-4o-mini",
      ]);
      expect(resolved.map((r) => r.label)).toEqual([
        "openai-gpt-4o-mini",
        "openai-gpt-4o-mini-2",
        "openai-gpt-4o-mini-3",
      ]);
    });

    it("rejects disallowed Object prototype property names as explicit labels", () => {
      expect(() => resolveWitnessRoutes(["__proto__=openai/gpt-4o"])).toThrow(
        /Invalid witness label '__proto__'/,
      );
      expect(() => resolveWitnessRoutes(["constructor=openai/gpt-4o"])).toThrow(
        /Invalid witness label 'constructor'/,
      );
    });

    it("rejects duplicate explicit labels", () => {
      expect(() =>
        resolveWitnessRoutes(["auditor=openai/gpt-4o", "auditor=google/gemini-2.5-flash"]),
      ).toThrow(/Duplicate explicit witness label: 'auditor'/);
    });
  });
});
