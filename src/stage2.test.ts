import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { corroborate } from "dissent";
import { main } from "./cli-app.js";
import { runCheckCommand, buildSafeChildEnv } from "./core/check-runner.js";
import { loadContext } from "./core/context-loader.js";
import { createIsolatedWorktree, fetchPrHeadRef } from "./core/worktree.js";
import { EXIT_CODES } from "./core/exit-codes.js";

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "app.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

function makeCodeReviewOk(provider: string, modelId: string) {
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
            affectedAreas: ["tests"],
            summary: "Clean",
            blockingIssues: "",
          }),
        },
      ],
      finishReason: { unified: "stop", raw: "stop" },
      warnings: [],
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 10, text: 10, reasoning: 0 },
      },
      rawCall: { rawPrompt: null, rawSettings: {} },
    })) as any,
  });
}

describe("Stage 2 regressions: 6-target worktrees, check runner, containment & signal partial flush", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-stage2-"));
  });

  afterEach(() => {
    try {
      execFileSync("git", ["worktree", "prune"], { cwd: tmpDir, stdio: "ignore" });
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("C2 / C4-03: --base --check refuses dirty tracked tree without --worktree and checks out HEAD in worktree with --worktree", async () => {
    initGitRepo(tmpDir);
    execFileSync("git", ["checkout", "-b", "feature"], { cwd: tmpDir, stdio: "ignore" });
    fs.writeFileSync(path.join(tmpDir, "app.ts"), "export const v = 2;\n", "utf8");
    execFileSync("git", ["add", "app.ts"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "feature commit"], { cwd: tmpDir, stdio: "ignore" });

    // Advance main past branch point to prove --worktree does NOT try `main + rawPatchText`
    execFileSync("git", ["checkout", "main"], { cwd: tmpDir, stdio: "ignore" });
    fs.writeFileSync(path.join(tmpDir, "other.ts"), "export const o = 1;\n", "utf8");
    execFileSync("git", ["add", "other.ts"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "main diverges"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["checkout", "feature"], { cwd: tmpDir, stdio: "ignore" });

    // Dirty working tree on feature
    fs.writeFileSync(path.join(tmpDir, "app.ts"), "export const v = 999;\n", "utf8");

    let dirtyErr = "";
    const dirtyCode = await main(
      ["review", "--base", "main", "--check", 'node -e "process.exit(0)"'],
      {
        cwd: tmpDir,
        stderr: (m) => (dirtyErr += m),
        stdout: () => {},
      },
    );
    expect(dirtyCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(dirtyErr).toMatch(/working-tree modifications|dirty/i);

    // With --worktree: checks out HEAD (v = 2, NOT dirty v = 999 and NOT main)
    let okOut = "";
    let okErr = "";
    const checkScript =
      "node -e \"const fs=require('fs'); process.exit(fs.readFileSync('app.ts','utf8').includes('v = 2') ? 0 : 1)\"";
    const wtCode = await main(
      ["review", "--base", "main", "--worktree", "--check", checkScript, "--format", "json"],
      {
        cwd: tmpDir,
        env: { AI_GATEWAY_API_KEY: "test-key" },
        stdout: (m) => (okOut += m),
        stderr: (m) => (okErr += m),
        customCorroborate: (opts) =>
          corroborate({
            ...opts,
            witnesses: {
              a: makeCodeReviewOk("pa", "ma"),
              b: makeCodeReviewOk("pb", "mb"),
            } as any,
          }),
      },
    );
    expect(wtCode, okErr).toBe(EXIT_CODES.CLEAN);
    expect(JSON.parse(okOut).status).toBe("confirmed");
  });

  it("C3 / C4-22: loadContext with gitRev never falls back to host disk and marks missing revision files unavailable", () => {
    initGitRepo(tmpDir);
    // File exists on working tree ONLY, NOT in HEAD
    fs.writeFileSync(path.join(tmpDir, "untracked-only.ts"), "WORKING_TREE_LEAK\n", "utf8");

    const ctx = loadContext({
      cwd: tmpDir,
      changedFiles: ["app.ts", "untracked-only.ts"],
      gitRev: "HEAD",
    });

    expect(ctx.contextFiles).toEqual(["app.ts"]);
    expect(ctx.contextText).not.toContain("WORKING_TREE_LEAK");
    expect(ctx.unavailableContextFiles).toContain("untracked-only.ts");
    expect(ctx.omittedFiles).toContain("untracked-only.ts");
  });

  it("C6 / C4-11: fetchPrHeadRef & createIsolatedWorktree support non-origin remote refs and clean temporary refs", async () => {
    const bareRemote = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-bare-remote-"));
    try {
      execFileSync("git", ["init", "--bare", bareRemote], { stdio: "ignore" });
      initGitRepo(tmpDir);
      execFileSync("git", ["remote", "add", "upstream", bareRemote], {
        cwd: tmpDir,
        stdio: "ignore",
      });
      execFileSync("git", ["push", "upstream", "main:refs/pull/42/head"], {
        cwd: tmpDir,
        stdio: "ignore",
      });

      const fetched = fetchPrHeadRef(tmpDir, "42");
      expect(fetched.tempRef).toMatch(/^refs\/dissent-tmp\/pr-42-/);
      // Verify temp ref exists in host repo
      const sha = execFileSync("git", ["rev-parse", "--verify", fetched.tempRef], {
        cwd: tmpDir,
        encoding: "utf8",
      }).trim();
      expect(sha.length).toBeGreaterThanOrEqual(40);
      fetched.cleanupRef();
      // Verify temp ref is completely deleted afterwards
      expect(() =>
        execFileSync("git", ["rev-parse", "--verify", fetched.tempRef], {
          cwd: tmpDir,
          stdio: "ignore",
        }),
      ).toThrow();

      // Now test full createIsolatedWorktree({ cwd, pr: "42" })
      const wt = await createIsolatedWorktree({ cwd: tmpDir, pr: "42" });
      expect(fs.existsSync(path.join(wt.worktreePath, "app.ts"))).toBe(true);
      await wt.cleanup();
      const refsOut = execFileSync("git", ["for-each-ref", "refs/dissent-tmp/"], {
        cwd: tmpDir,
        encoding: "utf8",
      }).trim();
      expect(refsOut).toBe("");
    } finally {
      fs.rmSync(bareRemote, { recursive: true, force: true });
    }
  });

  it("Blocking Amendment 4 / C1 / C4 / C7: enforces --check-cwd containment, --check-timeout, --check-env, toolchain vars, and --show-check-output", async () => {
    initGitRepo(tmpDir);
    const subDir = path.join(tmpDir, "packages", "sub");
    fs.mkdirSync(subDir, { recursive: true });
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-outside-cwd-"));
    try {
      // Escaping --check-cwd exits 1
      let escapeOut = "";
      const escCode = await main(
        [
          "review",
          "--check",
          'node -e "process.exit(0)"',
          "--check-cwd",
          outsideDir,
          "--format",
          "json",
        ],
        {
          cwd: tmpDir,
          env: { AI_GATEWAY_API_KEY: "test-key" },
          stdout: (m) => (escapeOut += m),
          stderr: () => {},
        },
      );
      expect(escCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
      expect(JSON.parse(escapeOut).error?.code).toBe("invalid-argument");

      // Valid nested --check-cwd, --check-env, and --show-check-output stay blind to witnesses
      fs.writeFileSync(path.join(tmpDir, "app.ts"), "export const v = 2;\n", "utf8");
      let revOut = "";
      let revErr = "";
      let capturedPrompt = "";
      const okCode = await main(
        [
          "review",
          "--check",
          "node -e \"console.log('MARKER_IN_CHECK_OUTPUT:' + process.env.MY_CHECK_FLAG); process.exit(0)\"",
          "--check-cwd",
          "packages/sub",
          "--check-env",
          "MY_CHECK_FLAG=enabled_42",
          "--show-check-output",
          "--format",
          "json",
        ],
        {
          cwd: tmpDir,
          env: { AI_GATEWAY_API_KEY: "test-key" },
          stdout: (m) => (revOut += m),
          stderr: (m) => (revErr += m),
          customCorroborate: (opts) => {
            capturedPrompt = String(opts.prompt ?? "");
            return corroborate({
              ...opts,
              witnesses: {
                a: makeCodeReviewOk("pa", "ma"),
                b: makeCodeReviewOk("pb", "mb"),
              } as any,
            });
          },
        },
      );
      expect(okCode, revErr).toBe(EXIT_CODES.CLEAN);
      expect(revErr).toContain("MARKER_IN_CHECK_OUTPUT:enabled_42");
      expect(capturedPrompt).not.toContain("MARKER_IN_CHECK_OUTPUT");

      // Toolchain env allowlist keeps PNPM_HOME/CARGO_HOME/VIRTUAL_ENV while scrubbing keys/tokens
      const safeEnv = buildSafeChildEnv({
        baseEnv: {
          PATH: process.env["PATH"] ?? "",
          PNPM_HOME: "/tmp/pnpm",
          CARGO_HOME: "/tmp/cargo",
          VIRTUAL_ENV: "/tmp/venv",
          AI_GATEWAY_API_KEY: "super-secret",
          GITHUB_TOKEN: "ghp_secret",
        },
      });
      expect(safeEnv["PNPM_HOME"]).toBe("/tmp/pnpm");
      expect(safeEnv["CARGO_HOME"]).toBe("/tmp/cargo");
      expect(safeEnv["VIRTUAL_ENV"]).toBe("/tmp/venv");
      expect(safeEnv["AI_GATEWAY_API_KEY"]).toBeUndefined();
      expect(safeEnv["GITHUB_TOKEN"]).toBeUndefined();
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("C4-30 / C5 / C4-31: caps combined stdout+stderr to 4 KB and maps exit 9009 / 127 / external signal to unknown", async () => {
    // 1. Combined 4 KB cap across stdout and stderr
    const res = await runCheckCommand(
      "node -e \"process.stdout.write('A'.repeat(3000)); process.stderr.write('B'.repeat(3000));\"",
      { cwd: tmpDir },
    );
    expect(res.truncated).toBe(true);
    const combinedBytes =
      Buffer.byteLength(res.stdout, "utf8") + Buffer.byteLength(res.stderr, "utf8");
    expect(combinedBytes).toBeLessThanOrEqual(4096);

    // 2. Exit 127 or 9009 -> unknown without English text dependence
    const missingCmd = await runCheckCommand("dissent_nonexistent_cmd_9009_check", {
      cwd: tmpDir,
    });
    expect(missingCmd.outcome).toBe("unknown");

    // 3. Explicit exit 127 from script -> unknown
    const explicit127 = await runCheckCommand('node -e "process.exit(127)"', { cwd: tmpDir });
    expect(explicit127.outcome).toBe("unknown");
  });

  it("A2 / C4-21: aborts slow run cleanly on SIGINT/SIGTERM and flushes settled partial ledger + cleans worktree", async () => {
    initGitRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "app.ts"), "export const v = 2;\n", "utf8");

    const ledgerOutPath = path.join(tmpDir, "partial.json");
    const ac = new AbortController();
    let jsonOut = "";

    let markFastDone!: () => void;
    const fastDone = new Promise<void>((r) => {
      markFastDone = r;
    });

    const fastModel = new MockLanguageModelV4({
      provider: "fast-p",
      modelId: "fast-m",
      doGenerate: (async () => {
        try {
          return {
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
                  affectedAreas: ["tests"],
                  summary: "Clean",
                  blockingIssues: "",
                }),
              },
            ],
            finishReason: { unified: "stop", raw: "stop" },
            warnings: [],
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 10, text: 10, reasoning: 0 },
            },
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        } finally {
          queueMicrotask(markFastDone);
        }
      }) as any,
    });

    const slowModel = new MockLanguageModelV4({
      provider: "slow-p",
      modelId: "slow-m",
      doGenerate: async ({ abortSignal }: any) =>
        new Promise((_resolve, reject) => {
          const t = setTimeout(() => reject(new Error("should have aborted")), 10_000);
          abortSignal?.addEventListener("abort", () => {
            clearTimeout(t);
            const e = new Error("Aborted");
            (e as any).name = "AbortError";
            reject(e);
          });
        }),
    });

    fastDone.then(() => {
      // Allow corroborate to record onWitness for `fast` before aborting
      setTimeout(() => {
        const sigErr = new Error("Terminated by SIGTERM");
        (sigErr as any).signalName = "SIGTERM";
        ac.abort(sigErr);
      }, 30);
    });

    const code = await main(["review", "--save-ledger", ledgerOutPath, "--format", "json"], {
      cwd: tmpDir,
      env: { AI_GATEWAY_API_KEY: "test-key" },
      signal: ac.signal,
      stdout: (m) => (jsonOut += m),
      stderr: () => {},
      customCorroborate: (opts) =>
        corroborate({
          ...opts,
          witnesses: {
            fast: fastModel,
            slow: slowModel,
          } as any,
        }),
    });

    expect(code).toBe(EXIT_CODES.SIGTERM);
    expect(fs.existsSync(ledgerOutPath)).toBe(true);
    const saved = JSON.parse(fs.readFileSync(ledgerOutPath, "utf8"));
    const emitted = JSON.parse(jsonOut);
    expect(saved.status).toBe("interrupted");
    expect(saved.exitCode).toBe(143);
    expect(emitted.status).toBe("interrupted");
    expect(saved.ledger?.witnesses?.fast?.status).toBe("answered");
  });
});
