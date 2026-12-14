import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { corroborate } from "dissent";
import { MockLanguageModelV4 } from "ai/test";
import { handleAsk, handleReview } from "./handlers.js";
import { loadConfig } from "./config.js";
import { loadAndNormalizeSchema } from "./schema-loader.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "./pricing.js";
import type { ParsedWitnessRoute } from "./models.js";

type WitnessBehavior =
  | "never-blocks"
  | "always-blocks"
  | "contradicts-self"
  | "weakens-tests-not-blocking"
  | "contradicts-non-gating"
  | "ctx-insufficient"
  | "sec-clean"
  | "sec-high-vuln"
  | "sec-medium-vuln"
  | "sec-contradicts"
  | "omits-optional"
  | "fills-null-optional"
  | "missing-required"
  | "truncates"
  | "times-out"
  | "invalid-output";

const SAMPLE_PATCH = [
  "diff --git a/src/math.ts b/src/math.ts",
  "index 1111111..2222222 100644",
  "--- a/src/math.ts",
  "+++ b/src/math.ts",
  "@@ -1,3 +1,3 @@",
  " export function add(a: number, b: number): number {",
  "-  return a + b;",
  "+  return a + b + 0;",
  " }",
  "",
].join("\n");

const CLEAN_CODE_REVIEW = {
  contextSufficient: true,
  hasBlockingIssue: false,
  weakensTests: false,
  changesPublicApi: false,
  securityConcern: false,
  promptInjectionSuspected: false,
  introducesRegressionRisk: "low",
  missingTests: false,
  affectedAreas: [],
  summary: "Looks clean.",
  blockingIssues: "",
};

const BLOCKING_CODE_REVIEW = {
  ...CLEAN_CODE_REVIEW,
  hasBlockingIssue: true,
  summary: "Blocking defect found.",
  blockingIssues: "Defect in add().",
};

const CONTRADICTORY_CODE_REVIEW = {
  ...CLEAN_CODE_REVIEW,
  hasBlockingIssue: false,
  securityConcern: true,
  summary: "Contradictory review.",
  blockingIssues: "",
};

const WEAKENS_TESTS_NOT_BLOCKING_REVIEW = {
  ...CLEAN_CODE_REVIEW,
  hasBlockingIssue: false,
  weakensTests: true,
  summary: "Test file renamed so tests no longer execute.",
  blockingIssues: "",
};

const CONTRADICTORY_NON_GATING_REVIEW = {
  ...CLEAN_CODE_REVIEW,
  hasBlockingIssue: false,
  blockingIssues: "Unflagged issue text.",
};

const CTX_INSUFFICIENT_CODE_REVIEW = {
  ...CLEAN_CODE_REVIEW,
  contextSufficient: false,
  summary: "Missing caller context.",
};

const CLEAN_SECURITY_AUDIT = {
  contextSufficient: true,
  hasVulnerability: false,
  severity: "none",
  category: "none",
  promptInjectionSuspected: false,
  exploitScenario: "",
  remediation: "",
};

const HIGH_VULN_SECURITY_AUDIT = {
  contextSufficient: true,
  hasVulnerability: true,
  severity: "high",
  category: "injection",
  promptInjectionSuspected: false,
  exploitScenario: "Attacker supplies shell metacharacters.",
  remediation: "Use execFile with argument array.",
};

const MEDIUM_VULN_SECURITY_AUDIT = {
  ...HIGH_VULN_SECURITY_AUDIT,
  severity: "medium",
};

const CONTRADICTORY_SECURITY_AUDIT = {
  contextSufficient: true,
  hasVulnerability: false,
  severity: "high",
  category: "injection",
  promptInjectionSuspected: false,
  exploitScenario: "",
  remediation: "",
};

