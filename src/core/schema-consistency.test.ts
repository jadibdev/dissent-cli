import { describe, it, expect } from "vitest";
import { loadAndNormalizeSchema } from "./schema-loader.js";
import { resolvePreset, evaluateVerdictGate } from "./presets.js";
import { checkWitnessConsistency } from "./consistency.js";

describe("schema-loader.ts, presets.ts & consistency.ts", () => {
  describe("schema-loader.ts", () => {
    it("rejects schemas exceeding 64 KB", () => {
      const hugeSchema = {
        type: "object",
        properties: {
          padding: { type: "string", description: "x".repeat(70 * 1024) },
        },
      };
      expect(() => loadAndNormalizeSchema(hugeSchema)).toThrow(
        /exceeds maximum allowed size of 64 KB/,
      );
    });

    it("rejects remote $ref schemas", () => {
      const remoteRef = {
        type: "object",
        properties: {
          user: { $ref: "https://example.com/schemas/user.json" },
        },
      };
      expect(() => loadAndNormalizeSchema(remoteRef)).toThrow(
        /Remote schema references \(\$ref\) are prohibited/,
      );
    });

    it("rejects async schemas ($async)", () => {
      const asyncSchema = {
        $async: true,
        type: "object",
        properties: {
          id: { type: "string" },
        },
      };
      expect(() => loadAndNormalizeSchema(asyncSchema)).toThrow(
        /Async schemas \(\$async\) are not supported/,
      );
    });

    it("enforces strict mode: additionalProperties: false and required properties", () => {
      const schema = {
        type: "object",
        properties: {
          name: { type: "string" },
          age: { type: "number" },
        },
      };

      // Fails because name and age are not listed in required
      expect(() => loadAndNormalizeSchema(schema)).toThrow(
        /All object properties must be listed in 'required'/,
      );

      // Succeeds with strictFillRequired
      const result = loadAndNormalizeSchema(schema, { strictFillRequired: true });
      expect(result.normalizedSchema["additionalProperties"]).toBe(false);
      expect(result.normalizedSchema["required"]).toEqual(["name", "age"]);
    });

    it("Ajv validator catches non-conforming witness JSON outputs inside aiSchema", async () => {
      const schema = {
        type: "object",
        required: ["score", "verdict"],
        properties: {
          score: { type: "number" },
          verdict: { type: "string", enum: ["approved", "rejected"] },
        },
      };

      const { aiSchema } = loadAndNormalizeSchema(schema);

      // Valid output
      const validRes = await aiSchema.validate!({ score: 95, verdict: "approved" });
      expect(validRes.success).toBe(true);

      // Invalid output (bad enum value)
      const invalidEnumRes = await aiSchema.validate!({ score: 95, verdict: "maybe" });
      expect(invalidEnumRes.success).toBe(false);
      expect((invalidEnumRes as { error: Error }).error.message).toContain(
        "JSON Schema validation failed",
      );

      // Invalid output (missing required property)
      const missingPropRes = await aiSchema.validate!({ score: 95 });
      expect(missingPropRes.success).toBe(false);
    });
  });

  describe("presets.ts", () => {
    it("returns deep clone without mutating cached bundle across calls", () => {
      const preset1 = resolvePreset("code-review");
      (preset1.schema as Record<string, unknown>)["mutated"] = true;

      const preset2 = resolvePreset("code-review");
      expect((preset2.schema as Record<string, unknown>)["mutated"]).toBeUndefined();
    });

    it("dynamically customizes architecture-decision recommendedChoice with customOptions", () => {
      const resolved = resolvePreset("architecture-decision", {
        customOptions: ["option-a", "option-b"],
      });
      const props = (resolved.schema as { properties: { recommendedChoice: { enum: string[] } } })
        .properties;
      expect(props.recommendedChoice.enum).toContain("option-a");
      expect(props.recommendedChoice.enum).toContain("option-b");
      expect(props.recommendedChoice.enum).toContain("hybrid");
      expect(props.recommendedChoice.enum).toContain("keep-status-quo");
    });
  });

  describe("consistency.ts", () => {
    it("flags contradiction when weakensTests is true but hasBlockingIssue is false", () => {
      const warnings = checkWitnessConsistency("code-review", "witness-1", {
        weakensTests: true,
        hasBlockingIssue: false,
      });
      expect(warnings.length).toBe(1);
      expect(warnings[0]?.message).toContain(
        "'weakensTests' is true but 'hasBlockingIssue' is false",
      );
    });

    it("flags contradiction when hasVulnerability is false but severity is not none", () => {
      const warnings = checkWitnessConsistency("security-audit", "witness-sec", {
        hasVulnerability: false,
        severity: "critical",
      });
      expect(warnings.length).toBe(1);
      expect(warnings[0]?.message).toContain(
        "'hasVulnerability' is false but 'severity' is 'critical'",
      );
    });

    it("flags contradiction when contextSufficient is false with concrete fix in bug-diagnosis", () => {
      const warnings = checkWitnessConsistency("bug-diagnosis", "witness-bug", {
        contextSufficient: false,
        fixStrategy: "control-flow-fix",
      });
      expect(warnings.length).toBe(1);
      expect(warnings[0]?.message).toContain(
        "'contextSufficient' is false but 'fixStrategy' is 'control-flow-fix'",
      );
    });

    it("produces zero warnings for logically consistent outputs", () => {
      const warnings = checkWitnessConsistency("code-review", "witness-clean", {
        contextSufficient: true,
        hasBlockingIssue: false,
        weakensTests: false,
        securityConcern: false,
      });
      expect(warnings.length).toBe(0);
    });
  });

  describe("subschema walker & enum nullable (M5/M6)", () => {
    it("walks $defs and anyOf/oneOf to enforce additionalProperties: false and reject remote $ref", () => {
      const schema = {
        type: "object",
        required: ["item"],
        properties: {
          item: {
            anyOf: [
              {
                type: "object",
                required: ["a"],
                properties: { a: { type: "string" } },
              },
              { $ref: "#/$defs/Other" },
            ],
          },
        },
        $defs: {
          Other: {
            type: "object",
            required: ["b"],
            properties: { b: { type: "number" } },
          },
        },
      };

      const res = loadAndNormalizeSchema(schema);
      const anyOf = (res.normalizedSchema["properties"] as any).item.anyOf;
      expect(anyOf[0].additionalProperties).toBe(false);
      expect((res.normalizedSchema["$defs"] as any).Other.additionalProperties).toBe(false);

      expect(() =>
        loadAndNormalizeSchema({
          type: "object",
          required: ["x"],
          properties: { x: { type: "string" } },
          $defs: { Evil: { $ref: "https://evil.example/schema.json" } },
        }),
      ).toThrow(/Remote schema references/);
    });

    it("appends null to enum when strictFillRequired fills optional enum property", () => {
      const schema = {
        type: "object",
        required: ["ok"],
        properties: {
          ok: { type: "boolean" },
          level: { type: "string", enum: ["low", "high"] },
        },
      };

      const res = loadAndNormalizeSchema(schema, { strictFillRequired: true });
      const levelProp = (res.normalizedSchema["properties"] as any).level;
      expect(levelProp.type).toEqual(["string", "null"]);
      expect(levelProp.enum).toEqual(["low", "high", null]);
      expect(res.normalizedSchema["required"] as string[]).toContain("level");
    });
  });

  describe("evaluateVerdictGate", () => {
    it("evaluates any, majority, and all quorums and compound clauses", () => {
      const crGate = resolvePreset("code-review").gate;
      expect(crGate).toBeDefined();
      expect(crGate?.quorum).toBe("majority");

      // 1/2 tie is not a strict majority under default code-review gate
      expect(
        evaluateVerdictGate(crGate, [
          {
            label: "a",
            output: { hasBlockingIssue: false, securityConcern: false, weakensTests: false },
          },
          {
            label: "b",
            output: { hasBlockingIssue: true, securityConcern: false, weakensTests: false },
          },
        ]),
      ).toEqual({ blocked: false, triggeredBy: ["b"] });

      // 2/3 majority blocks under default code-review gate
      expect(
        evaluateVerdictGate(crGate, [
          {
            label: "a",
            output: { hasBlockingIssue: false, securityConcern: false, weakensTests: false },
          },
          {
            label: "b",
            output: { hasBlockingIssue: true, securityConcern: false, weakensTests: false },
          },
          {
            label: "c",
            output: { hasBlockingIssue: false, securityConcern: true, weakensTests: false },
          },
        ]),
      ).toEqual({ blocked: true, triggeredBy: ["b", "c"] });

      expect(
        evaluateVerdictGate({ quorum: "any", anyOf: [[{ field: "flag", equals: true }]] }, [
          { label: "a", output: { flag: true } },
          { label: "b", output: { flag: false } },
          { label: "c", output: { flag: false } },
        ]),
      ).toEqual({ blocked: true, triggeredBy: ["a"] });

      expect(
        evaluateVerdictGate({ quorum: "majority", anyOf: [[{ field: "flag", equals: true }]] }, [
          { label: "a", output: { flag: true } },
          { label: "b", output: { flag: false } },
          { label: "c", output: { flag: false } },
        ]),
      ).toEqual({ blocked: false, triggeredBy: ["a"] });

      expect(
        evaluateVerdictGate({ quorum: "all", anyOf: [[{ field: "flag", equals: true }]] }, [
          { label: "a", output: { flag: true } },
          { label: "b", output: { flag: true } },
        ]),
      ).toEqual({ blocked: true, triggeredBy: ["a", "b"] });

      const secGate = resolvePreset("security-audit").gate;
      expect(secGate?.quorum).toBe("majority");
      expect(
        evaluateVerdictGate(secGate, [
          { label: "a", output: { hasVulnerability: true, severity: "low" } },
          { label: "b", output: { hasVulnerability: true, severity: "critical" } },
        ]),
      ).toEqual({ blocked: false, triggeredBy: ["b"] });

      expect(
        evaluateVerdictGate(secGate, [
          { label: "a", output: { hasVulnerability: true, severity: "high" } },
          { label: "b", output: { hasVulnerability: true, severity: "critical" } },
        ]),
      ).toEqual({ blocked: true, triggeredBy: ["a", "b"] });

      expect(evaluateVerdictGate(crGate, [])).toEqual({ blocked: false, triggeredBy: [] });
    });

    it("excludes ineligible non-blocking votes from majority and all denominators while keeping ineligible blockers", () => {
      const crGate = resolvePreset("code-review").gate!;
      const blockOutput = { hasBlockingIssue: true, securityConcern: false, weakensTests: false };
      const cleanOutput = { hasBlockingIssue: false, securityConcern: false, weakensTests: false };

      // N=5: 2 eligible blockers + 3 ineligible clean votes -> 2/2 majority => blocked
      expect(
        evaluateVerdictGate(
          crGate,
          [
            { label: "e1", output: blockOutput },
            { label: "e2", output: blockOutput },
            { label: "i1", output: cleanOutput },
            { label: "i2", output: cleanOutput },
            { label: "i3", output: cleanOutput },
          ],
          new Set(["i1", "i2", "i3"]),
        ),
      ).toEqual({ blocked: true, triggeredBy: ["e1", "e2"] });

      // Same N=5 under 'all' quorum -> 2/2 => blocked
      expect(
        evaluateVerdictGate(
          { ...crGate, quorum: "all" },
          [
            { label: "e1", output: blockOutput },
            { label: "e2", output: blockOutput },
            { label: "i1", output: cleanOutput },
            { label: "i2", output: cleanOutput },
            { label: "i3", output: cleanOutput },
          ],
          new Set(["i1", "i2", "i3"]),
        ),
      ).toEqual({ blocked: true, triggeredBy: ["e1", "e2"] });

      // N=3: 2 eligible clean + 1 ineligible blocker -> 1/3 majority => NOT blocked
      expect(
        evaluateVerdictGate(
          crGate,
          [
            { label: "e1", output: cleanOutput },
            { label: "e2", output: cleanOutput },
            { label: "i1", output: blockOutput },
          ],
          new Set(["i1"]),
        ),
      ).toEqual({ blocked: false, triggeredBy: ["i1"] });

      // All witnesses ineligible and clean -> effectivePoolCount === 0 => NOT blocked (even under 'all')
      expect(
        evaluateVerdictGate(
          { ...crGate, quorum: "all" },
          [
            { label: "i1", output: cleanOutput },
            { label: "i2", output: cleanOutput },
          ],
          new Set(["i1", "i2"]),
        ),
      ).toEqual({ blocked: false, triggeredBy: [] });
    });
  });
});
