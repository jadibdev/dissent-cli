import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { corroborate, type Ledger } from "dissent";
import { handleReview, handleAdjudicate } from "./core/handlers.js";
import { adjudicateStoredRun } from "./core/run-pipeline.js";
import { loadDiff } from "./core/context-loader.js";
import { computeStatusAndExitCode, EXIT_CODES } from "./core/exit-codes.js";

function makeCleanCodeReviewModel(provider = "openai", modelId = "gpt-4o-mini") {
  return new MockLanguageModelV4({
    provider,
    modelId,
    doGenerate: (async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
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
}

function makeReviewDeps(
  cwd: string,
  opts: {
    stdout?: (m: string) => void;
    stderr?: (m: string) => void;
    onPrompt?: (prompt: string) => void;
  } = {},
) {
  const m1 = makeCleanCodeReviewModel("openai", "gpt-4o-mini");
  const m2 = makeCleanCodeReviewModel("google", "gemini-2.5-flash");
  return {
    cwd,
    stdout: opts.stdout ?? (() => {}),
    stderr: opts.stderr ?? (() => {}),
    modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
    customCorroborate: ((corOpts: Parameters<typeof corroborate>[0]) => {
      if (opts.onPrompt && typeof corOpts.prompt === "string") {
        opts.onPrompt(corOpts.prompt);
      }
      return corroborate({
        ...corOpts,
        witnesses: { w1: m1, w2: m2 } as any,
      });
    }) as typeof corroborate,
  };
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
}

describe("Verdict Honesty, Truncation Boundaries, Worktree Isolation & Git Hardening", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-honesty-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("1.1 + 1.2: --allow-truncate on truncated multi-file diff cuts on diff --git, caps verdict at review-required (exit 2), and keeps truncation outside untrusted fence", async () => {
    const file1Chunk = [
      "diff --git a/src/first.ts b/src/first.ts",
      "index 1111111..2222222 100644",
      "--- a/src/first.ts",
      "+++ b/src/first.ts",
      "@@ -1,2 +1,2 @@",
      "-export const a = 1;",
      "+export const a = 2;",
      "",
    ].join("\n");
    const file2Chunk = [
      "diff --git a/src/second.ts b/src/second.ts",
      "index 3333333..4444444 100644",
      "--- a/src/second.ts",
      "+++ b/src/second.ts",
      "@@ -1,2 +1,5 @@",
      "-export const b = 1;",
      "+export const b = 2;",
      "+export const c = 3;",
      "+export const d = 4;",
      "+export const e = 5;",
      "",
    ].join("\n");

    const patchPath = path.join(tmpDir, "multi.diff");
    fs.writeFileSync(patchPath, file1Chunk + file2Chunk, "utf8");
    const limitBytes = Buffer.byteLength(file1Chunk, "utf8") + 10;

    const prompts: string[] = [];
    let out = "";
    const res = await handleReview(
      {
        patchFile: patchPath,
        maxDiffBytes: limitBytes,
        allowTruncate: true,
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "text",
        saveLedger: path.join(tmpDir, "truncated-ledger.json"),
      },
      makeReviewDeps(tmpDir, {
        stdout: (m) => (out += m),
        onPrompt: (p) => prompts.push(p),
      }),
    );

    // Must never return clear/0 on a partial diff
    expect(res.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
    expect(res.envelope?.status).toBe("review-required");
    expect(res.envelope?.diff?.truncated).toBe(true);
    expect(res.envelope?.reviewCoverage?.partial).toBe(true);
    expect(res.envelope?.reviewCoverage?.reviewedBytes).toBe(Buffer.byteLength(file1Chunk, "utf8"));
    expect(res.envelope?.reviewCoverage?.totalBytes).toBe(
      Buffer.byteLength(file1Chunk + file2Chunk, "utf8"),
    );
    expect(res.envelope?.reviewCoverage?.limitBytes).toBe(limitBytes);
    expect(res.envelope?.reviewCoverage?.omitted).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "src/second.ts", reason: "budget" }),
      ]),
    );
    // Text report prepends Partial review header
    expect(out).toMatch(
      /^## Partial review: [\d,]+ of [\d,]+ bytes reviewed \(1 file\(s\) omitted by budget\)/,
    );
    // Prompt never puts "... [diff truncated]" inside untrusted fence; puts deterministic facts outside
    expect(prompts.length).toBeGreaterThan(0);
    for (const p of prompts) {
      expect(p).not.toContain("... [diff truncated");
      expect(p).toContain("[DETERMINISTIC FACTS (ENGINE-VERIFIED)]");
      expect(p).toContain("src/first.ts");
      expect(p).not.toContain("src/second.ts");
    }

    // --no-epistemic-exit returns exit 0 while keeping status: review-required
    const resNoEpistemic = await handleReview(
      {
        patchFile: patchPath,
        maxDiffBytes: limitBytes,
        allowTruncate: true,
        noEpistemicExit: true,
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "json",
      },
      makeReviewDeps(tmpDir),
    );
    expect(resNoEpistemic.exitCode).toBe(EXIT_CODES.CLEAN);
    expect(resNoEpistemic.envelope?.status).toBe("review-required");

    // CLI adjudicate on saved truncated ledger CANNOT upgrade to confirmed/0
    const adjRes = await handleAdjudicate(
      {
        ledgerPath: path.join(tmpDir, "truncated-ledger.json"),
        check: 'node -e "process.exit(0)"',
        format: "json",
      },
      {
        cwd: tmpDir,
        stdout: () => {},
        stderr: () => {},
      },
    );
    expect(adjRes.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
    expect(adjRes.envelope?.status).toBe("review-required");
  });

  it("1.1: adjudicateStoredRun propagates truncated, passes diffOptions, and verifies patch sourceSha256", async () => {
    initGitRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "app.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir, stdio: "ignore" });

    fs.writeFileSync(path.join(tmpDir, "app.ts"), "export const x = 2;\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "pnpm-lock.yaml"), "lockfileVersion: '9.1'\n", "utf8");

    const reviewRes = await handleReview(
      {
        includeLockfiles: true,
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "json",
      },
      makeReviewDeps(tmpDir),
    );
    expect(reviewRes.exitCode).toBe(EXIT_CODES.CLEAN);
    const realLedger = reviewRes.envelope!.ledger as Ledger<unknown, string>;
    const diffWithLock = loadDiff({ cwd: tmpDir, includeLockfiles: true });

    // Without diffOptions, includeLockfiles=true diffSha would mismatch; with diffOptions it passes,
    // and truncated=true prevents exit 0 confirmation.
    const resTruncated = await adjudicateStoredRun({
      ledger: realLedger,
      gating: true,
      target: "working-tree",
      diffSha: diffWithLock.meta.sha256,
      diffOptions: { includeLockfiles: true },
      truncated: true,
      preset: reviewRes.envelope?.preset,
      repoPath: tmpDir,
      check: 'node -e "process.exit(0)"',
    });
    expect(resTruncated.ok, resTruncated.ok ? "" : resTruncated.message).toBe(true);
    if (resTruncated.ok) {
      expect(resTruncated.status).toBe("review-required");
      expect(resTruncated.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
    }

    // Patch target verifies rawPatchText against sourceSha256
    const patchText =
      "diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-export const x = 1;\n+export const x = 2;\n";
    const expectedSourceSha = crypto.createHash("sha256").update(patchText).digest("hex");

    const resTampered = await adjudicateStoredRun({
      ledger: realLedger,
      gating: true,
      target: "patch",
      diffSha: expectedSourceSha,
      sourceSha256: expectedSourceSha,
      rawPatchText: patchText + "\n// tampered\n",
      preset: reviewRes.envelope?.preset,
      repoPath: tmpDir,
      check: 'node -e "process.exit(0)"',
    });
    expect(resTampered.ok).toBe(false);
    if (!resTampered.ok) {
      expect(resTampered.message).toMatch(/source SHA mismatch/i);
    }
  });

  it("1.2: policy omission (pnpm-lock.yaml) leaves partial: false and permits status: clear (exit 0)", async () => {
    const patch = [
      "diff --git a/src/ok.ts b/src/ok.ts",
      "--- a/src/ok.ts",
      "+++ b/src/ok.ts",
      "@@ -1 +1 @@",
      "-export const ok = 1;",
      "+export const ok = 2;",
      "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml",
      "--- a/pnpm-lock.yaml",
      "+++ b/pnpm-lock.yaml",
      "@@ -1 +1 @@",
      "-lockfileVersion: '9.0'",
      "+lockfileVersion: '9.1'",
      "",
    ].join("\n");
    const patchPath = path.join(tmpDir, "with-lock.diff");
    fs.writeFileSync(patchPath, patch, "utf8");

    const res = await handleReview(
      {
        patchFile: patchPath,
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "json",
      },
      makeReviewDeps(tmpDir),
    );

    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
    expect(res.envelope?.status).toBe("clear");
    expect(res.envelope?.reviewCoverage?.partial).toBe(false);
    expect(res.envelope?.reviewCoverage?.omitted).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "pnpm-lock.yaml", reason: "lockfile" }),
      ]),
    );
  });

  it("1.3: truncated diff without --allow-truncate emits actionable stderr and populated reviewCoverage without top-level error", async () => {
    const bigLines = Array.from({ length: 30 }, (_, i) => `+export const v${i} = ${i};`).join("\n");
    const patchPath = path.join(tmpDir, "large.diff");
    fs.writeFileSync(
      patchPath,
      `diff --git a/src/big.ts b/src/big.ts\n--- /dev/null\n+++ b/src/big.ts\n@@ -0,0 +1,30 @@\n${bigLines}\n`,
      "utf8",
    );

    let err = "";
    const res = await handleReview(
      {
        patchFile: patchPath,
        maxDiffBytes: 120,
        format: "json",
      },
      {
        cwd: tmpDir,
        stdout: () => {},
        stderr: (m) => (err += m),
      },
    );

    expect(res.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
    expect(res.envelope?.status).toBe("review-required");
    expect(res.envelope?.error).toBeUndefined();
    expect(res.envelope?.diff?.truncated).toBe(true);
    expect(res.envelope?.reviewCoverage?.partial).toBe(true);
    expect(res.envelope?.reviewCoverage?.limitBytes).toBe(120);
    expect(err).toContain("--base HEAD~1");
    expect(err).toContain("--allow-truncate");
    expect(err).toContain("caps verdict at review-required, never clear");
  });

  it("1.4: --worktree + patch review never leaks dirty host files from runtime.cwd into prompt", async () => {
    initGitRepo(tmpDir);
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "src/host.ts"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir, stdio: "ignore" });

    // Dirty host file in runtime.cwd with a unique sentinel
    const sentinel = "DIRTY_HOST_SENTINEL_DO_NOT_LEAK_98765";
    fs.writeFileSync(
      path.join(tmpDir, "src/host.ts"),
      `export const x = 1;\n// ${sentinel}\n`,
      "utf8",
    );

    const patchPath = path.join(tmpDir, "change.diff");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/src/host.ts b/src/host.ts",
        "--- a/src/host.ts",
        "+++ b/src/host.ts",
        "@@ -1 +1 @@",
        "-export const x = 1;",
        "+export const x = 2;",
        "",
      ].join("\n"),
      "utf8",
    );

    const prompts: string[] = [];
    const res = await handleReview(
      {
        patchFile: patchPath,
        worktree: true,
        check: 'node -e "process.exit(0)"',
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "json",
      },
      makeReviewDeps(tmpDir, {
        onPrompt: (p) => prompts.push(p),
      }),
    );

    expect(prompts.length).toBeGreaterThan(0);
    for (const p of prompts) {
      expect(p).not.toContain(sentinel);
    }
    expect(res.envelope?.unavailableContextFiles).toContain("src/host.ts");
    expect(res.envelope?.reviewCoverage?.context.unavailableFiles).toContain("src/host.ts");
  });

  it("1.5: raw-first secret scan catches secrets past maxDiffBytes, inside stripped lockfiles, and past maxContextBytes", async () => {
    const fakeGhp = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";

    // (a) Secret in second file past maxDiffBytes under --allow-truncate
    const patchPastCut = path.join(tmpDir, "secret-past-cut.diff");
    fs.writeFileSync(
      patchPastCut,
      [
        "diff --git a/src/first.ts b/src/first.ts",
        "--- /dev/null",
        "+++ b/src/first.ts",
        "@@ -0,0 +1,5 @@",
        "+export const a = 'padding-padding-padding-padding-padding';",
        "+export const b = 'padding-padding-padding-padding-padding';",
        "+export const c = 'padding-padding-padding-padding-padding';",
        "diff --git a/src/second.ts b/src/second.ts",
        "--- /dev/null",
        "+++ b/src/second.ts",
        "@@ -0,0 +1 @@",
        `+export const token = "${fakeGhp}";`,
        "",
      ].join("\n"),
      "utf8",
    );

    const resPastCut = await handleReview(
      {
        patchFile: patchPastCut,
        maxDiffBytes: 100,
        allowTruncate: true,
        format: "json",
      },
      { cwd: tmpDir, env: {}, stdout: () => {}, stderr: () => {} },
    );
    expect(resPastCut.exitCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(resPastCut.envelope?.error?.code).toBe("secret-content");

    // (b) Secret inside stripped pnpm-lock.yaml
    const patchInLockfile = path.join(tmpDir, "secret-in-lock.diff");
    fs.writeFileSync(
      patchInLockfile,
      [
        "diff --git a/src/ok.ts b/src/ok.ts",
        "--- /dev/null",
        "+++ b/src/ok.ts",
        "@@ -0,0 +1 @@",
        "+export const ok = true;",
        "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml",
        "--- /dev/null",
        "+++ b/pnpm-lock.yaml",
        "@@ -0,0 +1 @@",
        `+registryToken: "${fakeGhp}"`,
        "",
      ].join("\n"),
      "utf8",
    );

    const resInLock = await handleReview(
      {
        patchFile: patchInLockfile,
        format: "json",
      },
      { cwd: tmpDir, env: {}, stdout: () => {}, stderr: () => {} },
    );
    expect(resInLock.exitCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(resInLock.envelope?.error?.code).toBe("secret-content");

    // (c) Secret past maxContextBytes in attached context file
    initGitRepo(tmpDir);
    const bigCtxFile = path.join(tmpDir, "ctx.ts");
    const padding = "export const pad = 'x'.repeat(80);\n".repeat(30);
    fs.writeFileSync(bigCtxFile, `${padding}export const leaked = "${fakeGhp}";\n`, "utf8");
    const cleanPatch = path.join(tmpDir, "clean.diff");
    fs.writeFileSync(
      cleanPatch,
      "diff --git a/a.ts b/a.ts\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1 @@\n+export const a = 1;\n",
      "utf8",
    );

    const resCtxSecret = await handleReview(
      {
        patchFile: cleanPatch,
        files: ["ctx.ts"],
        maxContextBytes: 300,
        format: "json",
      },
      { cwd: tmpDir, env: {}, stdout: () => {}, stderr: () => {} },
    );
    expect(resCtxSecret.exitCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(resCtxSecret.envelope?.error?.code).toBe("secret-content");
  });

  it("1.5: git diff subprocess hardening blocks GIT_EXTERNAL_DIFF, textconv, and diff.noprefix=true", () => {
    initGitRepo(tmpDir);
    const markerFile = path.join(tmpDir, "pwned.marker");

    // Configure adversarial git settings
    execFileSync("git", ["config", "diff.noprefix", "true"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["config", "diff.mnemonicPrefix", "true"], {
      cwd: tmpDir,
      stdio: "ignore",
    });
    execFileSync(
      "git",
      [
        "config",
        "diff.evil.textconv",
        `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'textconv')"`,
      ],
      { cwd: tmpDir, stdio: "ignore" },
    );
    fs.writeFileSync(path.join(tmpDir, ".gitattributes"), "*.ts diff=evil\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "hello.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir, stdio: "ignore" });

    fs.writeFileSync(path.join(tmpDir, "hello.ts"), "export const v = 2;\n", "utf8");

    const prevExtDiff = process.env["GIT_EXTERNAL_DIFF"];
    process.env["GIT_EXTERNAL_DIFF"] =
      `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'extdiff')"`;
    try {
      const diff = loadDiff({ cwd: tmpDir });
      expect(fs.existsSync(markerFile)).toBe(false);
      expect(diff.diffText).toContain("diff --git a/hello.ts b/hello.ts");
      expect(diff.changedFiles).toContain("hello.ts");
    } finally {
      if (prevExtDiff === undefined) {
        delete process.env["GIT_EXTERNAL_DIFF"];
      } else {
        process.env["GIT_EXTERNAL_DIFF"] = prevExtDiff;
      }
    }
  });

  it("1.2: single oversize file sends nothing (no chopped hunk, no context re-attachment) and exits 2 even with --allow-truncate", async () => {
    initGitRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "huge.ts"), "export const a = 0;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir, stdio: "ignore" });

    const bigBody =
      Array.from({ length: 40 }, (_, i) => `export const line${i} = ${i};`).join("\n") + "\n";
    fs.writeFileSync(path.join(tmpDir, "huge.ts"), bigBody, "utf8");

    const diffRes = loadDiff({ cwd: tmpDir, maxDiffBytes: 120 });
    expect(diffRes.meta.truncated).toBe(true);
    expect(diffRes.diffText).toBe("");
    expect(diffRes.meta.reviewedBytes).toBe(0);
    expect(diffRes.meta.totalBytes).toBeGreaterThan(120);
    expect(diffRes.changedFiles).toEqual([]);
    expect(diffRes.meta.omittedEntries).toEqual([
      expect.objectContaining({ path: "huge.ts", reason: "budget" }),
    ]);

    const prompts: string[] = [];
    let err = "";
    const res = await handleReview(
      {
        maxDiffBytes: 120,
        allowTruncate: true,
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "json",
      },
      makeReviewDeps(tmpDir, {
        stderr: (m) => (err += m),
        onPrompt: (p) => prompts.push(p),
      }),
    );

    expect(prompts.length).toBe(0);
    expect(res.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
    expect(res.envelope?.status).toBe("review-required");
    expect(res.envelope?.reviewCoverage?.partial).toBe(true);
    expect(res.envelope?.reviewCoverage?.reviewedBytes).toBe(0);
    expect(res.envelope?.reviewCoverage?.context.attachedBytes).toBe(0);
    expect(res.envelope?.reviewCoverage?.omitted).toEqual([
      expect.objectContaining({ path: "huge.ts", reason: "budget" }),
    ]);
    expect(err).toContain("0 complete files fit");
  });

  it("1.2: context truncation records omitted file in reviewCoverage and keeps truncation facts outside untrusted fence", async () => {
    initGitRepo(tmpDir);
    fs.writeFileSync(
      path.join(tmpDir, "ctx.ts"),
      Array.from({ length: 40 }, (_, i) => `export const c${i} = "context-padding-${i}";`).join(
        "\n",
      ) + "\n",
      "utf8",
    );
    const patchPath = path.join(tmpDir, "small.diff");
    fs.writeFileSync(
      patchPath,
      "diff --git a/a.ts b/a.ts\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1 @@\n+export const a = 1;\n",
      "utf8",
    );

    const prompts: string[] = [];
    const res = await handleReview(
      {
        patchFile: patchPath,
        files: ["ctx.ts"],
        maxContextBytes: 300,
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "json",
      },
      makeReviewDeps(tmpDir, { onPrompt: (p) => prompts.push(p) }),
    );

    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
    expect(res.envelope?.status).toBe("clear");
    expect(res.envelope?.reviewCoverage?.partial).toBe(false);
    expect(res.envelope?.reviewCoverage?.context.truncated).toBe(true);
    expect(res.envelope?.reviewCoverage?.omitted).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "ctx.ts", reason: "budget" })]),
    );
    expect(prompts.length).toBeGreaterThan(0);
    for (const p of prompts) {
      expect(p).not.toContain("... [content truncated]");
      expect(p).toContain("[DETERMINISTIC FACTS (ENGINE-VERIFIED)]");
      expect(p).toContain("context_truncated: true");
    }
  });

  it("1.1 / 4.1.1: partial-review exit matrix locks clear, warnings, confirmed, blocked, rejected, and --no-epistemic-exit", async () => {
    // 1. Complete 6-cell computeStatusAndExitCode matrix with truncatedDiff: true
    const clearUnderTruncated = computeStatusAndExitCode({
      gating: true,
      answeredCount: 2,
      totalWitnesses: 2,
      advisory: "clear",
      truncatedDiff: true,
    });
    expect(clearUnderTruncated).toEqual({
      status: "review-required",
      exitCode: EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED,
    });

    const warningsUnderTruncated = computeStatusAndExitCode({
      gating: true,
      answeredCount: 2,
      totalWitnesses: 2,
      advisory: "warnings",
      truncatedDiff: true,
    });
    expect(warningsUnderTruncated).toEqual({
      status: "review-required",
      exitCode: EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED,
    });

    const warningsUnderTruncatedNoEpistemic = computeStatusAndExitCode({
      gating: true,
      answeredCount: 2,
      totalWitnesses: 2,
      advisory: "warnings",
      truncatedDiff: true,
      noEpistemicExit: true,
    });
    expect(warningsUnderTruncatedNoEpistemic).toEqual({
      status: "review-required",
      exitCode: EXIT_CODES.CLEAN,
    });

    const confirmedUnderTruncated = computeStatusAndExitCode({
      gating: true,
      answeredCount: 2,
      totalWitnesses: 2,
      adjudicationVerdict: "confirmed",
      truncatedDiff: true,
    });
    expect(confirmedUnderTruncated).toEqual({
      status: "review-required",
      exitCode: EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED,
    });

    const blockedOverTruncated = computeStatusAndExitCode({
      gating: true,
      answeredCount: 2,
      totalWitnesses: 2,
      truncatedDiff: true,
      verdictGateBlocked: true,
      noEpistemicExit: true,
    });
    expect(blockedOverTruncated).toEqual({
      status: "blocked",
      exitCode: EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED,
    });

    const rejectedOverTruncated = computeStatusAndExitCode({
      gating: true,
      answeredCount: 2,
      totalWitnesses: 2,
      truncatedDiff: true,
      adjudicationVerdict: "rejected",
      noEpistemicExit: true,
    });
    expect(rejectedOverTruncated).toEqual({
      status: "rejected",
      exitCode: EXIT_CODES.DETERMINISTIC_REJECTION,
    });

    // 2. End-to-end: truncated diff (--allow-truncate) + warn-level witness split (changesPublicApi)
    // must return review-required (exit 2), never warnings (exit 0).
    const file1 = [
      "diff --git a/src/one.ts b/src/one.ts",
      "--- a/src/one.ts",
      "+++ b/src/one.ts",
      "@@ -1 +1 @@",
      "-export const a = 1;",
      "+export const a = 2;",
      "",
    ].join("\n");
    const file2 = [
      "diff --git a/src/two.ts b/src/two.ts",
      "--- a/src/two.ts",
      "+++ b/src/two.ts",
      "@@ -1 +1,3 @@",
      "-export const b = 1;",
      "+export const b = 2;",
      "+export const c = 3;",
      "",
    ].join("\n");
    const patchPath = path.join(tmpDir, "warn-partial.diff");
    fs.writeFileSync(patchPath, file1 + file2, "utf8");
    const limitBytes = Buffer.byteLength(file1, "utf8") + 10;

    const warnModel = new MockLanguageModelV4({
      provider: "google",
      modelId: "gemini-2.5-flash",
      doGenerate: (async () => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              contextSufficient: true,
              hasBlockingIssue: false,
              weakensTests: false,
              changesPublicApi: true,
              securityConcern: false,
              promptInjectionSuspected: false,
              introducesRegressionRisk: "low",
              missingTests: false,
              affectedAreas: ["public-api"],
              summary: "Public API changed.",
              blockingIssues: "",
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

    const resWarnPartial = await handleReview(
      {
        patchFile: patchPath,
        maxDiffBytes: limitBytes,
        allowTruncate: true,
        models: ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
        format: "json",
      },
      {
        cwd: tmpDir,
        stdout: () => {},
        stderr: () => {},
        modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
        customCorroborate: ((corOpts: Parameters<typeof corroborate>[0]) =>
          corroborate({
            ...corOpts,
            witnesses: {
              w1: makeCleanCodeReviewModel("openai", "gpt-4o-mini"),
              w2: warnModel,
            } as any,
          })) as typeof corroborate,
      },
    );
    expect(resWarnPartial.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
    expect(resWarnPartial.envelope?.status).toBe("review-required");
    expect(resWarnPartial.envelope?.reviewCoverage?.partial).toBe(true);
  });

  it("monotonic gate denominator: N=5 with 2 eligible blockers + 3 inconsistent clean votes stays blocked under majority and all even with --no-epistemic-exit", async () => {
    const patchPath = path.join(tmpDir, "change.diff");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/src/auth.ts b/src/auth.ts",
        "--- a/src/auth.ts",
        "+++ b/src/auth.ts",
        "@@ -1 +1 @@",
        "-export const allow = false;",
        "+export const allow = true;",
        "",
      ].join("\n"),
      "utf8",
    );

    const makeCustomCodeReviewModel = (
      provider: string,
      modelId: string,
      overrides: Record<string, unknown>,
    ) =>
      new MockLanguageModelV4({
        provider,
        modelId,
        doGenerate: (async () => ({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                contextSufficient: true,
                hasBlockingIssue: false,
                weakensTests: false,
                changesPublicApi: false,
                securityConcern: false,
                promptInjectionSuspected: false,
                introducesRegressionRisk: "low",
                missingTests: false,
                affectedAreas: [],
                summary: "Review complete.",
                blockingIssues: "",
                ...overrides,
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

    const models5 = [
      "openai/gpt-4o-mini",
      "google/gemini-2.5-flash",
      "anthropic/claude-3.5-haiku",
      "alibaba/qwen3-coder-next",
      "zai/glm-4.7-flash",
    ];

    const buildWitnesses5 = () => ({
      e1: makeCustomCodeReviewModel("openai", "gpt-4o-mini", {
        hasBlockingIssue: true,
        blockingIssues: "Unconditional auth bypass.",
        summary: "Blocking auth bypass.",
      }),
      e2: makeCustomCodeReviewModel("google", "gemini-2.5-flash", {
        hasBlockingIssue: true,
        blockingIssues: "Auth check always returns true.",
        summary: "Blocking auth bypass.",
      }),
      // Inconsistent clean votes: blockingIssues non-empty while hasBlockingIssue is false
      i1: makeCustomCodeReviewModel("anthropic", "claude-3.5-haiku", {
        hasBlockingIssue: false,
        blockingIssues: "Potential issue noted.",
      }),
      i2: makeCustomCodeReviewModel("alibaba", "qwen3-coder-next", {
        hasBlockingIssue: false,
        blockingIssues: "Another noted issue.",
      }),
      i3: makeCustomCodeReviewModel("zai", "glm-4.7-flash", {
        hasBlockingIssue: false,
        blockingIssues: "Contradictory clean vote.",
      }),
    });

    for (const gateQuorum of ["majority", "all"] as const) {
      const res = await handleReview(
        {
          patchFile: patchPath,
          models: models5,
          gateQuorum,
          noEpistemicExit: true,
          format: "json",
        },
        {
          cwd: tmpDir,
          stdout: () => {},
          stderr: () => {},
          modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
          customCorroborate: ((corOpts: Parameters<typeof corroborate>[0]) =>
            corroborate({
              ...corOpts,
              witnesses: buildWitnesses5() as any,
            })) as typeof corroborate,
        },
      );

      expect(res.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
      expect(res.envelope?.status).toBe("blocked");
      expect(res.envelope?.gate?.blocked).toBe(true);
      expect(res.envelope?.gate?.triggeredBy).toEqual(["e1", "e2"]);
      expect(res.envelope?.gate?.disqualifiedWitnesses).toEqual(["i1", "i2", "i3"]);
    }
  });
});