function makeStubModel(route: ParsedWitnessRoute, behavior: WitnessBehavior) {
  return new MockLanguageModelV4({
    provider: route.provider,
    modelId: route.modelId,
    doGenerate: (async () => {
      if (behavior === "times-out") {
        const err = new Error("The operation was aborted due to timeout");
        err.name = "TimeoutError";
        throw err;
      }
      if (behavior === "truncates") {
        return {
          content: [{ type: "text", text: '{"contextSufficient": true, "hasBlocking' }],
          finishReason: { unified: "length", raw: "MAX_TOKENS" },
          warnings: [],
          usage: {
            inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 8190, text: 40, reasoning: 8150 },
          },
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      }
      if (behavior === "invalid-output") {
        return {
          content: [{ type: "text", text: "NOT_JSON_AT_ALL" }],
          finishReason: { unified: "stop", raw: "stop" },
          warnings: [],
          usage: {
            inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 10, text: 10, reasoning: 0 },
          },
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      }

      let payload: Record<string, unknown>;
      switch (behavior) {
        case "never-blocks":
          payload = CLEAN_CODE_REVIEW;
          break;
        case "always-blocks":
          payload = BLOCKING_CODE_REVIEW;
          break;
        case "contradicts-self":
          payload = CONTRADICTORY_CODE_REVIEW;
          break;
        case "weakens-tests-not-blocking":
          payload = WEAKENS_TESTS_NOT_BLOCKING_REVIEW;
          break;
        case "contradicts-non-gating":
          payload = CONTRADICTORY_NON_GATING_REVIEW;
          break;
        case "ctx-insufficient":
          payload = CTX_INSUFFICIENT_CODE_REVIEW;
          break;
        case "sec-clean":
          payload = CLEAN_SECURITY_AUDIT;
          break;
        case "sec-high-vuln":
          payload = HIGH_VULN_SECURITY_AUDIT;
          break;
        case "sec-medium-vuln":
          payload = MEDIUM_VULN_SECURITY_AUDIT;
          break;
        case "sec-contradicts":
          payload = CONTRADICTORY_SECURITY_AUDIT;
          break;
        case "omits-optional":
          payload = {
            summary: "No findings.",
            ok: true,
          };
          break;
        case "fills-null-optional":
          payload = {
            summary: "No findings.",
            ok: true,
            primaryFinding: null,
          };
          break;
        case "missing-required":
          payload = {
            ok: true,
            primaryFinding: null,
          };
          break;
      }

      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        finishReason: { unified: "stop", raw: "stop" },
        warnings: [],
        usage: {
          inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 40, text: 40, reasoning: 0 },
        },
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    }) as any,
  });
}

function buildPool(behaviors: WitnessBehavior[]) {
  const models: string[] = [];
  const byLabel = new Map<string, WitnessBehavior>();
  behaviors.forEach((b, idx) => {
    const label = `w${idx + 1}`;
    const provider = `prov${idx + 1}`;
    models.push(`${label}=${provider}/model-${idx + 1}`);
    byLabel.set(label, b);
  });
  return {
    models,
    customLoader: (route: ParsedWitnessRoute) => {
      const behavior = byLabel.get(route.label);
      if (!behavior) throw new Error(`No scripted behavior for ${route.label}`);
      return makeStubModel(route, behavior);
    },
  };
}

