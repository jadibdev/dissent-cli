import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { corroborate } from "dissent";
import { MockLanguageModelV4 } from "ai/test";
import { main } from "./cli-app.js";
import { handleReview, handleAsk } from "./core/handlers.js";
import {
  OFFLINE_MODEL_PRICING,
  FALLBACK_MAX_CONTEXT_BYTES,
  FALLBACK_MAX_DIFF_BYTES,
  SOFT_SINGLE_PROMPT_CAP_BYTES,
  computePoolBudgets,
  computeContextLimitBytes,
  estimateInputTokensPerWitness,
} from "./core/pricing.js";
import { loadConfig } from "./core/config.js";
import { loadDiff, loadContext, extractAddedFilesFromDiff } from "./core/context-loader.js";
import { EXIT_CODES } from "./core/exit-codes.js";

function initGitRepo(dir: string): void {
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "existing.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
}

function makeMockModel(provider: string, modelId: string, payload: Record<string, unknown>) {
  return new MockLanguageModelV4({
    provider,
    modelId,
    doGenerate: (async () => ({
      content: [{ type: "text", text: JSON.stringify(payload) }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 40, text: 40, reasoning: 0 },
      },
      warnings: [],
      rawCall: { rawPrompt: null, rawSettings: {} },
    })) as any,
  });
}

const CLEAN_CODE_REVIEW = {
  summary: "Looks clean",
  hasBlockingIssue: false,
  blockingIssues: "",
  securityConcern: false,
  weakensTests: false,
  changesPublicApi: false,
  introducesRegressionRisk: "low",
  missingTests: false,
  affectedAreas: [],
  contextSufficient: true,
  promptInjectionSuspected: false,
};

function makeReviewDeps(
  cwd: string,
  opts: {
    onPrompt?: (prompt: string) => void;
    stderr?: (m: string) => void;
    stdout?: (m: string) => void;
  } = {},
) {
  return {
    cwd,
    stdout: opts.stdout ?? (() => {}),
    stderr: opts.stderr ?? (() => {}),
    env: { AI_GATEWAY_API_KEY: "test-key" },
    customCorroborate: ((corOpts: Parameters<typeof corroborate>[0]) => {
      if (opts.onPrompt && typeof corOpts.prompt === "string") {
        opts.onPrompt(corOpts.prompt);
      }
      const m1 = makeMockModel("openai", "gpt-4o-mini", CLEAN_CODE_REVIEW);
      const m2 = makeMockModel("google", "gemini-2.5-flash", CLEAN_CODE_REVIEW);
      return corroborate({
        ...corOpts,
        witnesses: { w1: m1, w2: m2 } as Parameters<typeof corroborate>[0]["witnesses"],
      });
    }) as typeof corroborate,
  };
}

