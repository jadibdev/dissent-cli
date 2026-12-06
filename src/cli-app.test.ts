import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { corroborate, DissentArgumentError } from "dissent";
import { MockLanguageModelV4 } from "ai/test";
import { main } from "./cli-app.js";
import { EXIT_CODES } from "./core/exit-codes.js";
import { translateDirectModelId } from "./core/models.js";

describe("cli-app.ts main(argv, deps) in-process integration tests", () => {
  it("presets command lists available presets and exits 0", async () => {
    let out = "";
    const code = await main(["presets"], {
      stdout: (m) => (out += m),
    });
    expect(code).toBe(EXIT_CODES.CLEAN);
    expect(out).toContain("code-review");
    expect(out).toContain("bug-diagnosis");
    expect(out).toContain("architecture-decision");
    expect(out).toContain("security-audit");
    expect(out).toContain("ask-general");
    expect(out).not.toContain("dissentrc.schema");
  });

  it("presets <name> outputs preset JSON and exits 0", async () => {
    let out = "";
    const code = await main(["presets", "code-review"], {
      stdout: (m) => (out += m),
    });
    expect(code).toBe(EXIT_CODES.CLEAN);
    const parsed = JSON.parse(out);
    expect(parsed.id).toBe("code-review");
    expect(parsed.version).toBe(1);
    expect(parsed.templateHash).toBeDefined();
  });

  it("presets <invalid> writes error to stderr and exits 1", async () => {
    let err = "";
    const code = await main(["presets", "invalid-preset-xyz"], {
      stderr: (m) => (err += m),
    });
    expect(code).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(err).toContain("Unknown preset 'invalid-preset-xyz'");
  });

  it("review exits 1 on mutually exclusive diff target flags", async () => {
    let err = "";
    const code = await main(["review", "--staged", "--base", "main"], {
      stderr: (m) => (err += m),
    });
    expect(code).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(err).toContain("Mutually exclusive diff targets specified");
  });

  it("review exits 1 if --check is attempted on external PR diff without worktree", async () => {
    let err = "";
    const code = await main(["review", "--pr", "123", "--check", "npm test"], {
      stderr: (m) => (err += m),
    });
    expect(code).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(err).toContain("Cannot run --check against external or patch diffs");
  });

  it("review --dry-run prints plan and routes with 0 network calls and exits 0", async () => {
    let out = "";
    const code = await main(["review", "--dry-run"], {
      stdout: (m) => (out += m),
    });
    expect(code).toBe(EXIT_CODES.CLEAN);
    const parsed = JSON.parse(out);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.routes.length).toBeGreaterThanOrEqual(3);
    expect(parsed.diff).toBeDefined();
  });

  it("ask exits 1 when prompt is missing", async () => {
    let err = "";
    const code = await main(["ask"], {
      stderr: (m) => (err += m),
    });
    expect(code).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(err).toContain("No question prompt provided");
  });

  it("ask --dry-run prints routes and question context and exits 0", async () => {
    let out = "";
    const code = await main(["ask", "How do I optimize this query?", "--dry-run"], {
      stdout: (m) => (out += m),
    });
    expect(code).toBe(EXIT_CODES.CLEAN);
    const parsed = JSON.parse(out);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.preset.id).toBe("ask-general");
  });

  it("review --models comma-separated splits into 3 distinct routes", async () => {
    let out = "";
    const code = await main(
      [
        "review",
        "--models",
        "openai/gpt-4o-mini,google/gemini-2.5-flash,zai/glm-4.7-flash",
        "--dry-run",
      ],
      { stdout: (m) => (out += m) },
    );
    expect(code).toBe(EXIT_CODES.CLEAN);
    const parsed = JSON.parse(out);
    expect(parsed.routes).toHaveLength(3);
  });

  it("review rejects shell-injection payloads in --base and --pr", async () => {
    let errBase = "";
    const codeBase = await main(["review", "--base", "main; touch pwned"], {
      stderr: (m) => (errBase += m),
    });
    expect(codeBase).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(fs.existsSync("pwned")).toBe(false);

    let errPr = "";
    const codePr = await main(["review", "--pr", "123; touch pwned"], {
      stderr: (m) => (errPr += m),
    });
    expect(codePr).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(fs.existsSync("pwned")).toBe(false);
  });

  it("review --no-epistemic-exit suppresses exit 2 to 0 via argv", async () => {
    const tmpPatch = path.join(os.tmpdir(), `dissent-test-${Date.now()}.diff`);
    fs.writeFileSync(
      tmpPatch,
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
      "utf8",
    );
    try {
      let out = "";
      let err = "";
      const okModel = new MockLanguageModelV4({
        provider: "test-provider",
        modelId: "ok-model",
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
                summary: "Looks good",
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
      const failModel = new MockLanguageModelV4({
        provider: "test-provider",
        modelId: "fail-model",
        doGenerate: async () => {
          throw new Error("timeout");
        },
      });
      const code = await main(["review", tmpPatch, "--no-epistemic-exit", "--format", "json"], {
        stdout: (m) => (out += m),
        stderr: (m) => (err += m),
        modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
        customCorroborate: (opts) =>
          corroborate({
            ...opts,
            witnesses: { a: okModel, b: failModel, c: failModel } as any,
          }),
      });
      expect(code, err).toBe(EXIT_CODES.CLEAN);
      const parsed = JSON.parse(out);
      expect(parsed.exitCode).toBe(EXIT_CODES.CLEAN);
      expect(parsed.status).toBe("insufficient-quorum");
    } finally {
      fs.rmSync(tmpPatch, { force: true });
    }
  });

  it("review maps DissentArgumentError to exit 1 and unexpected corroborate throws to exit 3", async () => {
    const tmpPatch = path.join(os.tmpdir(), `dissent-err-${Date.now()}.diff`);
    fs.writeFileSync(
      tmpPatch,
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
      "utf8",
    );
    try {
      const argCode = await main(["review", tmpPatch], {
        stdout: () => {},
        stderr: () => {},
        modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
        customCorroborate: async () => {
          throw new DissentArgumentError("too-few-witnesses", "witnesses", "Invalid model");
        },
      });
      expect(argCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);

      const transientCode = await main(["review", tmpPatch], {
        stdout: () => {},
        stderr: () => {},
        modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
        customCorroborate: async () => {
          throw new Error("ECONNRESET");
        },
      });
      expect(transientCode).toBe(EXIT_CODES.ALL_PROVIDERS_FAILED);
    } finally {
      fs.rmSync(tmpPatch, { force: true });
    }
  });

  it("exits 2 with status 'blocked' on unanimous or any-quorum blocking code-review verdicts", async () => {
    const tmpPatch = path.join(os.tmpdir(), `dissent-gate-cr-${Date.now()}.diff`);
    fs.writeFileSync(
      tmpPatch,
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ a/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
      "utf8",
    );
    const makeReviewModel = (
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
                affectedAreas: ["tests"],
                summary: "Review summary",
                blockingIssues: "",
                ...overrides,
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

    try {
      // Unanimous hasBlockingIssue: true -> must exit 2 (blocked), never 0
      let out = "";
      const badA = makeReviewModel("provider-a", "model-a", {
        hasBlockingIssue: true,
        blockingIssues: "SQLi",
      });
      const badB = makeReviewModel("provider-b", "model-b", {
        hasBlockingIssue: true,
        blockingIssues: "SQLi",
      });
      const unanimousCode = await main(["review", tmpPatch, "--format", "json"], {
        stdout: (m) => (out += m),
        stderr: () => {},
        modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
        customCorroborate: (opts) =>
          corroborate({ ...opts, witnesses: { a: badA, b: badB } as any }),
      });
      expect(unanimousCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
      const parsedUnanimous = JSON.parse(out);
      expect(parsedUnanimous.status).toBe("blocked");
      expect(parsedUnanimous.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);

      // Single consistent witness flags weakensTests: true with --gate-quorum any -> blocked
      let outAny = "";
      const okModel = makeReviewModel("provider-a", "model-a", {});
      const weakensModel = makeReviewModel("provider-b", "model-b", {
        weakensTests: true,
        hasBlockingIssue: true,
        blockingIssues: "Removed assertion",
      });
      const anyCode = await main(["review", tmpPatch, "--gate-quorum", "any", "--format", "json"], {
        stdout: (m) => (outAny += m),
        stderr: () => {},
        modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
        customCorroborate: (opts) =>
          corroborate({ ...opts, witnesses: { a: okModel, b: weakensModel } as any }),
      });
      expect(anyCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
      expect(JSON.parse(outAny).status).toBe("blocked");
    } finally {
      fs.rmSync(tmpPatch, { force: true });
    }
  });

  it("exits 2 with status 'blocked' on security-audit high/critical vulnerability, not low", async () => {
    const tmpPatch = path.join(os.tmpdir(), `dissent-gate-sec-${Date.now()}.diff`);
    fs.writeFileSync(
      tmpPatch,
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ a/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
      "utf8",
    );
    const makeSecModel = (
      provider: string,
      modelId: string,
      hasVulnerability: boolean,
      severity: string,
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
                hasVulnerability,
                severity,
                category: hasVulnerability ? "injection" : "none",
                promptInjectionSuspected: false,
                exploitScenario: hasVulnerability ? "Exploit" : "None",
                remediation: hasVulnerability ? "Fix" : "None",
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

    try {
      let outHigh = "";
      const highCode = await main(
        ["review", tmpPatch, "--preset", "security-audit", "--format", "json"],
        {
          stdout: (m) => (outHigh += m),
          stderr: () => {},
          modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
          customCorroborate: (opts) =>
            corroborate({
              ...opts,
              witnesses: {
                a: makeSecModel("provider-a", "model-a", true, "high"),
                b: makeSecModel("provider-b", "model-b", true, "high"),
              } as any,
            }),
        },
      );
      expect(highCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
      expect(JSON.parse(outHigh).status).toBe("blocked");

      let outLow = "";
      const lowCode = await main(
        ["review", tmpPatch, "--preset", "security-audit", "--format", "json"],
        {
          stdout: (m) => (outLow += m),
          stderr: () => {},
          modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
          customCorroborate: (opts) =>
            corroborate({
              ...opts,
              witnesses: {
                a: makeSecModel("provider-a", "model-a", true, "low"),
                b: makeSecModel("provider-b", "model-b", true, "low"),
              } as any,
            }),
        },
      );
      expect(lowCode).toBe(EXIT_CODES.CLEAN);
      expect(JSON.parse(outLow).status).toBe("clear");
    } finally {
      fs.rmSync(tmpPatch, { force: true });
    }
  });

  it("spawns compiled dist/cli.js binary when built", () => {
    const binPath = path.resolve(process.cwd(), "dist/cli.js");
    expect(fs.existsSync(binPath)).toBe(true);
    const versionOut = execFileSync(process.execPath, [binPath, "--version"], {
      encoding: "utf8",
    }).trim();
    expect(versionOut).toMatch(/^\d+\.\d+\.\d+/);

    const presetsOut = execFileSync(process.execPath, [binPath, "presets"], {
      encoding: "utf8",
    });
    expect(presetsOut).toContain("code-review");
    expect(presetsOut).not.toContain("dissentrc.schema");
  });

  it("rejects non-integer --timeout and fails fast when author exclusion leaves < 2 witnesses", async () => {
    let err = "";
    const badIntCode = await main(["review", "--timeout", "abc", "--dry-run"], {
      stdout: () => {},
      stderr: (m) => (err += m),
    });
    expect(badIntCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(err).toContain("positive integer");

    const tmpPatch = path.join(os.tmpdir(), `dissent-author-${Date.now()}.diff`);
    fs.writeFileSync(
      tmpPatch,
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ a/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
      "utf8",
    );
    try {
      let authorErr = "";
      const authorCode = await main(
        [
          "review",
          tmpPatch,
          "--models",
          "anthropic/claude-3.5-sonnet,openai/gpt-4o-mini",
          "--author-model",
          "claude-3-5-sonnet",
        ],
        {
          stdout: () => {},
          stderr: (m) => (authorErr += m),
          modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
        },
      );
      expect(authorCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
      expect(authorErr).toContain("fewer than 2 witnesses");
    } finally {
      fs.rmSync(tmpPatch, { force: true });
    }
  });

  it("supports --save-ledger and CliEnvelope unwrapping in adjudicate", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-p5-"));
    const tmpPatch = path.join(tmpDir, "change.diff");
    const ledgerPath = path.join(tmpDir, "saved-envelope.json");
    const evPath = path.join(tmpDir, "evidence.json");
    fs.writeFileSync(
      tmpPatch,
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ a/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
      "utf8",
    );
    fs.writeFileSync(
      evPath,
      JSON.stringify([
        {
          source: "ci-check",
          outcome: "pass",
          claim: { path: "/hasBlockingIssue", value: false },
        },
      ]),
      "utf8",
    );

    const makeOk = (provider: string, modelId: string) =>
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

    try {
      const revCode = await main(
        ["review", tmpPatch, "--save-ledger", ledgerPath, "--format", "json"],
        {
          stdout: () => {},
          stderr: () => {},
          modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
          customCorroborate: (opts) =>
            corroborate({
              ...opts,
              witnesses: {
                a: makeOk("provider-a", "model-a"),
                b: makeOk("provider-b", "model-b"),
              } as any,
            }),
        },
      );
      expect(revCode).toBe(EXIT_CODES.CLEAN);
      expect(fs.existsSync(ledgerPath)).toBe(true);

      let adjOut = "";
      const adjCode = await main(
        ["adjudicate", ledgerPath, "--check", 'node -e "process.exit(0)"', "--format", "json"],
        {
          stdout: (m) => (adjOut += m),
          stderr: () => {},
        },
      );
      expect(adjCode).toBe(EXIT_CODES.CLEAN);
      expect(JSON.parse(adjOut).adjudication.verdict).toBe("confirmed");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("M1: repeatable -f/--files and -m/--models do not swallow positional patch target", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-m1-"));
    const ctxFile = path.join(tmpDir, "ctx.ts");
    const patchFile = path.join(tmpDir, "change.diff");
    fs.writeFileSync(ctxFile, "export const x = 1;\n", "utf8");
    fs.writeFileSync(
      patchFile,
      "diff --git a/ctx.ts b/ctx.ts\n--- a/ctx.ts\n+++ a/ctx.ts\n@@ -1 +1 @@\n-export const x = 1;\n+export const x = 2;\n",
      "utf8",
    );
    try {
      let out = "";
      let err = "";
      const code = await main(
        [
          "review",
          "-f",
          ctxFile,
          "-m",
          "openai/gpt-4o-mini",
          "-m",
          "google/gemini-2.5-flash",
          patchFile,
          "--dry-run",
        ],
        {
          cwd: tmpDir,
          stdout: (m) => (out += m),
          stderr: (m) => (err += m),
        },
      );
      expect(code, err).toBe(EXIT_CODES.CLEAN);
      const parsed = JSON.parse(out);
      expect(parsed.diff.target).toBe("patch-file");
      expect(parsed.contextFiles).toContain(ctxFile);
      expect(parsed.routes.length).toBe(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("end-to-end C1: B2 adjudicate re-evaluates gate, B3 --no-epistemic-exit never suppresses blocked, B4 envelope.gate & text banner", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-c1-e2e-"));
    const tmpPatch = path.join(tmpDir, "change.diff");
    const ledgerPath = path.join(tmpDir, "blocked-envelope.json");
    fs.writeFileSync(
      tmpPatch,
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ a/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
      "utf8",
    );

    const makeBlocking = (provider: string, modelId: string) =>
      new MockLanguageModelV4({
        provider,
        modelId,
        doGenerate: (async () => ({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                contextSufficient: true,
                hasBlockingIssue: true,
                weakensTests: false,
                changesPublicApi: false,
                securityConcern: false,
                promptInjectionSuspected: false,
                introducesRegressionRisk: "low",
                missingTests: false,
                affectedAreas: ["tests"],
                summary: "Blocking issue",
                blockingIssues: "Auth bypass",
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

    const makeFailing = (provider: string, modelId: string) =>
      new MockLanguageModelV4({
        provider,
        modelId,
        doGenerate: async () => {
          throw new Error("timeout");
        },
      });

    try {
      // 1. Unanimous blocking review with --save-ledger and text output (B4)
      let textOut = "";
      const revCode = await main(["review", tmpPatch, "--save-ledger", ledgerPath], {
        stdout: (m) => (textOut += m),
        stderr: () => {},
        modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
        customCorroborate: (opts) =>
          corroborate({
            ...opts,
            witnesses: {
              a: makeBlocking("provider-a", "model-a"),
              b: makeBlocking("provider-b", "model-b"),
            } as any,
          }),
      });
      expect(revCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
      expect(textOut).toContain("## Verdict gate: BLOCKED (a, b)");

      const savedEnv = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
      expect(savedEnv.gate.blocked).toBe(true);
      expect(savedEnv.gate.triggeredBy).toEqual(["a", "b"]);

      // 2. B2: adjudicate with a passing check MUST still exit 2 (blocked)
      let adjOut = "";
      const adjCode = await main(
        ["adjudicate", ledgerPath, "--check", 'node -e "process.exit(0)"', "--format", "json"],
        { stdout: (m) => (adjOut += m), stderr: () => {} },
      );
      expect(adjCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
      const parsedAdj = JSON.parse(adjOut);
      expect(parsedAdj.status).toBe("blocked");
      expect(parsedAdj.gate.blocked).toBe(true);

      // 3. B3: --no-epistemic-exit with blocked + answered = 1 MUST still exit 2 (blocked)
      let oneOut = "";
      const oneCode = await main(["review", tmpPatch, "--no-epistemic-exit", "--format", "json"], {
        stdout: (m) => (oneOut += m),
        stderr: () => {},
        modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
        customCorroborate: (opts) =>
          corroborate({
            ...opts,
            witnesses: {
              a: makeBlocking("provider-a", "model-a"),
              b: makeFailing("provider-b", "model-b"),
            } as any,
          }),
      });
      expect(oneCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
      expect(JSON.parse(oneOut).status).toBe("blocked");

      // 4. B3: --no-epistemic-exit with blocked + uncertain MUST still exit 2 (blocked)
      const evPath = path.join(tmpDir, "uncertain-ev.json");
      fs.writeFileSync(
        evPath,
        JSON.stringify({
          source: "unrelated-tool",
          outcome: "pass",
          claim: { path: "/weakensTests", value: false },
        }),
        "utf8",
      );
      let uncOut = "";
      const uncCode = await main(
        ["adjudicate", ledgerPath, "--evidence", evPath, "--no-epistemic-exit", "--format", "json"],
        { stdout: (m) => (uncOut += m), stderr: () => {} },
      );
      expect(uncCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
      expect(JSON.parse(uncOut).status).toBe("blocked");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("B5 & custom --schema: resolves bare --author-model cleanly, warns on unmatched bare ID, and disables gate for --schema", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-b5-"));
    const tmpPatch = path.join(tmpDir, "change.diff");
    fs.writeFileSync(
      tmpPatch,
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ a/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
      "utf8",
    );
    const makeOk = (provider: string, modelId: string) =>
      new MockLanguageModelV4({
        provider,
        modelId,
        doGenerate: (async () => ({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                contextSufficient: true,
                hasBlockingIssue: true,
                weakensTests: false,
                changesPublicApi: false,
                securityConcern: false,
                promptInjectionSuspected: false,
                introducesRegressionRisk: "low",
                missingTests: false,
                affectedAreas: ["tests"],
                summary: "Ok",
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

    try {
      // Bare --author-model resolves to canonical openai/gpt-4o-mini without crashing dissent
      let capturedProvenance: unknown;
      const bareCode = await main(
        [
          "review",
          tmpPatch,
          "--models",
          "openai/gpt-4o-mini,google/gemini-2.5-flash,zai/glm-4.7-flash",
          "--author-model",
          "gpt-4o-mini",
          "--format",
          "json",
        ],
        {
          stdout: () => {},
          stderr: () => {},
          modelResolverDeps: {
            env: { AI_GATEWAY_API_KEY: "test-key" },
            customLoader: (r) => makeOk(r.provider, r.modelId),
          },
          customCorroborate: (opts) => {
            capturedProvenance = opts.provenance;
            return corroborate(opts);
          },
        },
      );
      expect(bareCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
      expect((capturedProvenance as any)?.authorModels).toEqual(["openai/gpt-4o-mini"]);

      // O1: direct:anthropic dotted model ID translates to dashed canonical ID for dissent exclusion
      let directOut = "";
      let directErr = "";
      const directCode = await main(
        [
          "review",
          tmpPatch,
          "-m",
          "direct:anthropic/claude-sonnet-4.5",
          "-m",
          "direct:openai/gpt-4o-mini",
          "-m",
          "direct:google/gemini-2.5-flash",
          "--author-model",
          "anthropic/claude-sonnet-4.5",
          "--format",
          "json",
        ],
        {
          stdout: (m) => (directOut += m),
          stderr: (m) => (directErr += m),
          modelResolverDeps: {
            env: {
              ANTHROPIC_API_KEY: "test-key",
              OPENAI_API_KEY: "test-key",
              GOOGLE_GENERATIVE_AI_API_KEY: "test-key",
            },
            customLoader: (r) => makeOk(r.provider, translateDirectModelId(r.provider, r.modelId)),
          },
          customCorroborate: (opts) => corroborate(opts),
        },
      );
      expect(directCode, directErr).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
      const parsedDirect = JSON.parse(directOut);
      expect(parsedDirect.authorExclusionMatched).toBe(true);
      expect(parsedDirect.ledger.independence.excludedWitnesses.length).toBe(1);

      // Unmatched bare --author-model warns without crashing
      let warnErr = "";
      let unmatchedOut = "";
      const unmatchedCode = await main(
        [
          "review",
          tmpPatch,
          "--models",
          "openai/gpt-4o-mini,google/gemini-2.5-flash",
          "--author-model",
          "nonexistent-bare-model",
          "--format",
          "json",
        ],
        {
          stdout: (m) => (unmatchedOut += m),
          stderr: (m) => (warnErr += m),
          modelResolverDeps: {
            env: { AI_GATEWAY_API_KEY: "test-key" },
            customLoader: (r) => makeOk(r.provider, r.modelId),
          },
          customCorroborate: (opts) => corroborate(opts),
        },
      );
      expect(unmatchedCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
      expect(warnErr).toContain("did not match any requested witness");
      expect(JSON.parse(unmatchedOut).authorExclusionMatched).toBe(false);

      // Custom --schema disables verdict gate (gate: null)
      let schemaOut = "";
      const customSchema = JSON.stringify({
        type: "object",
        required: ["hasBlockingIssue"],
        properties: { hasBlockingIssue: { type: "boolean" } },
      });
      const makeCustomModel = (provider: string, modelId: string) =>
        new MockLanguageModelV4({
          provider,
          modelId,
          doGenerate: (async () => ({
            content: [{ type: "text", text: JSON.stringify({ hasBlockingIssue: true }) }],
            finishReason: { unified: "stop", raw: "stop" },
            warnings: [],
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 10, text: 10, reasoning: 0 },
            },
            rawCall: { rawPrompt: null, rawSettings: {} },
          })) as any,
        });
      const schemaCode = await main(
        ["review", tmpPatch, "--schema", customSchema, "--format", "json"],
        {
          stdout: (m) => (schemaOut += m),
          stderr: () => {},
          modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
          customCorroborate: (opts) =>
            corroborate({
              ...opts,
              witnesses: {
                a: makeCustomModel("provider-a", "model-a"),
                b: makeCustomModel("provider-b", "model-b"),
              } as any,
            }),
        },
      );
      expect(schemaCode).toBe(EXIT_CODES.CLEAN);
      const parsedSchema = JSON.parse(schemaOut);
      expect(parsedSchema.gate).toBeNull();
      expect(parsedSchema.status).toBe("clear");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("exports handleReview, handleAdjudicate, and types from built dist/cli-app.js for in-process factory use", async () => {
    const distJsPath = path.resolve(process.cwd(), "dist/cli-app.js");
    const distDtsPath = path.resolve(process.cwd(), "dist/cli-app.d.ts");
    expect(fs.existsSync(distJsPath)).toBe(true);
    expect(fs.existsSync(distDtsPath)).toBe(true);

    const dtsText = fs.readFileSync(distDtsPath, "utf8");
    expect(dtsText).toContain("handleReview");
    expect(dtsText).toContain("handleAdjudicate");
    expect(dtsText).toContain("CliEnvelope");
    expect(dtsText).toContain("ReviewOptions");
    expect(dtsText).toContain("GateEnvelopeResult");

    const builtPkg = await import(pathToFileURL(distJsPath).href);
    expect(typeof builtPkg.handleReview).toBe("function");
    expect(typeof builtPkg.handleAdjudicate).toBe("function");

    const makeBlocking = (provider: string, modelId: string) =>
      new MockLanguageModelV4({
        provider,
        modelId,
        doGenerate: (async () => ({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                contextSufficient: true,
                hasBlockingIssue: true,
                weakensTests: false,
                changesPublicApi: false,
                securityConcern: false,
                promptInjectionSuspected: false,
                introducesRegressionRisk: "low",
                missingTests: false,
                affectedAreas: ["auth-security"],
                summary: "Auth bypass",
                blockingIssues: "Bypassed admin check",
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

    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-dist-api-"));
    try {
      const beforeEntries = fs.readdirSync(scratchDir);
      const res = await builtPkg.handleReview(
        {
          patchFile: path.resolve(process.cwd(), "scripts/smoke-fixtures/bad.diff"),
          quiet: true,
        },
        {
          cwd: scratchDir,
          stdout: () => {},
          stderr: () => {},
          modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
          customCorroborate: (opts: any) =>
            corroborate({
              ...opts,
              witnesses: {
                a: makeBlocking("provider-a", "model-a"),
                b: makeBlocking("provider-b", "model-b"),
              } as any,
            }),
        },
      );
      const afterEntries = fs.readdirSync(scratchDir);
      expect(afterEntries).toEqual(beforeEntries);
      expect(res.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
      expect(res.envelope?.status).toBe("blocked");
      expect(res.envelope?.gate?.blocked).toBe(true);
      expect(res.envelope?.gate?.triggeredBy).toEqual(["a", "b"]);
    } finally {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
  });
});
