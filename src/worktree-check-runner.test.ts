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
import { createPipelineRuntime, dispatch } from "./core/run-pipeline.js";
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

describe("6-target worktrees, check runner, containment & signal partial flush", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-worktree-"));
  });

  afterEach(() => {
    try {
      execFileSync("git", ["worktree", "prune"], { cwd: tmpDir, stdio: "ignore" });
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("--base --check refuses dirty tracked tree without --worktree and checks out HEAD in worktree with --worktree", async () => {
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

  it("loadContext with gitRev never falls back to host disk and marks missing revision files unavailable", () => {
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

  it("fetchPrHeadRef & createIsolatedWorktree support non-origin remote refs and clean temporary refs", async () => {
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

  it("enforces --check-cwd containment, --check-timeout, --check-env, toolchain vars, and --show-check-output", async () => {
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

  it("caps combined stdout+stderr to 4 KB and maps exit 9009 / 127 / external signal to unknown", async () => {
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

  it("aborts slow run cleanly on SIGINT/SIGTERM and flushes settled partial ledger + cleans worktree", async () => {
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

  it("detects structural envMissing for Node/Python worktrees, skips Yarn PnP, and never downgrades code stderr failures", async () => {
    // 1. Fresh worktree with devDependencies only and no node_modules -> envMissing: true, never spawned
    const pkgDir = path.join(tmpDir, "node-wt");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ devDependencies: { vitest: "^2.0.0" }, scripts: { test: "vitest run" } }),
    );
    const nodeMissing = await runCheckCommand("pnpm run test", {
      cwd: pkgDir,
      name: "test",
      source: "auto-check",
      stack: "node",
      isFreshWorktree: true,
      worktreeRoot: pkgDir,
    });
    expect(nodeMissing.outcome).toBe("unknown");
    expect(nodeMissing.envMissing).toBe(true);
    expect(nodeMissing.exitCode).toBeNull();

    // 2. Lockfile-only directory without node_modules -> envMissing: true (even on host checkout)
    const lockOnlyDir = path.join(tmpDir, "lock-only");
    fs.mkdirSync(lockOnlyDir, { recursive: true });
    fs.writeFileSync(path.join(lockOnlyDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    fs.writeFileSync(path.join(lockOnlyDir, "package.json"), JSON.stringify({ name: "demo" }));
    const lockMissing = await runCheckCommand("pnpm run test", {
      cwd: lockOnlyDir,
      hostRepoRoot: lockOnlyDir,
    });
    expect(lockMissing.outcome).toBe("unknown");
    expect(lockMissing.envMissing).toBe(true);

    // 3. Yarn Plug'n'Play (.pnp.cjs) has no node_modules by design -> NOT flagged as envMissing
    const pnpDir = path.join(tmpDir, "yarn-pnp");
    fs.mkdirSync(pnpDir, { recursive: true });
    fs.writeFileSync(
      path.join(pnpDir, "package.json"),
      JSON.stringify({ devDependencies: { jest: "^29.0.0" } }),
    );
    fs.writeFileSync(path.join(pnpDir, ".pnp.cjs"), "// yarn pnp");
    const pnpRes = await runCheckCommand('node -e "process.exit(0)"', {
      cwd: pnpDir,
      stack: "node",
      isFreshWorktree: true,
      worktreeRoot: pnpDir,
    });
    expect(pnpRes.envMissing).toBeUndefined();
    expect(pnpRes.outcome).toBe("pass");

    // 4. Fresh worktree with host .venv absent in worktree -> Python envMissing: true
    const pyHost = path.join(tmpDir, "py-host");
    const pyWt = path.join(tmpDir, "py-wt");
    fs.mkdirSync(path.join(pyHost, ".venv"), { recursive: true });
    fs.mkdirSync(pyWt, { recursive: true });
    const pyMissing = await runCheckCommand("pytest", {
      cwd: pyWt,
      stack: "python",
      isFreshWorktree: true,
      worktreeRoot: pyWt,
      hostRepoRoot: pyHost,
    });
    expect(pyMissing.outcome).toBe("unknown");
    expect(pyMissing.envMissing).toBe(true);

    // 5. Real code failure printing Cannot find module './deleted' / No module named foo stays outcome: fail
    const brokenCodeDir = path.join(tmpDir, "broken-code");
    fs.mkdirSync(path.join(brokenCodeDir, "node_modules"), { recursive: true });
    fs.writeFileSync(
      path.join(brokenCodeDir, "package.json"),
      JSON.stringify({ devDependencies: { vitest: "^2.0.0" } }),
    );
    const brokenRes = await runCheckCommand(
      `node -e "console.error('Error: Cannot find module ./deleted'); console.error('ModuleNotFoundError: No module named foo'); process.exit(1)"`,
      {
        cwd: brokenCodeDir,
        stack: "node",
        isFreshWorktree: true,
        worktreeRoot: brokenCodeDir,
      },
    );
    expect(brokenRes.outcome).toBe("fail");
    expect(brokenRes.envMissing).toBeUndefined();
  });

  it("previews reviewed-revision package.json in --auto-check --dry-run, fails before spend on envMissing, and requires --auto-check for repo checks", async () => {
    initGitRepo(tmpDir);
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({
        packageManager: "pnpm@9.0.0",
        devDependencies: { vitest: "^2.0.0" },
        scripts: {
          test: "vitest run",
          "test:watch": "vitest",
          dev: "vite",
        },
      }) + "\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".dissentrc.json"),
      JSON.stringify({
        checks: { repoTest: "node -e \"require('fs').writeFileSync('ran-repo.txt','1')\"" },
      }),
    );
    execFileSync("git", ["add", "package.json", ".dissentrc.json"], {
      cwd: tmpDir,
      stdio: "ignore",
    });
    execFileSync("git", ["commit", "-m", "add manifests"], { cwd: tmpDir, stdio: "ignore" });
    fs.writeFileSync(path.join(tmpDir, "app.ts"), "export const v = 2;\n", "utf8");

    // 1. --trust-repo-config alone NEVER executes repo .dissentrc.json checks
    let trustCorroborateCalled = false;
    const trustCode = await main(["review", "--trust-repo-config", "--format", "json"], {
      cwd: tmpDir,
      env: { AI_GATEWAY_API_KEY: "test-key" },
      stdout: () => {},
      stderr: () => {},
      customCorroborate: (opts) => {
        trustCorroborateCalled = true;
        return corroborate({
          ...opts,
          witnesses: {
            a: makeCodeReviewOk("pa", "ma"),
            b: makeCodeReviewOk("pb", "mb"),
          } as any,
        });
      },
    });
    expect(trustCode).toBe(EXIT_CODES.CLEAN);
    expect(trustCorroborateCalled).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "ran-repo.txt"))).toBe(false);

    // 2. --auto-check --dry-run previews reviewed-revision scripts + bodies without executing
    let dryOut = "";
    const dryCode = await main(["review", "--auto-check", "--dry-run"], {
      cwd: tmpDir,
      env: { AI_GATEWAY_API_KEY: "test-key" },
      stdout: (m) => (dryOut += m),
      stderr: () => {},
    });
    expect(dryCode).toBe(EXIT_CODES.CLEAN);
    const dryJson = JSON.parse(dryOut);
    expect(dryJson.wouldRunChecks).toEqual([
      {
        name: "test",
        command: "pnpm run test",
        source: "auto-check",
        stack: "node",
        scriptBody: "vitest run",
      },
    ]);

    // 3. --auto-check on Node repo without node_modules fails BEFORE calling customCorroborate (exit 1, $0 spend)
    let envOut = "";
    let spendCorroborateCalled = false;
    const envCode = await main(
      ["review", "--auto-check", "--no-epistemic-exit", "--format", "json"],
      {
        cwd: tmpDir,
        env: { AI_GATEWAY_API_KEY: "test-key" },
        stdout: (m) => (envOut += m),
        stderr: () => {},
        customCorroborate: (opts) => {
          spendCorroborateCalled = true;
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
    expect(envCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(spendCorroborateCalled).toBe(false);
    const envParsed = JSON.parse(envOut);
    expect(envParsed.error?.code).toBe("check-env-missing");
    expect(envParsed.checks?.[0]?.envMissing).toBe(true);

    // 4. Mixed real fail + envMissing -> proceeds to exit 4 and keeps envMissing row in CliEnvelope.checks
    let mixedOut = "";
    const mixedCode = await main(
      [
        "review",
        "--check",
        'cargo=node -e "process.exit(1)"',
        "--check",
        "nodeTest=pnpm run test",
        "--format",
        "json",
      ],
      {
        cwd: tmpDir,
        env: { AI_GATEWAY_API_KEY: "test-key" },
        stdout: (m) => (mixedOut += m),
        stderr: () => {},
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
    expect(mixedCode).toBe(EXIT_CODES.DETERMINISTIC_REJECTION);
    const mixedParsed = JSON.parse(mixedOut);
    expect(mixedParsed.checks.find((c: any) => c.name === "cargo")?.outcome).toBe("fail");
    expect(mixedParsed.checks.find((c: any) => c.name === "nodeTest")?.envMissing).toBe(true);
  });

  it("aborts with auto-check-mismatch before running any command when worktree checks differ from preview", async () => {
    initGitRepo(tmpDir);
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({
        scripts: { test: "node -e \"require('fs').writeFileSync('must-not-run.txt','1')\"" },
      }) + "\n",
    );
    execFileSync("git", ["add", "package.json"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "add pkg"], { cwd: tmpDir, stdio: "ignore" });

    let corroborateCalled = false;
    const runtime = createPipelineRuntime(
      {
        cwd: tmpDir,
        env: { AI_GATEWAY_API_KEY: "test-key" },
        stdout: () => {},
        stderr: () => {},
        customCorroborate: (opts) => {
          corroborateCalled = true;
          return corroborate(opts);
        },
      },
      { format: "json", gating: true },
    );

    const res = await dispatch(
      {
        kind: "review",
        diffRes: {
          diffText: "diff --git a/app.ts b/app.ts\n",
          rawPatchText: "diff --git a/app.ts b/app.ts\n",
          changedFiles: ["app.ts"],
          addedFiles: [],
          renameOnlyFiles: [],
          meta: {
            sha256: "abc",
            target: "base",
            totalBytes: 10,
            reviewedBytes: 10,
            limitBytes: 1000,
            truncated: false,
            untrackedIncluded: false,
            omittedFiles: [],
            blockedFiles: [],
          },
        },
        contextRes: {
          contextText: "",
          contextFiles: [],
          contextBytes: 0,
          truncated: false,
          blockedFiles: [],
          omittedFiles: [],
          omittedEntries: [],
          unavailableContextFiles: [],
          secretContentFindings: [],
        },
        allBlocked: [],
        reviewOpts: { base: "main", worktree: true, autoCheck: true, format: "json" },
        resolvedChecks: [
          {
            name: "test",
            command: "npm run test",
            source: "auto-check",
            stack: "node",
            scriptBody: "vitest run",
          },
        ],
        effectiveDiffLimitBytes: 1000,
        effectiveContextLimitBytes: 1000,
      },
      {
        resolvedPreset: undefined,
        presetMeta: undefined,
        normalizedSchemaBytes: 0,
        aiSchema: undefined,
        compare: undefined,
        strictCoverage: false,
        customSchemaInput: undefined,
        gateRule: null,
      },
      {
        parsedRoutes: [],
        effectiveRoutes: [],
        matchedAuthorRoutes: [],
        excludeAuthor: false,
        authorExclusionMatched: false,
      },
      { instructions: "", prompt: "" },
      {
        mode: "review",
        gating: true,
        blind: true,
        format: "json",
        failOn: "review-required",
        gateQuorum: undefined,
        noEpistemicExit: false,
        strictFillRequired: undefined,
        strictCoverage: undefined,
        timeoutMs: 30_000,
        maxRetries: 0,
        maxConcurrency: 2,
        maxOutputTokens: 8192,
        maxInputTokens: undefined,
        maxCost: undefined,
        escalateOnReview: true,
        quiet: true,
        allowTruncate: false,
        dryRun: false,
        worktree: true,
        saveLedger: undefined,
        requireOfflineReceipt: false,
        configOverrides: undefined,
      },
      runtime,
    );

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.failure.exitCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
      expect(res.failure.envelope?.error?.code).toBe("auto-check-mismatch");
    }
    expect(corroborateCalled).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "must-not-run.txt"))).toBe(false);
  });

  it("rejects --check combined with --auto-check and fails before spend when a toolchain binary is missing (127/9009)", async () => {
    initGitRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "app.ts"), "export const v = 2;\n", "utf8");

    // 1. Explicit --check + --auto-check -> exit 1 invalid-argument
    let comboOut = "";
    const comboCode = await main(
      ["review", "--check", 'node -e "process.exit(0)"', "--auto-check", "--format", "json"],
      {
        cwd: tmpDir,
        env: { AI_GATEWAY_API_KEY: "test-key" },
        stdout: (m) => (comboOut += m),
        stderr: () => {},
      },
    );
    expect(comboCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(JSON.parse(comboOut).error?.code).toBe("invalid-argument");

    // 2. Missing bare toolchain binary (cargo) on PATH -> envMissing: true, exits 1 BEFORE corroborate()
    const emptyBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-empty-path-"));
    try {
      let missingOut = "";
      let corroborateCalled = false;
      const missingCode = await main(
        ["review", "--check", "cargo test", "--no-epistemic-exit", "--format", "json"],
        {
          cwd: tmpDir,
          env: {
            AI_GATEWAY_API_KEY: "test-key",
            PATH: emptyBinDir,
            Path: emptyBinDir,
          },
          stdout: (m) => (missingOut += m),
          stderr: () => {},
          customCorroborate: (opts) => {
            corroborateCalled = true;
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
      expect(missingCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
      expect(corroborateCalled).toBe(false);
      const parsed = JSON.parse(missingOut);
      expect(parsed.error?.code).toBe("check-env-missing");
      expect(parsed.checks?.[0]?.envMissing).toBe(true);
    } finally {
      fs.rmSync(emptyBinDir, { recursive: true, force: true });
    }
  });
});