describe("PR 2: dynamic pool limits, schema-aware token estimator & pure-addition dedupe", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-pr2-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("2.2: every OFFLINE_MODEL_PRICING entry declares a positive contextWindowTokens", () => {
    expect(OFFLINE_MODEL_PRICING["openai/gpt-4o-mini"]?.contextWindowTokens).toBe(128_000);
    expect(OFFLINE_MODEL_PRICING["google/gemini-2.5-flash"]?.contextWindowTokens).toBe(1_048_576);
    expect(OFFLINE_MODEL_PRICING["zai/glm-4.7-flash"]?.contextWindowTokens).toBe(128_000);

    for (const [id, entry] of Object.entries(OFFLINE_MODEL_PRICING)) {
      expect(entry.contextWindowTokens, `missing contextWindowTokens for ${id}`).toBeGreaterThan(0);
      expect(Number.isFinite(entry.contextWindowTokens)).toBe(true);
    }
  });

  it("2.2: estimateInputTokensPerWitness counts normalizedSchemaBytes/3 and preflightBudget enforces it", async () => {
    expect(estimateInputTokensPerWitness("a".repeat(300), "b".repeat(90))).toBe(130);
    expect(estimateInputTokensPerWitness("a".repeat(300), "b".repeat(90), 900)).toBe(430);

    initGitRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "existing.ts"), "export const v = 2;\n", "utf8");

    // Build a large valid JSON schema (~15 KB) whose normalizedSchemaBytes alone adds ~5,000 tokens
    const props: Record<string, { type: string; description: string }> = {};
    const required: string[] = [];
    for (let i = 0; i < 60; i++) {
      const k = `field_${i}`;
      props[k] = { type: "boolean", description: "x".repeat(200) };
      required.push(k);
    }
    const bigSchemaPath = path.join(tmpDir, "big-schema.json");
    fs.writeFileSync(
      bigSchemaPath,
      JSON.stringify({ type: "object", properties: props, required }),
      "utf8",
    );

    let errText = "";
    let dispatched = false;
    const res = await handleReview(
      {
        schema: bigSchemaPath,
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        maxInputTokens: 2000,
      },
      {
        cwd: tmpDir,
        stdout: () => {},
        stderr: (m) => (errText += m),
        env: { AI_GATEWAY_API_KEY: "test-key" },
        customCorroborate: (async () => {
          dispatched = true;
          throw new Error("should not dispatch");
        }) as unknown as typeof corroborate,
      },
    );

    expect(dispatched).toBe(false);
    expect(res.exitCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(errText).toMatch(/--max-input-tokens/i);
  });

  it("2.3: computePoolBudgets applies the exact formula, 300 KB soft cap, and 120 KB unknown/direct fallback", () => {
    const known = computePoolBudgets({
      routes: ["openai/gpt-4o-mini", "google/gemini-2.5-flash", "zai/glm-4.7-flash"],
      instructionsBytes: 600,
      normalizedSchemaBytes: 3000,
      maxOutputTokens: 4096,
    });
    expect(known.fallbackUsed).toBe(false);
    expect(known.limitingModel).toBe("openai/gpt-4o-mini");
    expect(known.limitingContextWindow).toBe(128_000);
    expect(known.instructionsTokens).toBe(200);
    expect(known.schemaTokens).toBe(1000);
    // safety = max(1024, ceil(0.10 * 128_000)) = 12_800
    // overhead = 200 + 1000 + 4096 + 12_800 = 18_096
    // inputBudgetBytes = (128_000 - 18_096) * 3 = 329_712
    expect(known.overheadTokens).toBe(18_096);
    expect(known.inputBudgetBytes).toBe(329_712);
    expect(known.diffLimitBytes).toBe(SOFT_SINGLE_PROMPT_CAP_BYTES);
    expect(computeContextLimitBytes(known, 50_000)).toBe(279_712);

    // Direct local model (ollama) triggers 120 KB diff + 120 KB independent context fallback + warning
    const directLocal = computePoolBudgets({
      routes: ["openai/gpt-4o-mini", "direct:ollama/qwen2.5-coder:7b"],
      instructionsBytes: 600,
      normalizedSchemaBytes: 3000,
      maxOutputTokens: 4096,
    });
    expect(directLocal.fallbackUsed).toBe(true);
    expect(directLocal.diffLimitBytes).toBe(FALLBACK_MAX_DIFF_BYTES);
    expect(directLocal.inputBudgetBytes).toBe(FALLBACK_MAX_DIFF_BYTES + FALLBACK_MAX_CONTEXT_BYTES);
    // A 110 KB diff on an unknown model must NOT starve context to 10 KB
    expect(computeContextLimitBytes(directLocal, 110_000)).toBe(FALLBACK_MAX_CONTEXT_BYTES);
    expect(directLocal.unknownWindowModels).toEqual(["direct:ollama/qwen2.5-coder:7b"]);
    expect(directLocal.warnings[0]).toContain(
      "unknown context window for direct:ollama/qwen2.5-coder:7b",
    );
    expect(directLocal.warnings[0]).toContain("120 KB fallback");
  });

  it("2.3: unknown-model fallback keeps independent 120 KB context budget on a 110 KB diff", async () => {
    initGitRepo(tmpDir);
    // Commit helper.ts (~28 KB) so it is context-only, not part of the working-tree diff
    const extraCtxBody = "export const ctxLine = 'y';\n".repeat(1000); // ~28 KB
    fs.writeFileSync(path.join(tmpDir, "helper.ts"), extraCtxBody, "utf8");
    execFileSync("git", ["add", "helper.ts"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "add helper"], { cwd: tmpDir, stdio: "ignore" });

    // ~108 KB modified diff on existing.ts (fits inside 120 KB diff fallback)
    const bigDiffBody =
      Array.from({ length: 1020 }, (_, i) => `export const d_${i} = "${"x".repeat(80)}";`).join(
        "\n",
      ) + "\n";
    fs.writeFileSync(path.join(tmpDir, "existing.ts"), bigDiffBody, "utf8");

    let dryOut = "";
    let dryErr = "";
    const code = await main(
      [
        "review",
        "--dry-run",
        "--models",
        "openai/gpt-4o-mini,direct:ollama/qwen2.5-coder:7b",
        "-f",
        "helper.ts",
      ],
      {
        cwd: tmpDir,
        stdout: (m) => (dryOut += m),
        stderr: (m) => (dryErr += m),
      },
    );
    expect(code).toBe(EXIT_CODES.CLEAN);
    const parsed = JSON.parse(dryOut);
    expect(parsed.limits.fallbackUsed).toBe(true);
    expect(parsed.diff.totalBytes).toBeGreaterThan(100_000);
    expect(parsed.diff.totalBytes).toBeLessThan(FALLBACK_MAX_DIFF_BYTES);
    expect(parsed.limits.diffLimitBytes).toBe(FALLBACK_MAX_DIFF_BYTES);
    expect(parsed.limits.contextLimitBytes).toBe(FALLBACK_MAX_CONTEXT_BYTES);
    expect(parsed.contextFiles).toContain("helper.ts");
    expect(parsed.contextBytes).toBeGreaterThan(20_000);
    expect(dryErr).toContain("[limits] unknown context window for direct:ollama/qwen2.5-coder:7b");
  });

  it("2.1 & 2.3: surviving routes after --author-model exclusion drive the pool window and --max-diff-bytes clamp", async () => {
    initGitRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "existing.ts"), "export const v = 2;\n", "utf8");

    // Without author exclusion, gpt-4o-mini (128k) limits pool; --max-diff-bytes 500000 clamps to inputBudgetBytes (~328 KB)
    let outWithoutExcl = "";
    let errWithoutExcl = "";
    const code1 = await main(
      [
        "review",
        "--dry-run",
        "--models",
        "openai/gpt-4o-mini,google/gemini-2.5-flash,google/gemini-2.5-pro",
        "--max-diff-bytes",
        "500000",
      ],
      {
        cwd: tmpDir,
        stdout: (m) => (outWithoutExcl += m),
        stderr: (m) => (errWithoutExcl += m),
      },
    );
    expect(code1).toBe(EXIT_CODES.CLEAN);
    const parsed1 = JSON.parse(outWithoutExcl);
    expect(parsed1.limits.limitingModel).toBe("openai/gpt-4o-mini");
    expect(parsed1.limits.limitingContextWindow).toBe(128_000);
    expect(parsed1.limits.diffLimitBytes).toBe(parsed1.limits.inputBudgetBytes);
    expect(parsed1.limits.diffLimitBytes).toBeLessThan(500_000);
    expect(errWithoutExcl).toContain("[limits]");
    expect(errWithoutExcl).toContain("clamping");

    // With --author-model openai/gpt-4o-mini, surviving pool is 1M-window Gemini models -> 500,000 is allowed unclamped!
    let outWithExcl = "";
    let errWithExcl = "";
    const code2 = await main(
      [
        "review",
        "--dry-run",
        "--models",
        "openai/gpt-4o-mini,google/gemini-2.5-flash,google/gemini-2.5-pro",
        "--author-model",
        "openai/gpt-4o-mini",
        "--max-diff-bytes",
        "500000",
      ],
      {
        cwd: tmpDir,
        stdout: (m) => (outWithExcl += m),
        stderr: (m) => (errWithExcl += m),
      },
    );
    expect(code2).toBe(EXIT_CODES.CLEAN);
    const parsed2 = JSON.parse(outWithExcl);
    expect(parsed2.limits.limitingModel).toBe("google/gemini-2.5-flash");
    expect(parsed2.limits.limitingContextWindow).toBe(1_048_576);
    expect(parsed2.limits.diffLimitBytes).toBe(500_000);
    expect(errWithExcl).not.toContain("[limits]");

    // --allow-truncate NEVER disables the pool safety ceiling: --max-diff-bytes 2000000 and
    // --max-context-bytes 2000000 still clamp to the 128k pool budget with [limits] warnings.
    let outAllowTrunc = "";
    let errAllowTrunc = "";
    const code3 = await main(
      [
        "review",
        "--dry-run",
        "--models",
        "openai/gpt-4o-mini,google/gemini-2.5-flash",
        "--max-diff-bytes",
        "2000000",
        "--max-context-bytes",
        "2000000",
        "--allow-truncate",
      ],
      {
        cwd: tmpDir,
        stdout: (m) => (outAllowTrunc += m),
        stderr: (m) => (errAllowTrunc += m),
      },
    );
    expect(code3).toBe(EXIT_CODES.CLEAN);
    const parsed3 = JSON.parse(outAllowTrunc);
    expect(parsed3.limits.diffLimitBytes).toBe(parsed3.limits.inputBudgetBytes);
    expect(parsed3.limits.diffLimitBytes).toBeLessThan(500_000);
    expect(parsed3.limits.contextLimitBytes).toBeLessThanOrEqual(parsed3.limits.inputBudgetBytes);
    expect(errAllowTrunc).toContain("[limits] --max-diff-bytes (2000000)");
    expect(errAllowTrunc).toContain("[limits] --max-context-bytes (2000000)");
  });

  it("2.3: untrusted .dissentrc.json acts strictly as Math.min(untrusted, computedPoolLimit) and cannot raise above global or pool ceiling", async () => {
    initGitRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "existing.ts"), "export const v = 2;\n", "utf8");

    // 1. Untrusted repo config tries to set maxDiffBytes=500000 on an unknown/direct pool (120 KB limit)
    fs.writeFileSync(
      path.join(tmpDir, ".dissentrc.json"),
      JSON.stringify({ maxDiffBytes: 500_000, maxContextBytes: 500_000 }),
      "utf8",
    );

    let out1 = "";
    let err1 = "";
    const code1 = await main(
      ["review", "--dry-run", "--models", "openai/gpt-4o-mini,direct:ollama/llama3"],
      {
        cwd: tmpDir,
        homeDir: path.join(tmpDir, "empty-home"),
        stdout: (m) => (out1 += m),
        stderr: (m) => (err1 += m),
      },
    );
    expect(code1).toBe(EXIT_CODES.CLEAN);
    const parsed1 = JSON.parse(out1);
    expect(parsed1.limits.fallbackUsed).toBe(true);
    expect(parsed1.limits.diffLimitBytes).toBe(FALLBACK_MAX_DIFF_BYTES);
    expect(parsed1.limits.contextLimitBytes).toBeLessThanOrEqual(FALLBACK_MAX_DIFF_BYTES);
    expect(err1).toContain("[limits] unknown context window for direct:ollama/llama3");
    expect(err1).toContain("[BLOCKED] maxDiffBytes");

    // 2. Untrusted repo config lowers maxDiffBytes to 40,000 -> permitted without blocking
    fs.writeFileSync(
      path.join(tmpDir, ".dissentrc.json"),
      JSON.stringify({ maxDiffBytes: 40_000 }),
      "utf8",
    );
    let out2 = "";
    let err2 = "";
    const code2 = await main(
      ["review", "--dry-run", "--models", "openai/gpt-4o-mini,google/gemini-2.5-flash"],
      {
        cwd: tmpDir,
        homeDir: path.join(tmpDir, "empty-home"),
        stdout: (m) => (out2 += m),
        stderr: (m) => (err2 += m),
      },
    );
    expect(code2).toBe(EXIT_CODES.CLEAN);
    const parsed2 = JSON.parse(out2);
    expect(parsed2.limits.diffLimitBytes).toBe(40_000);
    expect(err2).not.toContain("[BLOCKED] maxDiffBytes");

    // 3. loadConfig respects lower globalConfig ceiling when untrusted repo tries to raise it
    const globalCfg = path.join(tmpDir, "global-config.json");
    fs.writeFileSync(globalCfg, JSON.stringify({ maxDiffBytes: 180_000 }), "utf8");
    fs.writeFileSync(
      path.join(tmpDir, ".dissentrc.json"),
      JSON.stringify({ maxDiffBytes: 250_000 }),
      "utf8",
    );
    const loaded = loadConfig({
      cwd: tmpDir,
      repoRoot: tmpDir,
      globalConfigPath: globalCfg,
      trustRepoConfig: false,
    });
    expect(loaded.config.maxDiffBytes).toBe(180_000);
    expect(loaded.configOverrides.some((o) => o.includes("[BLOCKED] maxDiffBytes"))).toBe(true);

    // 4. Trusted global maxDiffBytes=500000 is preserved when untrusted repo config doesn't touch maxDiffBytes
    const fakeHome = path.join(tmpDir, "trusted-home");
    fs.mkdirSync(path.join(fakeHome, ".config", "dissent"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".config", "dissent", "config.json"),
      JSON.stringify({ maxDiffBytes: 500_000 }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".dissentrc.json"),
      JSON.stringify({ format: "json" }),
      "utf8",
    );
    let out4 = "";
    let err4 = "";
    const code4 = await main(
      ["review", "--dry-run", "--models", "google/gemini-2.5-flash,google/gemini-2.5-pro"],
      {
        cwd: tmpDir,
        homeDir: fakeHome,
        stdout: (m) => (out4 += m),
        stderr: (m) => (err4 += m),
      },
    );
    expect(code4).toBe(EXIT_CODES.CLEAN);
    const parsed4 = JSON.parse(out4);
    expect(parsed4.limits.diffLimitBytes).toBe(500_000);
    expect(err4).not.toContain("[BLOCKED] maxDiffBytes");
  });

  it("2.3 & §5: over-limit exit-2 stderr, reviewCoverage, and --dry-run overrun report limitingModel and limitingContextWindow", async () => {
    initGitRepo(tmpDir);
    const bigBody =
      Array.from({ length: 200 }, (_, i) => `export const line_${i} = "${"a".repeat(80)}";`).join(
        "\n",
      ) + "\n";
    fs.writeFileSync(path.join(tmpDir, "existing.ts"), bigBody, "utf8");

    // 1. Over-limit without --allow-truncate: exit 2 with limitingModel + 128k tokens in stderr and reviewCoverage
    let errMsg = "";
    const abortRes = await handleReview(
      {
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        maxDiffBytes: 1000,
        format: "json",
      },
      makeReviewDeps(tmpDir, { stderr: (m) => (errMsg += m) }),
    );
    expect(abortRes.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
    expect(errMsg).toContain("(limited by openai/gpt-4o-mini, 128k tokens)");
    expect(abortRes.envelope?.reviewCoverage?.limitingModel).toBe("openai/gpt-4o-mini");
    expect(abortRes.envelope?.reviewCoverage?.limitingContextWindow).toBe(128_000);

    // 2. --dry-run on over-limit diff exits 0 and surfaces explicit overrun in limits block
    let dryOut = "";
    const dryCode = await main(
      [
        "review",
        "--dry-run",
        "--models",
        "openai/gpt-4o-mini,google/gemini-2.5-flash",
        "--max-diff-bytes",
        "1000",
      ],
      {
        cwd: tmpDir,
        stdout: (m) => (dryOut += m),
      },
    );
    expect(dryCode).toBe(EXIT_CODES.CLEAN);
    const dryParsed = JSON.parse(dryOut);
    expect(dryParsed.limits.limitingModel).toBe("openai/gpt-4o-mini");
    expect(dryParsed.limits.limitingContextWindow).toBe(128_000);
    expect(dryParsed.limits.diffLimitBytes).toBe(1000);
    expect(dryParsed.limits.schemaTokens).toBeGreaterThan(0);
    expect(dryParsed.limits.wouldTruncateDiff).toBe(true);
    expect(dryParsed.limits.diffOverrunBytes).toBe(dryParsed.diff.totalBytes - 1000);
    expect(dryParsed.limits.diffOverrunBytes).toBeGreaterThan(0);

    // 3. Normal review populates reviewCoverage.limitingModel and limitingContextWindow
    const okRes = await handleReview(
      {
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "json",
      },
      makeReviewDeps(tmpDir),
    );
    expect(okRes.exitCode).toBe(EXIT_CODES.CLEAN);
    expect(okRes.envelope?.reviewCoverage?.limitingModel).toBe("openai/gpt-4o-mini");
    expect(okRes.envelope?.reviewCoverage?.limitingContextWindow).toBe(128_000);

    // 4. ask --dry-run also surfaces limits block
    let askOut = "";
    const askCode = await handleAsk(
      {
        question: "Summarize the module",
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        dryRun: true,
      },
      { cwd: tmpDir, stdout: (m) => (askOut += m), stderr: () => {} },
    );
    expect(askCode.exitCode).toBe(EXIT_CODES.CLEAN);
    const askParsed = JSON.parse(askOut);
    expect(askParsed.limits.limitingModel).toBe("openai/gpt-4o-mini");
    expect(askParsed.limits.limitingContextWindow).toBe(128_000);
    expect(askParsed.limits.schemaTokens).toBeGreaterThan(0);
    expect(askParsed.limits.contextLimitBytes).toBeGreaterThan(0);
  });

  it("2.4: skips 2x attachment of pure-addition files (--- /dev/null) unless explicitly passed via -f, and resists hunk-body spoofing", async () => {
    initGitRepo(tmpDir);

    // Modify existing.ts (including deleting a line that literally reads "-- /dev/null" in a follow-up test)
    fs.writeFileSync(
      path.join(tmpDir, "existing.ts"),
      "export const v = 2;\n// modified\n",
      "utf8",
    );
    // Create a brand new tracked staged file AND a brand new untracked file
    fs.writeFileSync(
      path.join(tmpDir, "brand-new.ts"),
      "export const brandNew = 'UNIQUE_ADDED_BODY';\n",
      "utf8",
    );
    execFileSync("git", ["add", "brand-new.ts"], { cwd: tmpDir, stdio: "ignore" });
    fs.writeFileSync(
      path.join(tmpDir, "untracked-new.ts"),
      "export const untracked = 'UNIQUE_UNTRACKED_BODY';\n",
      "utf8",
    );

    const diffRes = loadDiff({ cwd: tmpDir });
    expect(diffRes.changedFiles).toContain("existing.ts");
    expect(diffRes.changedFiles).toContain("brand-new.ts");
    expect(diffRes.changedFiles).toContain("untracked-new.ts");
    expect(diffRes.addedFiles).toContain("brand-new.ts");
    expect(diffRes.addedFiles).toContain("untracked-new.ts");
    expect(diffRes.addedFiles).not.toContain("existing.ts");

    // 1. Implicit changed-files mode: attaches existing.ts ONLY, skips brand-new.ts and untracked-new.ts
    const ctxImplicit = loadContext({
      cwd: tmpDir,
      changedFiles: diffRes.changedFiles,
      addedFiles: diffRes.addedFiles,
    });
    expect(ctxImplicit.contextFiles).toEqual(["existing.ts"]);
    expect(ctxImplicit.contextText).not.toContain("UNIQUE_ADDED_BODY");
    expect(ctxImplicit.contextText).not.toContain("UNIQUE_UNTRACKED_BODY");
    expect(ctxImplicit.omittedFiles).not.toContain("brand-new.ts");
    expect(ctxImplicit.unavailableContextFiles).not.toContain("brand-new.ts");

    // 2. Explicit -f brand-new.ts overrides skip and attaches it
    const ctxExplicit = loadContext({
      cwd: tmpDir,
      files: ["brand-new.ts"],
      changedFiles: diffRes.changedFiles,
      addedFiles: diffRes.addedFiles,
    });
    expect(ctxExplicit.contextFiles).toContain("brand-new.ts");
    expect(ctxExplicit.contextFiles).toContain("existing.ts");
    expect(ctxExplicit.contextFiles).not.toContain("untracked-new.ts");

    // 3. End-to-end handleReview does not duplicate brand-new.ts inside CONTEXT_FILES
    const prompts: string[] = [];
    const revRes = await handleReview(
      {
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "json",
      },
      makeReviewDeps(tmpDir, { onPrompt: (p) => prompts.push(p) }),
    );
    expect(revRes.exitCode).toBe(EXIT_CODES.CLEAN);
    expect(revRes.envelope?.contextFiles).toEqual(["existing.ts"]);
    expect(prompts.length).toBeGreaterThan(0);
    // Present once (in CODE_DIFF), not duplicated in CONTEXT_FILES
    const firstPrompt = prompts[0]!;
    const occurrences = firstPrompt.split("UNIQUE_ADDED_BODY").length - 1;
    expect(occurrences).toBe(1);

    // 4. Anti-spoofing: a modified file whose hunk deletes literal "-- /dev/null" (rendered as "--- /dev/null")
    // MUST NOT be misclassified as a pure addition.
    const spoofDiff = [
      "diff --git a/docs.md b/docs.md",
      "index 1111111..2222222 100644",
      "--- a/docs.md",
      "+++ b/docs.md",
      "@@ -1,2 +1,2 @@",
      "--- /dev/null",
      "+-- /dev/stdout",
      "",
    ].join("\n");
    expect(extractAddedFilesFromDiff(spoofDiff)).toEqual([]);
  });
});
