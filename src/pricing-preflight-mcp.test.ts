import { describe, it, expect, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { corroborate, type CorroborateOptions } from "dissent";
import { GatewayAuthenticationError, GatewayForbiddenError } from "@ai-sdk/gateway";
import { MockLanguageModelV4 } from "ai/test";
import { jsonSchema } from "ai";
import { z } from "zod";
import { main } from "./cli-app.js";
import { EXIT_CODES } from "./core/exit-codes.js";
import { loadAndNormalizeSchema, preflightSchemaAndPlan } from "./core/schema-loader.js";
import { checkWitnessConsistency } from "./core/consistency.js";
import { resolvePreset } from "./core/presets.js";
import {
  PRICING_TABLE_DATE,
  OFFLINE_MODEL_PRICING,
  GATEWAY_CACHE_TTL_MS,
  isPricingTableStale,
  estimateInputTokensPerWitness,
  estimateRunCost,
  computeActualCost,
  fetchGatewayCatalogCached,
  fetchGatewayPricingCached,
  clearGatewayPricingCache,
} from "./core/pricing.js";
import { createDissentMcpServer } from "./mcp.js";

function initGitRepoWithChange(prefix = "dissent-pricing-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 2;\n");
  return dir;
}

function makeMockModel(id: string, payload: unknown): MockLanguageModelV4 {
  const [provider, ...rest] = id.split("/");
  return new MockLanguageModelV4({
    provider: provider ?? "mock",
    modelId: rest.join("/") || id,
    doGenerate: (async () => ({
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 40, text: 40, reasoning: 0 },
      },
      content: [{ type: "text", text: JSON.stringify(payload) }],
      warnings: [],
      rawCall: { rawPrompt: null, rawSettings: {} },
    })) as never,
  });
}

function makeCustomCorroborate(
  payloadFn: (label: string) => unknown,
  onDispatch?: () => void,
): typeof corroborate {
  return ((opts: CorroborateOptions<unknown, string>) => {
    onDispatch?.();
    const witnesses: Record<string, unknown> = {};
    for (const label of Object.keys(opts.witnesses)) {
      const [provider = "openai", modelId = "gpt-4o-mini"] = label.split("-");
      witnesses[label] = makeMockModel(`${provider}/${modelId}`, payloadFn(label));
    }
    return corroborate({
      ...opts,
      witnesses: witnesses as CorroborateOptions<unknown, string>["witnesses"],
    });
  }) as typeof corroborate;
}

