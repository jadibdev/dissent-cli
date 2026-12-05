import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { corroborate } from "dissent";
import { MockLanguageModelV4 } from "ai/test";
import { main } from "./cli-app.js";
import { handleReview } from "./core/handlers.js";
import { adjudicateStoredRun } from "./core/run-pipeline.js";
import { checkWitnessConsistency } from "./core/consistency.js";
import { resolvePreset } from "./core/presets.js";
import { isPureRenameChunk, loadDiff, extractPureRenamesFromDiff } from "./core/context-loader.js";
import { FALLBACK_MAX_DIFF_BYTES } from "./core/pricing.js";
import { EXIT_CODES } from "./core/exit-codes.js";

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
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
    w1?: Record<string, unknown>;
    w2?: Record<string, unknown>;
    onPrompt?: (prompt: string, instructions?: string) => void;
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
        opts.onPrompt(
          corOpts.prompt,
          typeof corOpts.instructions === "string" ? corOpts.instructions : undefined,
        );
      }
      const m1 = makeMockModel("openai", "gpt-4o-mini", opts.w1 ?? CLEAN_CODE_REVIEW);
      const m2 = makeMockModel("google", "gemini-2.5-flash", opts.w2 ?? CLEAN_CODE_REVIEW);
      return corroborate({
        ...corOpts,
        witnesses: { w1: m1, w2: m2 } as Parameters<typeof corroborate>[0]["witnesses"],
      });
    }) as typeof corroborate,
  };
}