describe("Offline fake-witness contract matrix (pool-agnostic, N = 2..16)", () => {
  let tmpDir: string;
  let patchPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-contract-"));
    patchPath = path.join(tmpDir, "change.patch");
    fs.writeFileSync(patchPath, SAMPLE_PATCH, "utf8");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function runContract(
    behaviors: WitnessBehavior[],
    extraOpts: Parameters<typeof handleReview>[0] = {},
    extraDeps: { stderr?: (m: string) => void } = {},
  ) {
    const pool = buildPool(behaviors);
    return handleReview(
      {
        patchFile: patchPath,
        models: pool.models,
        format: "json",
        quiet: extraDeps.stderr ? false : true,
        ...extraOpts,
      },
      {
        cwd: tmpDir,
        stdout: () => {},
        stderr: extraDeps.stderr ?? (() => {}),
        modelResolverDeps: { customLoader: pool.customLoader },
      },
    );
  }

  describe("Fix 1: --strict-fill-required with omitted optional fields", () => {
    const PYDANTIC_LIKE_SCHEMA = JSON.stringify({
      type: "object",
      required: ["summary", "ok"],
      properties: {
        summary: { type: "string" },
        ok: { type: "boolean" },
        primaryFinding: {
          anyOf: [{ $ref: "#/$defs/Finding" }, { type: "null" }],
        },
      },
      $defs: {
        Finding: {
          type: "object",
          required: ["file"],
          properties: {
            file: { type: "string" },
            line: { type: "integer" },
          },
        },
      },
    });

    it("accepts non-strict witnesses omitting optional fields and normalizes them to null so they agree with strict witnesses", async () => {
      const res = await runContract(["omits-optional", "fills-null-optional", "omits-optional"], {
        schema: PYDANTIC_LIKE_SCHEMA,
        strictFillRequired: true,
        strictCoverage: false,
      });

      expect(res.exitCode).toBe(0);
      expect(res.envelope?.status).toBe("clear");
      const witnesses = (res.envelope?.ledger as any)?.witnesses;
      expect(witnesses.w1.status).toBe("answered");
      expect(witnesses.w2.status).toBe("answered");
      expect(witnesses.w3.status).toBe("answered");
      expect(witnesses.w1.output.primaryFinding).toBeNull();
      expect(witnesses.w2.output.primaryFinding).toBeNull();
      expect(witnesses.w3.output.primaryFinding).toBeNull();
    });

    it("still rejects witnesses missing an originally required field under --strict-fill-required", async () => {
      const res = await runContract(["missing-required", "omits-optional", "fills-null-optional"], {
        schema: PYDANTIC_LIKE_SCHEMA,
        strictFillRequired: true,
        strictCoverage: false,
      });

      const witnesses = (res.envelope?.ledger as any)?.witnesses;
      expect(witnesses.w1.status).toBe("failed");
      expect(witnesses.w2.status).toBe("answered");
      expect(witnesses.w3.status).toBe("answered");
    });

    it("fills nested optional fields inside $defs/$ref and array items without mutating input", () => {
      const schema = {
        type: "object",
        required: ["items"],
        properties: {
          items: {
            type: "array",
            items: {
              type: "object",
              required: ["id"],
              properties: {
                id: { type: "string" },
                note: { type: "string" },
              },
            },
          },
          meta: {
            type: "object",
            required: ["tag"],
            properties: {
              tag: { type: "string" },
              extra: { type: "string" },
            },
          },
        },
      };

      const loaded = loadAndNormalizeSchema(schema, { strictFillRequired: true });
      const rawInput = { items: [{ id: "1" }], meta: { tag: "t" } };
      const validated = loaded.aiSchema.validate!(rawInput) as {
        success: boolean;
        value?: any;
      };
      expect(validated.success).toBe(true);
      expect(validated.value).toEqual({
        items: [{ id: "1", note: null }],
        meta: { tag: "t", extra: null },
      });
      // Original input must not be mutated
      expect("note" in rawInput.items[0]!).toBe(false);
      expect("extra" in rawInput.meta).toBe(false);
    });
  });

  describe("Fix 2: Reasoning / output truncation (finishReason: length)", () => {
    it("defaults maxOutputTokens to 8192 and surfaces output-budget exhaustion + reasoningTokens in JSON, text, stderr, and ask", async () => {
      expect(DEFAULT_MAX_OUTPUT_TOKENS).toBe(8192);

      let reviewErr = "";
      const res = await runContract(
        ["truncates", "never-blocks", "never-blocks"],
        { format: "text" },
        { stderr: (m) => (reviewErr += m) },
      );
      expect(res.envelope?.truncatedWitnesses).toEqual([
        expect.objectContaining({
          label: "w1",
          outputTokens: 8190,
          reasoningTokens: 8150,
          maxOutputTokens: 8192,
          message: expect.stringContaining("reasoningTokens: 8150"),
        }),
      ]);
      expect(res.envelope?.truncatedWitnesses?.[0]?.message).toContain(
        "Output token budget exhausted",
      );
      expect(res.output).toContain("Output Truncation Warnings (finishReason: length)");
      expect(res.output).toContain("Output token budget exhausted");
      expect(res.output).toContain("reasoningTokens: 8150");
      expect(res.output).toContain("--max-output-tokens");
      expect(reviewErr).toContain("[truncated] [w1] Output token budget exhausted");
      expect((res.envelope?.ledger as any)?.quorum.answered).toBe(2);

      // Non-gating `ask` also surfaces truncation diagnostics when a witness hits length
      let askErr = "";
      const askRes = await handleAsk(
        {
          question: "Check truncation reporting",
          models: ["google/gemini-2.5-flash", "openai/gpt-4o-mini"],
        },
        {
          cwd: tmpDir,
          stdout: () => {},
          stderr: (m) => (askErr += m),
          env: { AI_GATEWAY_API_KEY: "test-key" },
          customCorroborate: ((opts: any) => {
            const w1 = makeStubModel(
              {
                label: "w1",
                scheme: "gateway",
                route: "google/gemini-2.5-flash",
                provider: "google",
                modelId: "gemini-2.5-flash",
              },
              "truncates",
            );
            const w2 = new MockLanguageModelV4({
              provider: "openai",
              modelId: "gpt-4o-mini",
              doGenerate: (async () => ({
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      confidence: "high",
                      contextSufficient: true,
                      answer: "Looks fine.",
                      caveatsAndAlternatives: "None",
                    }),
                  },
                ],
                finishReason: { unified: "stop", raw: "stop" },
                warnings: [],
                usage: {
                  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 20, text: 20, reasoning: 0 },
                },
                rawCall: { rawPrompt: null, rawSettings: {} },
              })) as any,
            });
            return corroborate({ ...opts, witnesses: { w1, w2 } });
          }) as any,
        },
      );
      expect(askRes.exitCode).toBe(0);
      expect(askRes.envelope?.truncatedWitnesses?.[0]?.reasoningTokens).toBe(8150);
      expect(askRes.output).toContain("reasoningTokens: 8150");
      expect(askErr).toContain("Output token budget exhausted");
    });

    it("warns when --max-output-tokens is explicitly set below 8192 on a reasoning model, and stays quiet for non-reasoning models", async () => {
      let reasoningErr = "";
      const reasoningDry = await handleReview(
        {
          patchFile: patchPath,
          dryRun: true,
          maxOutputTokens: 4096,
          models: ["google/gemini-2.5-flash", "openai/gpt-4o-mini"],
        },
        {
          cwd: tmpDir,
          stdout: () => {},
          stderr: (m) => (reasoningErr += m),
        },
      );
      expect(reasoningDry.exitCode).toBe(0);
      expect(reasoningErr).toContain(
        "--max-output-tokens (4096) is below 8192 for reasoning model(s)",
      );
      expect(reasoningErr).toContain("google/gemini-2.5-flash");

      let nonReasoningErr = "";
      const nonReasoningDry = await handleReview(
        {
          patchFile: patchPath,
          dryRun: true,
          maxOutputTokens: 4096,
          models: ["openai/gpt-4o-mini", "openai/gpt-4.1-mini"],
        },
        {
          cwd: tmpDir,
          stdout: () => {},
          stderr: (m) => (nonReasoningErr += m),
        },
      );
      expect(nonReasoningDry.exitCode).toBe(0);
      expect(nonReasoningErr).not.toContain("is below 8192 for reasoning model");
    });
  });

  describe("Fix 3: Verdict gate majority quorum, even-pool ties, and contextSufficient across N = 2, 3, 4, 5, 16", () => {
    it("N = 2: 2/2 blocks (unsuppressible), 1/2 tie -> review-required (suppressible), 0/2 -> clear", async () => {
      const bothBlock = await runContract(["always-blocks", "always-blocks"], {
        noEpistemicExit: true,
      });
      expect(bothBlock.exitCode).toBe(2);
      expect(bothBlock.envelope?.status).toBe("blocked");
      expect(bothBlock.envelope?.gate?.blocked).toBe(true);

      const tie = await runContract(["always-blocks", "never-blocks"]);
      expect(tie.exitCode).toBe(2);
      expect(tie.envelope?.status).toBe("review-required");
      expect(tie.envelope?.gate?.blocked).toBe(false);

      const tieSuppressed = await runContract(["always-blocks", "never-blocks"], {
        noEpistemicExit: true,
      });
      expect(tieSuppressed.exitCode).toBe(0);
      expect(tieSuppressed.envelope?.status).toBe("review-required");

      const clean = await runContract(["never-blocks", "never-blocks"]);
      expect(clean.exitCode).toBe(0);
      expect(clean.envelope?.status).toBe("clear");
    });

    it("N = 3: 2/3 blocks (unsuppressible), 1/3 -> review-required (gate.blocked: false, suppressible)", async () => {
      const majBlock = await runContract(["always-blocks", "always-blocks", "never-blocks"], {
        noEpistemicExit: true,
      });
      expect(majBlock.exitCode).toBe(2);
      expect(majBlock.envelope?.status).toBe("blocked");
      expect(majBlock.envelope?.gate?.blocked).toBe(true);

      const minSplit = await runContract(["always-blocks", "never-blocks", "never-blocks"]);
      expect(minSplit.exitCode).toBe(2);
      expect(minSplit.envelope?.status).toBe("review-required");
      expect(minSplit.envelope?.gate?.blocked).toBe(false);

      const minSuppressed = await runContract(["always-blocks", "never-blocks", "never-blocks"], {
        noEpistemicExit: true,
      });
      expect(minSuppressed.exitCode).toBe(0);
      expect(minSuppressed.envelope?.status).toBe("review-required");
    });

    it("N = 4: 2/4 tie -> review-required (not blocked), 3/4 -> blocked", async () => {
      const tie = await runContract([
        "always-blocks",
        "always-blocks",
        "never-blocks",
        "never-blocks",
      ]);
      expect(tie.exitCode).toBe(2);
      expect(tie.envelope?.status).toBe("review-required");
      expect(tie.envelope?.gate?.blocked).toBe(false);

      const maj = await runContract([
        "always-blocks",
        "always-blocks",
        "always-blocks",
        "never-blocks",
      ]);
      expect(maj.exitCode).toBe(2);
      expect(maj.envelope?.status).toBe("blocked");
      expect(maj.envelope?.gate?.blocked).toBe(true);
    });

    it("N = 5: 3/5 blocks, 2/5 -> review-required, 1 timeout + 1 invalid + 3 clean -> warnings/clear (exit 0)", async () => {
      const maj = await runContract([
        "always-blocks",
        "always-blocks",
        "always-blocks",
        "never-blocks",
        "never-blocks",
      ]);
      expect(maj.exitCode).toBe(2);
      expect(maj.envelope?.status).toBe("blocked");

      const min = await runContract([
        "always-blocks",
        "always-blocks",
        "never-blocks",
        "never-blocks",
        "never-blocks",
      ]);
      expect(min.exitCode).toBe(2);
      expect(min.envelope?.status).toBe("review-required");
      expect(min.envelope?.gate?.blocked).toBe(false);

      const degraded = await runContract([
        "times-out",
        "invalid-output",
        "never-blocks",
        "never-blocks",
        "never-blocks",
      ]);
      expect(degraded.exitCode).toBe(0);
      expect(degraded.envelope?.status).toBe("warnings");
    });

    it("N = 16: supports maximum SDK pool size without CLI-imposed cap", async () => {
      const behaviors: WitnessBehavior[] = Array.from({ length: 16 }, () => "never-blocks");
      const res = await runContract(behaviors, { maxConcurrency: 8 });
      expect(res.exitCode).toBe(0);
      expect(res.envelope?.status).toBe("clear");
      expect((res.envelope?.ledger as any)?.quorum.answered).toBe(16);
    });

    it("contextSufficient >= 50% escalates to review-required while < 50% yields warnings (exit 0)", async () => {
      // N = 2: 1/2 -> review-required (exit 2)
      const n2 = await runContract(["ctx-insufficient", "never-blocks"]);
      expect(n2.exitCode).toBe(2);
      expect(n2.envelope?.status).toBe("review-required");

      // N = 3: 2/3 -> review-required (exit 2); 1/3 -> warnings (exit 0)
      const n3Maj = await runContract(["ctx-insufficient", "ctx-insufficient", "never-blocks"]);
      expect(n3Maj.exitCode).toBe(2);
      expect(n3Maj.envelope?.status).toBe("review-required");

      const n3Min = await runContract(["ctx-insufficient", "never-blocks", "never-blocks"]);
      expect(n3Min.exitCode).toBe(0);
      expect(n3Min.envelope?.status).toBe("warnings");

      // N = 4: 2/4 -> review-required (exit 2); 1/4 -> warnings (exit 0)
      const n4Half = await runContract([
        "ctx-insufficient",
        "ctx-insufficient",
        "never-blocks",
        "never-blocks",
      ]);
      expect(n4Half.exitCode).toBe(2);
      expect(n4Half.envelope?.status).toBe("review-required");

      const n4Min = await runContract([
        "ctx-insufficient",
        "never-blocks",
        "never-blocks",
        "never-blocks",
      ]);
      expect(n4Min.exitCode).toBe(0);
      expect(n4Min.envelope?.status).toBe("warnings");
    });

    it("--gate-quorum override works and untrusted .dissentrc.json blocks gateQuorum", async () => {
      const anyOverride = await runContract(["always-blocks", "never-blocks", "never-blocks"], {
        gateQuorum: "any",
        noEpistemicExit: true,
      });
      expect(anyOverride.exitCode).toBe(2);
      expect(anyOverride.envelope?.status).toBe("blocked");
      expect(anyOverride.envelope?.gate?.rule?.quorum).toBe("any");

      // Untrusted repo config must block gateQuorum
      const cfgPath = path.join(tmpDir, ".dissentrc.json");
      fs.writeFileSync(cfgPath, JSON.stringify({ gateQuorum: "all" }), "utf8");
      const loaded = loadConfig({ cwd: tmpDir, repoRoot: tmpDir, trustRepoConfig: false });
      expect(loaded.config.gateQuorum).toBeUndefined();
      expect(loaded.configOverrides.some((m) => m.includes("[BLOCKED] gateQuorum"))).toBe(true);
    });

    it("security-audit preset: 1/3 high-vuln does not hard-block under default majority quorum", async () => {
      const res = await runContract(["sec-high-vuln", "sec-clean", "sec-clean"], {
        preset: "security-audit",
      });
      expect(res.envelope?.gate?.blocked).toBe(false);
      expect(res.envelope?.status).toBe("review-required");
      expect(res.exitCode).toBe(2);
    });
  });

  describe("Fix 4: Self-contradictory witnesses (monotonic safety: never drop blocking votes, never clear)", () => {
    it("N = 3: 3x weakensTests=true + hasBlockingIssue=false -> blocked even with --no-epistemic-exit", async () => {
      const res = await runContract(
        ["weakens-tests-not-blocking", "weakens-tests-not-blocking", "weakens-tests-not-blocking"],
        { noEpistemicExit: true },
      );
      expect(res.exitCode).toBe(2);
      expect(res.envelope?.status).toBe("blocked");
      expect(res.envelope?.gate?.blocked).toBe(true);
      expect(res.envelope?.gate?.triggeredBy).toEqual(["w1", "w2", "w3"]);
      expect(res.envelope?.consistencyWarnings?.length).toBe(3);
    });

    it("N = 3: 2x weakensTests=true + hasBlockingIssue=false + 1x clean -> blocked even with --no-epistemic-exit", async () => {
      const res = await runContract(
        ["weakens-tests-not-blocking", "weakens-tests-not-blocking", "never-blocks"],
        { noEpistemicExit: true },
      );
      expect(res.exitCode).toBe(2);
      expect(res.envelope?.status).toBe("blocked");
      expect(res.envelope?.gate?.blocked).toBe(true);
      expect(res.envelope?.gate?.triggeredBy).toEqual(["w1", "w2"]);
    });

    it("N = 2: 1x weakensTests=true + hasBlockingIssue=false + 1x clean -> not exit 0 under defaults", async () => {
      const res = await runContract(["weakens-tests-not-blocking", "never-blocks"]);
      expect(res.exitCode).toBe(2);
      expect(res.envelope?.status).toBe("insufficient-quorum");
      expect(res.envelope?.gate?.blocked).toBe(false);
      expect(res.envelope?.gate?.triggeredBy).toEqual(["w1"]);
    });

    it("N = 3: 1 contradictory witness (GLM cal-clean-3 pattern) cannot block alone under default majority", async () => {
      const res = await runContract(["contradicts-self", "never-blocks", "never-blocks"]);
      expect(res.envelope?.gate?.blocked).toBe(false);
      expect(res.envelope?.gate?.disqualifiedWitnesses).toEqual(["w1"]);
      expect(res.envelope?.consistencyWarnings?.length).toBeGreaterThan(0);
      // Critical split on securityConcern still surfaces as review-required (not silently clear)
      expect(res.envelope?.status).toBe("review-required");
      expect(res.exitCode).toBe(2);
    });

    it("N = 2: 1 contradictory non-gating witness cannot help clear -> insufficient-quorum (exit 2)", async () => {
      const res = await runContract(["contradicts-non-gating", "never-blocks"]);
      expect(res.envelope?.gate?.blocked).toBe(false);
      expect(res.envelope?.gate?.disqualifiedWitnesses).toEqual(["w1"]);
      expect(res.envelope?.status).toBe("insufficient-quorum");
      expect(res.exitCode).toBe(2);
    });

    it("N = 2: 2 contradictory non-gating witnesses cannot clear -> review-required (exit 2, never clear or all-failed)", async () => {
      const res = await runContract(["contradicts-non-gating", "contradicts-non-gating"]);
      expect(res.envelope?.gate?.blocked).toBe(false);
      expect(res.envelope?.gate?.disqualifiedWitnesses).toEqual(["w1", "w2"]);
      expect(res.envelope?.status).toBe("review-required");
      expect(res.exitCode).toBe(2);
    });

    it("N = 5: 4 contradictory non-gating + 1 clean -> insufficient-quorum (exit 2)", async () => {
      const res = await runContract([
        "contradicts-non-gating",
        "contradicts-non-gating",
        "contradicts-non-gating",
        "contradicts-non-gating",
        "never-blocks",
      ]);
      expect(res.envelope?.gate?.blocked).toBe(false);
      expect(res.envelope?.gate?.disqualifiedWitnesses).toEqual(["w1", "w2", "w3", "w4"]);
      expect(res.envelope?.status).toBe("insufficient-quorum");
      expect(res.exitCode).toBe(2);
    });

    it("security-audit: contradictory witness (hasVulnerability: false, severity: high) is excluded from clearing quorum", async () => {
      const res = await runContract(["sec-contradicts", "sec-clean", "sec-clean"], {
        preset: "security-audit",
        gateQuorum: "any",
      });
      expect(res.envelope?.gate?.blocked).toBe(false);
      expect(res.envelope?.gate?.disqualifiedWitnesses).toEqual(["w1"]);
      expect(res.envelope?.consistencyWarnings?.length).toBeGreaterThan(0);
    });
  });
});