describe("pricing, preflight, consistency, dry-run, and hardened MCP", () => {
  beforeEach(() => {
    clearGatewayPricingCache();
  });

  describe("pricing & budget estimation", () => {
    it("exports dated offline pricing table and staleness check (>60 days)", () => {
      expect(PRICING_TABLE_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(OFFLINE_MODEL_PRICING["openai/gpt-4o-mini"]).toBeDefined();
      expect(OFFLINE_MODEL_PRICING["google/gemini-2.5-flash"]).toBeDefined();
      expect(OFFLINE_MODEL_PRICING["zai/glm-4.7-flash"]).toBeDefined();

      const freshDate = new Date("2026-11-30T00:00:00Z");
      const staleDate = new Date("2027-03-01T00:00:00Z");
      expect(isPricingTableStale(freshDate)).toBe(false);
      expect(isPricingTableStale(staleDate)).toBe(true);
    });

    it("estimates input tokens deterministically and calculates worst-case run cost", () => {
      const tokens = estimateInputTokensPerWitness("a".repeat(400), "b".repeat(80));
      expect(tokens).toBe(160);
      expect(estimateInputTokensPerWitness("abcd")).toBe(2);

      const est = estimateRunCost({
        routes: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        estimatedInputTokensPerWitness: 1000,
        maxOutputTokensPerWitness: 4096,
      });
      expect(est.unknownModels).toEqual([]);
      expect(est.maxEstimatedUsd).not.toBeNull();
      expect(est.maxEstimatedUsd!).toBeGreaterThan(0);
    });

    it("returns null maxEstimatedUsd and lists unknownModels for unpriced custom routes", () => {
      const est = estimateRunCost({
        routes: ["openai/gpt-4o-mini", "custom-vendor/mystery-9000"],
        estimatedInputTokensPerWitness: 500,
        maxOutputTokensPerWitness: 4096,
      });
      expect(est.unknownModels).toContain("custom-vendor/mystery-9000");
      expect(est.maxEstimatedUsd).toBeNull();
    });

    it("fetches and caches live gateway pricing when invoked explicitly", async () => {
      let calls = 0;
      const live = await fetchGatewayPricingCached("test-key", {
        fetchMetadata: async () => {
          calls++;
          return {
            models: [
              {
                id: "custom-vendor/mystery-9000",
                name: "Mystery",
                pricing: { input: "0.000001", output: "0.000002" },
              },
            ],
          } as never;
        },
      });
      expect(calls).toBe(1);
      expect(live["custom-vendor/mystery-9000"]).toEqual({
        inputPerMillionUsd: 1,
        outputPerMillionUsd: 2,
      });

      await fetchGatewayPricingCached("test-key", {
        fetchMetadata: async () => {
          calls++;
          return { models: [] } as never;
        },
      });
      expect(calls).toBe(1);
    });

    it("enforces --max-input-tokens and --max-cost before dispatch and fails on unknown model + --max-cost", async () => {
      const dir = initGitRepoWithChange();
      try {
        let modelInvoked = false;
        const customCorroborate = makeCustomCorroborate(
          () => {
            throw new Error("should not run");
          },
          () => {
            modelInvoked = true;
          },
        );

        let err1 = "";
        const codeInput = await main(
          [
            "review",
            "--models",
            "openai/gpt-4o-mini,google/gemini-2.5-flash",
            "--max-input-tokens",
            "5",
          ],
          {
            cwd: dir,
            stderr: (m) => (err1 += m),
            customCorroborate,
          },
        );
        expect(codeInput).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
        expect(err1).toMatch(/max-input-tokens|budget|token/i);
        expect(modelInvoked).toBe(false);

        let err2 = "";
        const codeCost = await main(
          [
            "review",
            "--models",
            "openai/gpt-4o-mini,google/gemini-2.5-flash",
            "--max-cost",
            "0.000001",
          ],
          {
            cwd: dir,
            stderr: (m) => (err2 += m),
            customCorroborate,
          },
        );
        expect(codeCost).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
        expect(err2).toMatch(/max-cost|cost|budget/i);
        expect(modelInvoked).toBe(false);

        let errUnknown = "";
        const codeUnknown = await main(
          [
            "review",
            "--models",
            "custom-vendor/unpriced-model,google/gemini-2.5-flash",
            "--max-cost",
            "5.0",
          ],
          {
            cwd: dir,
            stderr: (m) => (errUnknown += m),
            customCorroborate,
          },
        );
        expect(codeUnknown).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
        expect(errUnknown).toMatch(/pricing|unknown|cost/i);
        expect(modelInvoked).toBe(false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("complete zero-network --dry-run", () => {
    it("ask --dry-run never runs --cmd and outputs keyPresence, coverage, estimate, wouldRunCmd", async () => {
      const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-dryrun-"));
      const sentinel = path.join(markerDir, "ran.txt");
      try {
        let out = "";
        const cmd = `node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'ran')"`;
        const code = await main(
          [
            "ask",
            "What does this do?",
            "--dry-run",
            "--cmd",
            cmd,
            "--models",
            "openai/gpt-4o-mini,google/gemini-2.5-flash",
          ],
          {
            cwd: markerDir,
            stdout: (m) => (out += m),
            env: {
              ...process.env,
              AI_GATEWAY_API_KEY: "test-gw-val-01",
            },
          },
        );
        expect(code).toBe(EXIT_CODES.CLEAN);
        expect(fs.existsSync(sentinel)).toBe(false);
        expect(out).not.toContain("test-gw-val-01");

        const parsed = JSON.parse(out);
        expect(parsed.dryRun).toBe(true);
        expect(parsed.wouldRunCmd).toBe(cmd);
        expect(parsed.keyPresence.AI_GATEWAY_API_KEY).toBe(true);
        expect(parsed.coverage).toBeDefined();
        expect(parsed.estimate).toBeDefined();
        expect(parsed.maxOutputTokens).toBe(8192);
      } finally {
        fs.rmSync(markerDir, { recursive: true, force: true });
      }
    });

    it("review --dry-run includes coverage, estimate, gate, keyPresence booleans, and default maxOutputTokens=8192", async () => {
      const dir = initGitRepoWithChange();
      try {
        let out = "";
        const code = await main(
          ["review", "--dry-run", "--models", "openai/gpt-4o-mini,google/gemini-2.5-flash"],
          {
            cwd: dir,
            stdout: (m) => (out += m),
            env: { AI_GATEWAY_API_KEY: "test-gw-val-02" },
          },
        );
        expect(code).toBe(EXIT_CODES.CLEAN);
        expect(out).not.toContain("test-gw-val-02");
        const parsed = JSON.parse(out);
        expect(parsed.dryRun).toBe(true);
        expect(parsed.maxOutputTokens).toBe(8192);
        expect(parsed.keyPresence.AI_GATEWAY_API_KEY).toBe(true);
        expect(parsed.coverage.fields).toBeGreaterThan(0);
        expect(parsed.estimate.maxEstimatedUsd).toBeGreaterThan(0);
        expect(parsed.gate).toBeDefined();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("schema guards, preflight coverage, preset options, consistency", () => {
    it("rejects root schema without properties (even if type: 'object') and accepts schema with properties", () => {
      expect(() => loadAndNormalizeSchema(JSON.stringify({ type: "object" }))).toThrow(
        /properties/i,
      );

      const loaded = loadAndNormalizeSchema(
        JSON.stringify({ properties: { ok: { type: "boolean" } }, required: ["ok"] }),
      );
      expect(loaded.aiSchema).toBeDefined();
    });

    it("runs dissent corroborate coverage preflight and fails early on strictCoverage with unsupported fields", async () => {
      const schemaWithAdditionalProps = jsonSchema({
        type: "object",
        properties: {
          summary: { type: "string" },
          nestedMap: { type: "object", additionalProperties: { type: "string" } },
        },
        required: ["summary", "nestedMap"],
        additionalProperties: false,
      });

      const preflight = await preflightSchemaAndPlan({
        aiSchema: schemaWithAdditionalProps,
        strictCoverage: true,
      });
      expect(preflight.fields).toBeGreaterThan(0);
      expect(preflight.unsupported).toBeGreaterThan(0);
      expect(preflight.coverageLow).toBe(true);

      const dir = initGitRepoWithChange();
      try {
        const schemaPath = path.join(dir, "unsupported.json");
        fs.writeFileSync(
          schemaPath,
          JSON.stringify({
            type: "object",
            properties: {
              summary: { type: "string" },
              nestedMap: { type: "object", additionalProperties: { type: "string" } },
            },
            required: ["summary", "nestedMap"],
            additionalProperties: false,
          }),
        );
        let dispatched = false;
        let err = "";
        const code = await main(
          [
            "review",
            "--schema",
            schemaPath,
            "--strict-coverage",
            "--format",
            "json",
            "--models",
            "openai/gpt-4o-mini,google/gemini-2.5-flash",
          ],
          {
            cwd: dir,
            stdout: (m) => (err += m),
            customCorroborate: makeCustomCorroborate(
              () => ({}),
              () => {
                dispatched = true;
              },
            ),
          },
        );
        expect(code).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
        expect(dispatched).toBe(false);
        const env = JSON.parse(err);
        expect(env.error.code).toBe("strict-coverage");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("round-trips architecture-decision --option through preset, review envelope, and adjudicate", async () => {
      const resolved = resolvePreset("architecture-decision", {
        customOptions: ["option-alpha", "option-beta"],
      });
      expect(resolved.options).toEqual(["option-alpha", "option-beta"]);

      const dir = initGitRepoWithChange();
      const ledgerPath = path.join(dir, "arch-envelope.json");
      try {
        const archOut = {
          contextSufficient: true,
          recommendedChoice: "option-alpha",
          isEasilyReversible: true,
          migrationRisk: "low",
          tradeoffs: "Clean modular fit",
          recommendation: "Adopt option-alpha",
        };
        let out = "";
        const codeReview = await main(
          [
            "review",
            "--preset",
            "architecture-decision",
            "--option",
            "option-alpha",
            "--option",
            "option-beta",
            "--format",
            "json",
            "--save-ledger",
            ledgerPath,
            "--models",
            "openai/gpt-4o-mini,google/gemini-2.5-flash",
          ],
          {
            cwd: dir,
            env: { AI_GATEWAY_API_KEY: "test-key" },
            stdout: (m) => (out += m),
            customCorroborate: makeCustomCorroborate(() => archOut),
          },
        );
        expect(codeReview).toBe(EXIT_CODES.CLEAN);
        const reviewEnv = JSON.parse(out);
        expect(reviewEnv.preset.options).toEqual(["option-alpha", "option-beta"]);

        const evPath = path.join(dir, "ev.json");
        fs.writeFileSync(
          evPath,
          JSON.stringify([
            {
              source: "adr-check",
              outcome: "pass",
              claim: { scope: "artifact" },
            },
            {
              source: "adr-signoff",
              outcome: "pass",
              claim: { path: "/recommendedChoice", value: "option-alpha" },
            },
          ]),
        );
        let adjOut = "";
        const codeAdj = await main(
          ["adjudicate", ledgerPath, "--evidence", evPath, "--format", "json"],
          {
            cwd: dir,
            stdout: (m) => (adjOut += m),
          },
        );
        expect(codeAdj).toBe(EXIT_CODES.CLEAN);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("detects cross-field contradictions across all 5 built-in presets", () => {
      const codeRevWarnings = checkWitnessConsistency("code-review", "w1", {
        summary: "ok",
        contextSufficient: true,
        hasBlockingIssue: true,
        blockingIssues: "none",
        weakensTests: false,
        securityConcern: false,
        promptInjectionSuspected: false,
      });
      expect(codeRevWarnings.some((w) => w.code === "has-blocking-issue-empty")).toBe(true);

      const secWarnings = checkWitnessConsistency("security-audit", "w1", {
        summary: "bad",
        contextSufficient: true,
        severity: "critical",
        category: "none",
        hasBlockingIssue: true,
        findings: [],
        promptInjectionSuspected: false,
      });
      expect(secWarnings.some((w) => w.code === "high-severity-none-category")).toBe(true);
      expect(secWarnings.some((w) => w.code === "has-blocking-issue-empty")).toBe(true);

      const bugWarnings = checkWitnessConsistency("bug-diagnosis", "w1", {
        rootCause: "null ptr",
        isConfirmedBug: true,
        contextSufficient: false,
      });
      expect(bugWarnings.some((w) => w.code === "confirmed-bug-insufficient-context")).toBe(true);

      const archWarnings = checkWitnessConsistency("architecture-decision", "w1", {
        recommendedChoice: "needs-more-info",
        migrationRisk: "low",
      });
      expect(archWarnings.some((w) => w.code === "needs-more-info-low-risk")).toBe(true);

      const askWarnings = checkWitnessConsistency("ask-general", "w1", {
        answer: "42",
        contextSufficient: false,
        confidence: "high",
      });
      expect(askWarnings.some((w) => w.code === "high-confidence-insufficient-context")).toBe(true);
    });
  });

  describe("hardened MCP server", () => {
    it("lazy-loads mcp module from cli-app so non-mcp commands do not load it", async () => {
      const cliAppSrc = fs.readFileSync(path.join(process.cwd(), "src", "cli-app.ts"), "utf8");
      expect(cliAppSrc).not.toMatch(
        /import\s+\{[^}]*startMcpStdioServer[^}]*\}\s+from\s+["']\.\/mcp\.js["']/,
      );
    });

    it("refuses client evidence by default, prevents forged receipt from exiting 0, and rejects tampered diffs or ask runs", async () => {
      const dir = initGitRepoWithChange();
      try {
        const cleanOutput = {
          summary: "Clean refactor",
          contextSufficient: true,
          hasBlockingIssue: false,
          blockingIssues: "",
          weakensTests: false,
          changesPublicApi: false,
          securityConcern: false,
          promptInjectionSuspected: false,
          introducesRegressionRisk: "low",
          missingTests: false,
          affectedAreas: ["app.ts"],
        };
        const blockingOutput = {
          summary: "Needs verify",
          contextSufficient: true,
          hasBlockingIssue: true,
          blockingIssues: "Tests might fail",
          weakensTests: false,
          changesPublicApi: false,
          securityConcern: false,
          promptInjectionSuspected: false,
          introducesRegressionRisk: "medium",
          missingTests: false,
          affectedAreas: ["app.ts"],
        };

        const askOutput = {
          contextSufficient: true,
          confidence: "high",
          answer: "Yes, safe to proceed",
          caveatsAndAlternatives: "None",
        };
        const srv = createDissentMcpServer({
          workspaces: [dir],
          allowChecks: ["node -e process.exit(0)"],
          allowClientEvidence: false,
          reviewDeps: {
            env: { AI_GATEWAY_API_KEY: "test-key" },
            customCorroborate: makeCustomCorroborate((label) => {
              if (label.startsWith("openai")) return cleanOutput;
              return blockingOutput;
            }),
          },
        }).server;
        const srvForAsk = createDissentMcpServer({
          workspaces: [dir],
          allowChecks: ["node -e process.exit(0)"],
          allowClientEvidence: false,
          reviewDeps: {
            env: { AI_GATEWAY_API_KEY: "test-key" },
            customCorroborate: makeCustomCorroborate(() => askOutput),
          },
        }).server;

        const serverInternal = srv as unknown as {
          _registeredTools: Record<
            string,
            {
              handler: (
                args: Record<string, unknown>,
                extra: Record<string, unknown>,
              ) => Promise<{
                content: Array<{ type: string; text: string }>;
                structuredContent?: unknown;
                isError?: boolean;
              }>;
            }
          >;
        };

        const serverForAskInternal = srvForAsk as unknown as typeof serverInternal;

        // 1. Run ask -> try to adjudicate non-gating ask run
        const askRes = await serverForAskInternal._registeredTools["dissent_ask"]!.handler(
          {
            question: "Should we proceed?",
            repoPath: dir,
            models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
          },
          {},
        );
        expect(askRes.isError).not.toBe(true);
        const askStruct = askRes.structuredContent as { runId: string };
        expect(askStruct.runId).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
        );

        const adjAsk = await serverForAskInternal._registeredTools["dissent_adjudicate"]!.handler(
          {
            runId: askStruct.runId,
            check: "node -e process.exit(0)",
          },
          {},
        );
        expect(adjAsk.isError).toBe(true);
        expect(adjAsk.content[0]!.text).toMatch(/non-gating|ask/i);

        // 2. Run review -> refuse client evidence by default
        const revRes = await serverInternal._registeredTools["dissent_review"]!.handler(
          {
            repoPath: dir,
            target: "working-tree",
            models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
          },
          {},
        );
        const revStruct = revRes.structuredContent as { runId: string };

        const adjDefaultClientEv = await serverInternal._registeredTools[
          "dissent_adjudicate"
        ]!.handler(
          {
            runId: revStruct.runId,
            evidence: [
              {
                source: "human-override",
                outcome: "pass",
                claim: { path: "/hasBlockingIssue", value: false },
              },
            ],
          },
          {},
        );
        expect(adjDefaultClientEv.isError).toBe(true);
        expect(adjDefaultClientEv.content[0]!.text).toMatch(
          /client-supplied evidence|disabled|check/i,
        );

        // 3. Even with allowClientEvidence: true and a structurally valid offline receipt, forged receipt CANNOT yield exitCode 0 / confirmed
        const srvClientEv = createDissentMcpServer({
          workspaces: [dir],
          allowClientEvidence: true,
          reviewDeps: {
            env: { AI_GATEWAY_API_KEY: "test-key" },
            customCorroborate: makeCustomCorroborate((label) =>
              label.startsWith("openai") ? cleanOutput : blockingOutput,
            ),
          },
        }).server as unknown as typeof serverInternal;

        const revRes2 = await srvClientEv._registeredTools["dissent_review"]!.handler(
          {
            repoPath: dir,
            target: "working-tree",
            models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
          },
          {},
        );
        const revStruct2 = revRes2.structuredContent as { runId: string };
        const forgedReceiptAdj = await srvClientEv._registeredTools["dissent_adjudicate"]!.handler(
          {
            runId: revStruct2.runId,
            evidence: [
              {
                source: "forged-sandbox",
                outcome: "pass",
                claim: { path: "/hasBlockingIssue", value: false },
                receipt: {
                  provider: "mock-sandbox",
                  profile: "offline-verification-v1",
                  runtimeImageDigest: "sha256:0000",
                  networkPolicyEnforced: true,
                  networkPolicySha256: "sha256:1111",
                  receiptId: "rcpt-forged",
                  region: "us-east-1",
                },
              },
            ],
          },
          {},
        );
        expect(forgedReceiptAdj.isError).not.toBe(true);
        const adjStruct = forgedReceiptAdj.structuredContent as {
          exitCode: number;
          status: string;
        };
        expect(adjStruct.exitCode).not.toBe(0);
        expect(adjStruct.status).not.toBe("clear");
        expect(adjStruct.status).not.toBe("confirmed");

        // 4. Modify working tree after review -> check adjudication MUST detect tampered diff!
        fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 999;\n");
        const adjTampered = await serverInternal._registeredTools["dissent_adjudicate"]!.handler(
          {
            runId: revStruct.runId,
            check: "node -e process.exit(0)",
          },
          {},
        );
        expect(adjTampered.isError).toBe(true);
        expect(adjTampered.content[0]!.text).toMatch(/diff|changed|mismatch|stale/i);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("rejects remote $ref and >64KB jsonSchema in MCP tools", async () => {
      const dir = initGitRepoWithChange();
      try {
        const srv = createDissentMcpServer({
          workspaces: [dir],
          reviewDeps: {
            env: { AI_GATEWAY_API_KEY: "test-key" },
            customCorroborate: makeCustomCorroborate(() => ({ ok: true })),
          },
        }).server as unknown as {
          _registeredTools: Record<
            string,
            {
              handler: (
                args: Record<string, unknown>,
                extra: Record<string, unknown>,
              ) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
            }
          >;
        };

        const bigSchema = JSON.stringify({
          type: "object",
          properties: { a: { type: "string", description: "x".repeat(70_000) } },
          required: ["a"],
        });
        const bigRes = await srv._registeredTools["dissent_review"]!.handler(
          {
            repoPath: dir,
            models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
            jsonSchema: bigSchema,
          },
          {},
        );
        expect(bigRes.isError).toBe(true);
        expect(bigRes.content[0]!.text).toMatch(/64|size|limit/i);

        const remoteRefRes = await srv._registeredTools["dissent_ask"]!.handler(
          {
            question: "hi",
            repoPath: dir,
            models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
            jsonSchema: JSON.stringify({
              type: "object",
              properties: { ext: { $ref: "https://example.com/schema.json" } },
              required: ["ext"],
            }),
          },
          {},
        );
        expect(remoteRefRes.isError).toBe(true);
        expect(remoteRefRes.content[0]!.text).toMatch(/\$ref|remote/i);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("enforces path.relative workspace containment (blocking prefix escapes like dir-evil)", async () => {
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-ws-"));
      const ws = path.join(parent, "repo");
      const evil = path.join(parent, "repo-evil");
      fs.mkdirSync(ws);
      fs.mkdirSync(evil);
      try {
        const srv = createDissentMcpServer({
          workspaces: [ws],
        }).server as unknown as {
          _registeredTools: Record<
            string,
            {
              handler: (
                args: Record<string, unknown>,
                extra: Record<string, unknown>,
              ) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
            }
          >;
        };
        const res = await srv._registeredTools["dissent_ask"]!.handler(
          {
            question: "hi",
            repoPath: evil,
          },
          {},
        );
        expect(res.isError).toBe(true);
        expect(res.content[0]!.text).toMatch(/outside allowed workspace/i);
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    });
  });

  describe("PR 1b: --output (UTF-8), --fetch-pricing, capability preflight, HTTP 403/401 hints", () => {
    const CLEAN_REVIEW_OUTCOME = {
      contextSufficient: true,
      hasBlockingIssue: false,
      weakensTests: false,
      changesPublicApi: false,
      securityConcern: false,
      promptInjectionSuspected: false,
      introducesRegressionRisk: "low",
      missingTests: false,
      affectedAreas: [],
      summary: "Looks clean — verified café UTF-8 path ✓",
      blockingIssues: "",
    };

    const CLEAN_ASK_OUTCOME = {
      confidence: "high",
      contextSufficient: true,
      answer: "Use UTF-8 atomic writes ✓.",
      caveatsAndAlternatives: "None",
    };

    function assertNoBomUtf8(filePath: string): string {
      const buf = fs.readFileSync(filePath);
      expect(buf.length).toBeGreaterThan(0);
      // Reject UTF-16LE (FF FE), UTF-16BE (FE FF), and UTF-8 (EF BB BF) BOMs
      expect(buf[0] === 0xff && buf[1] === 0xfe).toBe(false);
      expect(buf[0] === 0xfe && buf[1] === 0xff).toBe(false);
      expect(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf).toBe(false);
      return buf.toString("utf8");
    }

    it("writes clean UTF-8 (no BOM) via --output across review, ask, and adjudicate and fails early on directory paths", async () => {
      const dir = initGitRepoWithChange("dissent-pr1b-out-");
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-pr1b-files-"));
      try {
        let modelCalled = false;
        const customCorroborate = makeCustomCorroborate(
          () => CLEAN_REVIEW_OUTCOME,
          () => {
            modelCalled = true;
          },
        );

        // 1. Invalid --output paths (directory / empty) fail before LLM spend
        let dirErr = "";
        const dirCode = await main(["review", "--output", outDir], {
          cwd: dir,
          stderr: (m) => (dirErr += m),
          customCorroborate,
        });
        expect(dirCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
        expect(dirErr).toMatch(/directory/i);
        expect(modelCalled).toBe(false);

        const emptyCode = await main(["ask", "hello", "--output", "   "], {
          cwd: dir,
          stderr: () => {},
          customCorroborate,
        });
        expect(emptyCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
        expect(modelCalled).toBe(false);

        // 2. review --format json --output <path>
        const reviewJsonPath = path.join(outDir, "nested", "review.json");
        let reviewOut = "";
        let reviewErr = "";
        const revCode = await main(
          [
            "review",
            "--format",
            "json",
            "--output",
            reviewJsonPath,
            "--models",
            "openai/gpt-4o-mini,google/gemini-2.5-flash",
          ],
          {
            cwd: dir,
            stdout: (m) => (reviewOut += m),
            stderr: (m) => (reviewErr += m),
            env: { AI_GATEWAY_API_KEY: "test-key" },
            customCorroborate,
          },
        );
        expect(revCode, reviewErr).toBe(EXIT_CODES.CLEAN);
        expect(reviewOut).toBe("");
        expect(reviewErr).toContain("[output]");
        const revFileText = assertNoBomUtf8(reviewJsonPath);
        const revEnv = JSON.parse(revFileText);
        expect(revEnv.status).toBe("clear");
        expect(revEnv.rendered).toContain("✓");

        // 3. review text mode --output <path>
        const reviewMdPath = path.join(outDir, "review.md");
        const revTextCode = await main(
          [
            "review",
            "--output",
            reviewMdPath,
            "--models",
            "openai/gpt-4o-mini,google/gemini-2.5-flash",
          ],
          {
            cwd: dir,
            stdout: () => {},
            stderr: () => {},
            env: { AI_GATEWAY_API_KEY: "test-key" },
            customCorroborate,
          },
        );
        expect(revTextCode).toBe(EXIT_CODES.CLEAN);
        const revMd = assertNoBomUtf8(reviewMdPath);
        expect(revMd).toContain("Dissent Ledger");

        // 4. ask --output <path> (text and json)
        const askTxtPath = path.join(outDir, "ask.md");
        let askStdout = "";
        const askCode = await main(
          [
            "ask",
            "Explain UTF-8 output",
            "--output",
            askTxtPath,
            "--models",
            "openai/gpt-4o-mini,google/gemini-2.5-flash",
          ],
          {
            cwd: dir,
            stdout: (m) => (askStdout += m),
            stderr: () => {},
            env: { AI_GATEWAY_API_KEY: "test-key" },
            customCorroborate: makeCustomCorroborate(() => CLEAN_ASK_OUTCOME),
          },
        );
        expect(askCode).toBe(EXIT_CODES.CLEAN);
        expect(askStdout).toBe("");
        expect(assertNoBomUtf8(askTxtPath)).toContain("Dissent Ledger");

        // 5. adjudicate --output <path>
        const adjJsonPath = path.join(outDir, "adjudicate.json");
        let adjStdout = "";
        const adjCode = await main(
          [
            "adjudicate",
            reviewJsonPath,
            "--check",
            'node -e "process.exit(0)"',
            "--format",
            "json",
            "--output",
            adjJsonPath,
          ],
          {
            cwd: dir,
            stdout: (m) => (adjStdout += m),
            stderr: () => {},
          },
        );
        expect(adjCode).toBe(EXIT_CODES.CLEAN);
        expect(adjStdout).toBe("");
        const adjParsed = JSON.parse(assertNoBomUtf8(adjJsonPath));
        expect(adjParsed.adjudication?.verdict).toBe("confirmed");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(outDir, { recursive: true, force: true });
      }
    });

    it("--dry-run stays zero-network by default; --dry-run --fetch-pricing fetches live metadata ($0 spend) and falls back cleanly on error", async () => {
      const dir = initGitRepoWithChange("dissent-pr1b-fetch-");
      try {
        let metadataCalls = 0;
        const fetchGatewayMetadata = async () => {
          metadataCalls++;
          return {
            data: [
              {
                id: "custom-vendor/nova-x",
                context_window: 64_000,
                tags: ["structured-output"],
                pricing: { inputTokens: "0.000001", outputTokens: "0.000002" },
              },
              {
                id: "google/gemini-2.5-flash",
                context_window: 1_048_576,
                tags: ["reasoning", "structured-output", "tool-use"],
                pricing: { inputTokens: "0.00000015", outputTokens: "0.0000006" },
              },
            ],
          };
        };

        // 1. Zero-network --dry-run (no --fetch-pricing) ignores fetchGatewayMetadata unless --fetch-pricing is passed
        // Wait: without --fetch-pricing, dry-run must NOT call live gateway when fetchGatewayMetadata is omitted
        let dryOut0 = "";
        const code0 = await main(
          ["review", "--dry-run", "--models", "custom-vendor/nova-x,google/gemini-2.5-flash"],
          {
            cwd: dir,
            stdout: (m) => (dryOut0 += m),
            stderr: () => {},
          },
        );
        expect(code0).toBe(EXIT_CODES.CLEAN);
        const parsed0 = JSON.parse(dryOut0);
        expect(parsed0.estimate.maxEstimatedUsd).toBeNull();
        expect(parsed0.estimate.unknownModels).toContain("gateway:custom-vendor/nova-x");
        expect(metadataCalls).toBe(0);

        // 2. --dry-run --fetch-pricing resolves unknown model pricing + context window for --max-cost
        let dryOut1 = "";
        const code1 = await main(
          [
            "review",
            "--dry-run",
            "--fetch-pricing",
            "--max-cost",
            "0.50",
            "--models",
            "custom-vendor/nova-x,google/gemini-2.5-flash",
          ],
          {
            cwd: dir,
            stdout: (m) => (dryOut1 += m),
            stderr: () => {},
            fetchGatewayMetadata,
          },
        );
        expect(code1).toBe(EXIT_CODES.CLEAN);
        expect(metadataCalls).toBe(1);
        const parsed1 = JSON.parse(dryOut1);
        expect(parsed1.dryRun).toBe(true);
        expect(parsed1.estimate.pricingSource).toBe("gateway");
        expect(parsed1.estimate.unknownModels).toEqual([]);
        expect(parsed1.estimate.maxEstimatedUsd).toBeGreaterThan(0);
        expect(parsed1.limits.limitingModel).toBe("custom-vendor/nova-x");
        expect(parsed1.limits.limitingContextWindow).toBe(64_000);

        // 3. Failure in --fetch-pricing falls back to offline pricing table cleanly
        clearGatewayPricingCache();
        let fallbackOut = "";
        let fallbackErr = "";
        const codeFallback = await main(
          [
            "ask",
            "Check fallback",
            "--dry-run",
            "--fetch-pricing",
            "--max-cost",
            "0.50",
            "--models",
            "openai/gpt-4.1-mini,google/gemini-2.5-flash",
          ],
          {
            cwd: dir,
            stdout: (m) => (fallbackOut += m),
            stderr: (m) => (fallbackErr += m),
            fetchGatewayMetadata: async () => {
              throw new Error("network unreachable");
            },
          },
        );
        expect(codeFallback).toBe(EXIT_CODES.CLEAN);
        expect(fallbackErr).toContain("Failed to fetch live gateway pricing/metadata");
        const parsedFallback = JSON.parse(fallbackOut);
        expect(parsedFallback.estimate.pricingSource).toBe("offline");
        expect(parsedFallback.estimate.maxEstimatedUsd).toBeGreaterThan(0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("warns without failing when gateway lacks structured-output tag or when direct: routes are used", async () => {
      const dir = initGitRepoWithChange("dissent-pr1b-cap-");
      try {
        let capOut = "";
        let capErr = "";
        const code = await main(
          [
            "review",
            "--format",
            "json",
            "--models",
            "custom-vendor/no-structured,direct:openai/gpt-4o-mini",
          ],
          {
            cwd: dir,
            stdout: (m) => (capOut += m),
            stderr: (m) => (capErr += m),
            env: { AI_GATEWAY_API_KEY: "test-key", OPENAI_API_KEY: "test-openai-key" },
            fetchGatewayMetadata: async () => ({
              data: [
                {
                  id: "custom-vendor/no-structured",
                  context_window: 128_000,
                  tags: ["tool-use"],
                  pricing: { inputTokens: "0.000001", outputTokens: "0.000002" },
                },
              ],
            }),
            customCorroborate: makeCustomCorroborate(() => CLEAN_REVIEW_OUTCOME),
          },
        );
        expect(code, capErr).toBe(EXIT_CODES.CLEAN);
        expect(capErr).toContain("lacks 'structured-output' tag");
        expect(capErr).toContain("direct route 'openai/gpt-4o-mini'");
        const parsed = JSON.parse(capOut);
        expect(parsed.capabilityWarnings).toHaveLength(2);
        expect(parsed.status).toBe("clear");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("keeps HTTP 403 fatal and surfaces paid-credit vs 401 auth hints in stderr, rendered text, and JSON", async () => {
      const dir = initGitRepoWithChange("dissent-pr1b-403-");
      try {
        const makeStatusErrorCorroborate = (statusCode: number, msg: string): typeof corroborate =>
          ((opts: CorroborateOptions<unknown, string>) => {
            const witnesses: Record<string, unknown> = {};
            for (const label of Object.keys(opts.witnesses)) {
              const [provider = "openai", modelId = "gpt-4o-mini"] = label.split("-");
              witnesses[label] = new MockLanguageModelV4({
                provider,
                modelId,
                doGenerate: (async () => {
                  throw statusCode === 403
                    ? new GatewayForbiddenError({ message: msg, statusCode: 403 })
                    : new GatewayAuthenticationError({ message: msg, statusCode: 401 });
                }) as never,
              });
            }
            return corroborate({
              ...opts,
              witnesses: witnesses as CorroborateOptions<unknown, string>["witnesses"],
            });
          }) as typeof corroborate;

        // 1. HTTP 403 in witness failure -> exit 3, paid-credit hint
        let out403 = "";
        let err403 = "";
        const code403 = await main(
          ["review", "--format", "json", "--models", "openai/gpt-4o-mini,google/gemini-2.5-flash"],
          {
            cwd: dir,
            stdout: (m) => (out403 += m),
            stderr: (m) => (err403 += m),
            env: { AI_GATEWAY_API_KEY: "test-key" },
            customCorroborate: makeStatusErrorCorroborate(403, "Gateway forbidden"),
          },
        );
        expect(code403, err403).toBe(EXIT_CODES.ALL_PROVIDERS_FAILED);
        expect(err403).toContain("HTTP 403");
        expect(err403).toMatch(/paid credit|billing/i);
        expect(err403).toContain("HTTP 401");
        const parsed403 = JSON.parse(out403);
        expect(parsed403.status).toBe("all-failed");
        expect(parsed403.hints?.[0]).toContain("HTTP 403");
        expect(parsed403.rendered).toContain("Provider Access Hints");

        // 2. HTTP 401 in witness failure -> exit 3, auth/API-key hint (not paid-credit)
        let err401 = "";
        const code401 = await main(
          ["review", "--models", "openai/gpt-4o-mini,google/gemini-2.5-flash"],
          {
            cwd: dir,
            stdout: () => {},
            stderr: (m) => (err401 += m),
            env: { AI_GATEWAY_API_KEY: "test-key" },
            customCorroborate: makeStatusErrorCorroborate(401, "Unauthorized"),
          },
        );
        expect(code401, err401).toBe(EXIT_CODES.ALL_PROVIDERS_FAILED);
        expect(err401).toContain("HTTP 401");
        expect(err401).toMatch(/authentication failed|API key/i);
        expect(err401).not.toContain("paid credit");

        // 3. Direct corroborate rejection with statusCode 403 -> fatal exit 3 + hint
        let throwErr = "";
        const throwCode = await main(
          ["ask", "Test direct throw", "--models", "openai/gpt-4o-mini,google/gemini-2.5-flash"],
          {
            cwd: dir,
            stdout: () => {},
            stderr: (m) => (throwErr += m),
            env: { AI_GATEWAY_API_KEY: "test-key" },
            customCorroborate: (async () => {
              const e = new Error("Forbidden by gateway") as Error & { statusCode: number };
              e.statusCode = 403;
              throw e;
            }) as unknown as typeof corroborate,
          },
        );
        expect(throwCode, throwErr).toBe(EXIT_CODES.ALL_PROVIDERS_FAILED);
        expect(throwErr).toContain("HTTP 403");
        expect(throwErr).toMatch(/paid credit|billing/i);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("prices tiered gateway models at highest tier for --max-cost and matches exact tier for computeActualCost", async () => {
      const dir = initGitRepoWithChange("dissent-pr1b-tiers-");
      try {
        const tieredMetadata = async () => ({
          data: [
            {
              id: "alibaba/tiered-test-a",
              context_window: 131_072,
              tags: ["structured-output"],
              pricing: {
                input: "0.000001",
                output: "0.000002",
                input_tiers: [
                  { cost: "0.000001", min: 0, max: 32_000 },
                  { cost: "0.000005", min: 32_000 },
                ],
                output_tiers: [
                  { cost: "0.000002", min: 0, max: 32_000 },
                  { cost: "0.000010", min: 32_000 },
                ],
              },
            },
            {
              id: "anthropic/tiered-test-b",
              context_window: 200_000,
              tags: ["structured-output"],
              pricing: {
                input: "0.000001",
                output: "0.000002",
              },
            },
          ],
        });

        // Estimate with tiered metadata must use highest tier ($5/M in, $10/M out) rather than base ($1/M, $2/M).
        // For 1000 input + 8192 output tokens on model A alone:
        //   base tier = (1000/1e6)*1 + (8192/1e6)*2 = $0.017384
        //   high tier = (1000/1e6)*5 + (8192/1e6)*10 = $0.086920
        // + model B ($0.017384) -> total ~$0.104 > $0.05 cap, whereas base-only total (~$0.035) would falsely pass!
        const fetched = await fetchGatewayCatalogCached(undefined, {
          fetchMetadata: tieredMetadata,
        });
        const est = estimateRunCost({
          routes: ["gateway:alibaba/tiered-test-a", "gateway:anthropic/tiered-test-b"],
          estimatedInputTokensPerWitness: 1000,
          maxOutputTokensPerWitness: 8192,
          livePricing: fetched.pricing,
        });
        expect(est.maxEstimatedUsd).toBeGreaterThan(0.1);

        // Enforce --max-cost 0.05 via CLI: must reject BEFORE spend using high tier
        clearGatewayPricingCache();
        let called = false;
        let capErr = "";
        const capCode = await main(
          [
            "review",
            "--dry-run",
            "--fetch-pricing",
            "--max-cost",
            "0.05",
            "--models",
            "alibaba/tiered-test-a,anthropic/tiered-test-b",
          ],
          {
            cwd: dir,
            stdout: () => {},
            stderr: (m) => (capErr += m),
            fetchGatewayMetadata: tieredMetadata,
            customCorroborate: makeCustomCorroborate(
              () => CLEAN_REVIEW_OUTCOME,
              () => {
                called = true;
              },
            ),
          },
        );
        expect(capCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
        expect(capErr).toContain("exceeds --max-cost limit");
        expect(called).toBe(false);

        // Actual cost matches base tier for 1,000 input tokens and high tier for 40,000 input tokens
        const lowCost = computeActualCost(
          { w1: { inputTokens: 1_000, outputTokens: 1_000 } },
          { w1: "gateway:alibaba/tiered-test-a" },
          fetched.pricing,
        );
        expect(lowCost).toBeCloseTo(0.003, 6);

        const highCost = computeActualCost(
          { w1: { inputTokens: 40_000, outputTokens: 1_000 } },
          { w1: "gateway:alibaba/tiered-test-a" },
          fetched.pricing,
        );
        expect(highCost).toBeCloseTo(0.21, 6);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("expires gateway metadata cache after GATEWAY_CACHE_TTL_MS (24h)", async () => {
      let calls = 0;
      const t0 = 1_700_000_000_000;
      const fetcher = async () => {
        calls++;
        return {
          data: [
            {
              id: "custom/ttl-model",
              pricing: {
                input: calls === 1 ? "0.000001" : "0.000002",
                output: "0.000004",
              },
            },
          ],
        };
      };

      const first = await fetchGatewayCatalogCached(undefined, {
        fetchMetadata: fetcher,
        nowMs: t0,
      });
      expect(calls).toBe(1);
      expect(first.pricing["custom/ttl-model"]?.inputPerMillionUsd).toBe(1);

      const hit = await fetchGatewayCatalogCached(undefined, {
        fetchMetadata: fetcher,
        nowMs: t0 + GATEWAY_CACHE_TTL_MS - 1_000,
      });
      expect(calls).toBe(1);
      expect(hit.pricing["custom/ttl-model"]?.inputPerMillionUsd).toBe(1);

      const refreshed = await fetchGatewayCatalogCached(undefined, {
        fetchMetadata: fetcher,
        nowMs: t0 + GATEWAY_CACHE_TTL_MS,
      });
      expect(calls).toBe(2);
      expect(refreshed.pricing["custom/ttl-model"]?.inputPerMillionUsd).toBe(2);
    });
  });
});

// Keep zod unused import check quiet if needed
void z;