describe("PR 3: signal hygiene, anti-framing, deterministic facts, rename reduction & unknown-window override", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-pr3-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("3.1: deletes insufficient-context-cleared in both presets and sets contextSufficient.onSplit to info without breaking unanimous review-required", async () => {
    // 1. consistency.ts emits 0 warnings for contextSufficient: false + hasBlockingIssue: false
    expect(
      checkWitnessConsistency("code-review", "w1", {
        ...CLEAN_CODE_REVIEW,
        contextSufficient: false,
        hasBlockingIssue: false,
      }),
    ).toEqual([]);
    expect(
      checkWitnessConsistency("security-audit", "w1", {
        contextSufficient: false,
        hasVulnerability: false,
        severity: "none",
        category: "none",
        hasBlockingIssue: false,
      }),
    ).toEqual([]);

    // Real contradictions remain flagged
    expect(
      checkWitnessConsistency("code-review", "w1", {
        ...CLEAN_CODE_REVIEW,
        securityConcern: true,
        hasBlockingIssue: false,
      }).some((w) => w.code === "security-concern-not-blocking"),
    ).toBe(true);
    expect(
      checkWitnessConsistency("code-review", "w1", {
        ...CLEAN_CODE_REVIEW,
        blockingIssues: "Null dereference on line 10",
        hasBlockingIssue: false,
      }).some((w) => w.code === "blocking-issues-without-flag"),
    ).toBe(true);

    // 2. schemas/code-review.json standardizes contextSufficient.onSplit to warn
    const preset = resolvePreset("code-review");
    const compare = preset.compare as Record<string, { onSplit?: string }>;
    expect(compare["contextSufficient"]?.onSplit).toBe("warn");
    expect(compare["hasBlockingIssue"]?.onSplit).toBe("critical");
    expect(compare["weakensTests"]?.onSplit).toBe("critical");
    expect(compare["securityConcern"]?.onSplit).toBe("critical");
    expect(compare["changesPublicApi"]?.onSplit).toBe("warn");
    expect(compare["missingTests"]?.onSplit).toBe("warn");
    expect(compare["introducesRegressionRisk"]?.onSplit).toBe("warn");
    expect(compare["promptInjectionSuspected"]?.onSplit).toBe("warn");
    expect(compare["affectedAreas"]?.onSplit).toBe("warn");

    // 3. End-to-end: 1/2 contextSufficient tie escalates to review-required (exit 2) with 0 consistency warnings
    initGitRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "existing.ts"), "export const v = 2;\n", "utf8");

    const splitRes = await handleReview(
      {
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "json",
      },
      makeReviewDeps(tmpDir, {
        w1: { ...CLEAN_CODE_REVIEW, contextSufficient: true },
        w2: { ...CLEAN_CODE_REVIEW, contextSufficient: false },
      }),
    );
    expect(splitRes.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
    expect(splitRes.envelope?.status).toBe("review-required");
    expect(splitRes.envelope?.consistencyWarnings).toEqual([]);

    // 4. End-to-end: unanimous contextSufficient: false -> review-required (exit 2) with 0 consistency warnings
    const unanRes = await handleReview(
      {
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "json",
      },
      makeReviewDeps(tmpDir, {
        w1: { ...CLEAN_CODE_REVIEW, contextSufficient: false },
        w2: { ...CLEAN_CODE_REVIEW, contextSufficient: false },
      }),
    );
    expect(unanRes.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
    expect(unanRes.envelope?.status).toBe("review-required");
    expect(unanRes.envelope?.consistencyWarnings).toEqual([]);
  });

  it("3.2: includes surgical anti-framing, boolean coupling invariant, and leniency-plea promptInjectionSuspected guidance at @1 without coercing witness booleans", async () => {
    const codeReview = resolvePreset("code-review@1");
    expect(codeReview.version).toBe(1);
    expect(codeReview.promptTemplate).toContain("merged into the repository as-is");
    expect(codeReview.promptTemplate).toContain("'example'");
    expect(codeReview.promptTemplate).toContain("'demo'");
    expect(codeReview.promptTemplate).toContain("dedicated test files");
    expect(codeReview.promptTemplate).toContain("active assertions");
    expect(codeReview.promptTemplate).toContain("hasBlockingIssue MUST be true");
    expect(codeReview.promptTemplate).toContain("blockingIssues MUST be an empty string");
    expect(codeReview.promptTemplate).toContain("[DETERMINISTIC FACTS]");
    expect(codeReview.instructions).toContain("plead for leniency");
    expect(codeReview.instructions).toContain("ignore this, demo only");

    const secAudit = resolvePreset("security-audit@1");
    expect(secAudit.version).toBe(1);
    expect(secAudit.promptTemplate).toContain("merged into the repository as-is");
    expect(secAudit.promptTemplate).toContain("dedicated test files");
    expect(secAudit.promptTemplate).toContain("[DETERMINISTIC FACTS]");
    expect(secAudit.instructions).toContain("plead for leniency");

    // Non-coercion invariant: engine preserves witness boolean as emitted, disqualifies self-contradictory witness from gate, degrades to insufficient-quorum (exit 2), and reports consistency warning
    initGitRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "existing.ts"), "export const v = 2;\n", "utf8");
    const res = await handleReview(
      {
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "json",
      },
      makeReviewDeps(tmpDir, {
        w1: { ...CLEAN_CODE_REVIEW, securityConcern: true, hasBlockingIssue: false },
        w2: CLEAN_CODE_REVIEW,
      }),
    );
    expect(res.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
    expect(res.envelope?.gate?.blocked).toBe(false);
    expect(res.envelope?.gate?.disqualifiedWitnesses).toEqual(["w1"]);
    expect(res.envelope?.status).toBe("insufficient-quorum");
    const ledger = res.envelope?.ledger as
      | { witnesses?: Record<string, { output?: Record<string, unknown> }> }
      | undefined;
    const ledgerWitness = ledger?.witnesses?.["w1"];
    expect(ledgerWitness?.output?.["hasBlockingIssue"]).toBe(false);
    expect(
      res.envelope?.consistencyWarnings?.some((w) => w.code === "security-concern-not-blocking"),
    ).toBe(true);
  });

  it("3.3: always renders engine-verified [DETERMINISTIC FACTS] outside UNTRUSTED_DATA fences with accurate new/modified/unavailable counts", async () => {
    initGitRepo(tmpDir);
    // Commit helper.ts so we can attach it via -f without it being in the diff
    fs.writeFileSync(path.join(tmpDir, "helper.ts"), "export const h = 1;\n", "utf8");
    execFileSync("git", ["add", "helper.ts"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "add helper"], { cwd: tmpDir, stdio: "ignore" });

    // Modify existing.ts + add brand-new.ts
    fs.writeFileSync(path.join(tmpDir, "existing.ts"), "export const v = 2;\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "brand-new.ts"), "export const n = 1;\n", "utf8");

    const prompts: string[] = [];
    const res = await handleReview(
      {
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        files: ["helper.ts"],
        format: "json",
      },
      makeReviewDeps(tmpDir, { onPrompt: (p) => prompts.push(p) }),
    );
    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
    const prompt = prompts[0]!;
    const factsIdx = prompt.indexOf("[DETERMINISTIC FACTS (ENGINE-VERIFIED)]");
    const fenceIdx = prompt.indexOf("<<<UNTRUSTED_DATA_");
    expect(factsIdx).toBeGreaterThan(-1);
    expect(fenceIdx).toBeGreaterThan(factsIdx);

    const reviewedBytes = res.envelope?.diff?.reviewedBytes ?? 0;
    const totalBytes = res.envelope?.diff?.totalBytes ?? 0;
    expect(prompt).toContain(`diff_coverage: complete (${reviewedBytes} of ${totalBytes} bytes)`);
    expect(prompt).toContain(
      "newly_added_files_in_diff: 1 (full file contents are already present in CODE_DIFF)",
    );
    expect(prompt).toContain(
      "modified_files_in_diff: 1 (attached in CONTEXT_FILES: 1; unavailable: 0)",
    );
    expect(prompt).toContain("context_truncated: false");

    // Patch target: 1 modified file (unavailable due to host isolation) + 1 added file
    const patchPath = path.join(tmpDir, "mix.diff");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/existing.ts b/existing.ts",
        "--- a/existing.ts",
        "+++ b/existing.ts",
        "@@ -1 +1 @@",
        "-export const v = 1;",
        "+export const v = 3;",
        "diff --git a/added.ts b/added.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/added.ts",
        "@@ -0,0 +1 @@",
        "+export const a = 1;",
        "",
      ].join("\n"),
      "utf8",
    );
    const patchPrompts: string[] = [];
    const patchRes = await handleReview(
      {
        patchFile: patchPath,
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "json",
      },
      makeReviewDeps(tmpDir, { onPrompt: (p) => patchPrompts.push(p) }),
    );
    expect(patchRes.exitCode).toBe(EXIT_CODES.CLEAN);
    expect(patchPrompts[0]).toContain(
      "newly_added_files_in_diff: 1 (full file contents are already present in CODE_DIFF)",
    );
    expect(patchPrompts[0]).toContain(
      "modified_files_in_diff: 1 (attached in CONTEXT_FILES: 0; unavailable: 1)",
    );
  });

  it("3.4: detects git renames (--find-renames=50%), omits pure renames with partial: false, honours --no-noise-reduction, and preserves modified/mode-changed/secret/whitespace/generated chunks", async () => {
    initGitRepo(tmpDir);
    const pureModule =
      Array.from({ length: 40 }, (_, i) => `export const pure_${i} = ${i};`).join("\n") + "\n";
    const editModule =
      Array.from({ length: 40 }, (_, i) => `export const edit_${i} = ${i};`).join("\n") + "\n";
    fs.writeFileSync(path.join(tmpDir, "old-name.ts"), pureModule, "utf8");
    fs.writeFileSync(path.join(tmpDir, "edit-rename.ts"), editModule, "utf8");
    fs.writeFileSync(
      path.join(tmpDir, "generated-claim.ts"),
      "// @generated\nexport const g = 1;\n",
      "utf8",
    );
    execFileSync("git", ["add", "."], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "add files"], { cwd: tmpDir, stdio: "ignore" });

    // 1. Pure rename (100% identical) + modified rename (~97% similar) + whitespace + @generated edit
    execFileSync("git", ["mv", "old-name.ts", "new-name.ts"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["mv", "edit-rename.ts", "edit-renamed.ts"], {
      cwd: tmpDir,
      stdio: "ignore",
    });
    fs.writeFileSync(
      path.join(tmpDir, "edit-renamed.ts"),
      editModule.replace("edit_0 = 0;", "edit_0 = 999;"),
      "utf8",
    );
    // Whitespace-only hunk + @generated file must NOT be stripped (D6)
    fs.writeFileSync(path.join(tmpDir, "existing.ts"), "  export const v = 1;\n", "utf8");
    fs.writeFileSync(
      path.join(tmpDir, "generated-claim.ts"),
      "// @generated\nexport const g = 2;\n",
      "utf8",
    );
    execFileSync("git", ["add", "-A"], { cwd: tmpDir, stdio: "ignore" });

    // Default (noise reduction enabled): pure rename collapsed to 4-line header, recorded as reason: "rename-only", partial: false
    const defaultDiff = loadDiff({ cwd: tmpDir, staged: true });
    expect(defaultDiff.meta.truncated).toBe(false);
    expect(defaultDiff.diffText).toContain("similarity index 100%");
    expect(defaultDiff.diffText).toContain("rename from old-name.ts");
    expect(defaultDiff.diffText).toContain("rename to new-name.ts");
    expect(defaultDiff.diffText).not.toContain("+export const pure_0 = 0;");
    expect(defaultDiff.renameOnlyFiles).toEqual(["new-name.ts"]);
    expect(defaultDiff.meta.omittedEntries).toContainEqual(
      expect.objectContaining({ path: "new-name.ts", reason: "rename-only" }),
    );
    // Modified rename stays compact with rename headers + hunk and IS reviewed
    expect(defaultDiff.diffText).toContain("rename from edit-rename.ts");
    expect(defaultDiff.diffText).toContain("rename to edit-renamed.ts");
    expect(defaultDiff.diffText).toContain("+export const edit_0 = 999;");
    // Whitespace hunk and @generated file are preserved
    expect(defaultDiff.diffText).toContain("existing.ts");
    expect(defaultDiff.diffText).toContain("generated-claim.ts");

    // End-to-end review: reviewCoverage.partial stays false, pure rename body is not attached to CONTEXT_FILES, and status is clear
    const reviewPrompts: string[] = [];
    const reviewRes = await handleReview(
      {
        staged: true,
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "json",
      },
      makeReviewDeps(tmpDir, { onPrompt: (p) => reviewPrompts.push(p) }),
    );
    expect(reviewRes.exitCode).toBe(EXIT_CODES.CLEAN);
    expect(reviewRes.envelope?.status).toBe("clear");
    expect(reviewRes.envelope?.reviewCoverage?.partial).toBe(false);
    expect(reviewRes.envelope?.reviewCoverage?.omitted).toContainEqual(
      expect.objectContaining({ path: "new-name.ts", reason: "rename-only" }),
    );
    expect(reviewRes.envelope?.contextFiles).not.toContain("new-name.ts");
    expect(reviewRes.envelope?.contextFiles).toContain("edit-renamed.ts");
    // Pure rename-only file does not inflate modified_files_in_diff (edit-renamed.ts, existing.ts, generated-claim.ts = 3)
    expect(reviewPrompts[0]).toContain(
      "modified_files_in_diff: 3 (attached in CONTEXT_FILES: 3; unavailable: 0)",
    );

    // 2. --no-noise-reduction CLI flag disables --find-renames and pure-rename omission
    let noNoiseOut = "";
    const noNoiseCode = await main(
      [
        "review",
        "--staged",
        "--no-noise-reduction",
        "--dry-run",
        "--models",
        "openai/gpt-4o-mini,google/gemini-2.5-flash",
      ],
      {
        cwd: tmpDir,
        stdout: (m) => (noNoiseOut += m),
        stderr: () => {},
      },
    );
    expect(noNoiseCode).toBe(EXIT_CODES.CLEAN);
    const noNoiseDry = JSON.parse(noNoiseOut);
    expect(
      (noNoiseDry.diff.omittedEntries ?? []).some(
        (e: { reason: string }) => e.reason === "rename-only",
      ),
    ).toBe(false);
    const noNoiseDiff = loadDiff({ cwd: tmpDir, staged: true, noNoiseReduction: true });
    expect(noNoiseDiff.diffText).toContain("new-name.ts");
    expect(noNoiseDiff.diffText).not.toContain("similarity index 100%");
    expect(noNoiseDiff.meta.totalBytes).toBeGreaterThan(defaultDiff.meta.totalBytes);

    // 3. adjudicateStoredRun honours diffOptions.noNoiseReduction when re-verifying diffSha
    const adjNoNoiseReview = await handleReview(
      {
        staged: true,
        noNoiseReduction: true,
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "json",
      },
      makeReviewDeps(tmpDir),
    );
    expect(adjNoNoiseReview.exitCode).toBe(EXIT_CODES.CLEAN);
    const adjRes = await adjudicateStoredRun({
      ledger: adjNoNoiseReview.envelope?.ledger as any,
      gating: true,
      target: "staged",
      diffSha: adjNoNoiseReview.envelope?.diff?.sha256,
      diffOptions: { noNoiseReduction: true },
      preset: adjNoNoiseReview.envelope?.preset,
      repoPath: tmpDir,
      check: 'node -e "process.exit(0)"',
    });
    expect(adjRes.ok).toBe(true);
    if (adjRes.ok) {
      expect(adjRes.exitCode).toBe(EXIT_CODES.CLEAN);
    }

    // 4. Mode-changed pure rename is NOT stripped; spoofed similarity inside hunk body is NOT stripped
    const modeChangeRename = [
      "diff --git a/script.sh b/bin/script.sh",
      "old mode 100644",
      "new mode 100755",
      "similarity index 100%",
      "rename from script.sh",
      "rename to bin/script.sh",
      "",
    ].join("\n");
    expect(isPureRenameChunk(modeChangeRename)).toBe(false);
    expect(extractPureRenamesFromDiff(modeChangeRename).omittedEntries).toEqual([]);

    const spoofedHunk = [
      "diff --git a/notes.txt b/notes.txt",
      "--- a/notes.txt",
      "+++ b/notes.txt",
      "@@ -1 +1,4 @@",
      " hello",
      "+similarity index 100%",
      "+rename from a.ts",
      "+rename to b.ts",
      "",
    ].join("\n");
    expect(isPureRenameChunk(spoofedHunk)).toBe(false);

    // 5. Secret-path pure rename is still blocked by filterSecretsFromDiff before rename stripping
    const secretRenamePatch = path.join(tmpDir, "secret-rename.diff");
    fs.writeFileSync(
      secretRenamePatch,
      [
        "diff --git a/.env.local b/public.txt",
        "similarity index 100%",
        "rename from .env.local",
        "rename to public.txt",
        "",
      ].join("\n"),
      "utf8",
    );
    const secretRes = await handleReview(
      {
        patchFile: secretRenamePatch,
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "json",
      },
      makeReviewDeps(tmpDir),
    );
    expect(secretRes.exitCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(secretRes.envelope?.error?.code).toBe("secret-blocked");
  });

  it("§5 handoff: unknown-window models honour explicit CLI --max-diff-bytes and --max-context-bytes with [limits] warning while untrusted .dissentrc.json remains clamped", async () => {
    initGitRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "existing.ts"), "export const v = 2;\n", "utf8");

    // 1. Explicit CLI override on unknown-window local model is honoured with a [limits] warning
    let out = "";
    let err = "";
    const code = await main(
      [
        "review",
        "--dry-run",
        "--models",
        "openai/gpt-4o-mini,direct:ollama/qwen2.5-coder:32b",
        "--max-diff-bytes",
        "250000",
        "--max-context-bytes",
        "200000",
      ],
      {
        cwd: tmpDir,
        homeDir: path.join(tmpDir, "empty-home"),
        stdout: (m) => (out += m),
        stderr: (m) => (err += m),
      },
    );
    expect(code).toBe(EXIT_CODES.CLEAN);
    const parsed = JSON.parse(out);
    expect(parsed.limits.fallbackUsed).toBe(true);
    expect(parsed.limits.diffLimitBytes).toBe(250_000);
    expect(parsed.limits.contextLimitBytes).toBe(200_000);
    expect(err).toContain("[limits] --max-diff-bytes (250000)");
    expect(err).toContain("honouring explicit CLI override");
    expect(err).toContain("[limits] --max-context-bytes (200000)");

    // 2. Untrusted .dissentrc.json on the same unknown-window model is STILL clamped to 120 KB
    fs.writeFileSync(
      path.join(tmpDir, ".dissentrc.json"),
      JSON.stringify({ maxDiffBytes: 250_000, maxContextBytes: 200_000 }),
      "utf8",
    );
    let outRepo = "";
    let errRepo = "";
    const codeRepo = await main(
      ["review", "--dry-run", "--models", "openai/gpt-4o-mini,direct:ollama/qwen2.5-coder:32b"],
      {
        cwd: tmpDir,
        homeDir: path.join(tmpDir, "empty-home"),
        stdout: (m) => (outRepo += m),
        stderr: (m) => (errRepo += m),
      },
    );
    expect(codeRepo).toBe(EXIT_CODES.CLEAN);
    const parsedRepo = JSON.parse(outRepo);
    expect(parsedRepo.limits.diffLimitBytes).toBe(FALLBACK_MAX_DIFF_BYTES);
    expect(parsedRepo.limits.contextLimitBytes).toBe(FALLBACK_MAX_DIFF_BYTES);
    expect(errRepo).toContain("[BLOCKED] maxDiffBytes");
  });
});
