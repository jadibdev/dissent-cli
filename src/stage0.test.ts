import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { corroborate } from "dissent";
import { z } from "zod";
import { main } from "./cli-app.js";
import { handleReview, handleAsk, handleAdjudicate } from "./core/handlers.js";
import { DEFAULT_MODEL_POOL } from "./core/models.js";
import { EXIT_CODES, resolveRunOutcome } from "./core/exit-codes.js";
import {
  getPackageRoot,
  getPackageVersion,
  getSchemasDirectory,
  getBundledSkillPath,
} from "./core/package-meta.js";
import { getBundledSkillContent } from "./core/skill.js";
import { createDissentMcpServer } from "./mcp.js";

function makeOkAskModel() {
  return new MockLanguageModelV4({
    provider: "test-provider",
    modelId: "test-model",
    doGenerate: (async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            confidence: "high",
            contextSufficient: true,
            answer: "Use RunOutcome.",
            caveatsAndAlternatives: "None",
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

describe("Stage 0 regressions: gate correctness, error envelopes, validation & metadata", () => {
  let tmpDir: string;
  let bigPatch: string;
  let smallPatch: string;
  let emptyPatch: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-stage0-"));
    bigPatch = path.join(tmpDir, "big.diff");
    smallPatch = path.join(tmpDir, "small.diff");
    emptyPatch = path.join(tmpDir, "empty.diff");

    const lines = Array.from({ length: 40 }, (_, i) => `+export const v${i} = ${i};`).join("\n");
    fs.writeFileSync(
      bigPatch,
      `diff --git a/big.ts b/big.ts\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/big.ts\n@@ -0,0 +1,40 @@\n${lines}\n`,
      "utf8",
    );
    fs.writeFileSync(
      smallPatch,
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ a/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
      "utf8",
    );
    fs.writeFileSync(emptyPatch, "", "utf8");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("C4-01: truncated diff without --allow-truncate exits 2 (not 3) and emits JSON envelope with diff.truncated=true", async () => {
    let out = "";
    let err = "";
    const code = await main(["review", bigPatch, "--max-diff-bytes", "80", "--format", "json"], {
      cwd: tmpDir,
      stdout: (m) => (out += m),
      stderr: (m) => (err += m),
    });

    expect(code, err).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
    const parsed = JSON.parse(out);
    expect(parsed.protocol).toBe("dissent-cli/1");
    expect(parsed.exitCode).toBe(2);
    expect(parsed.status).toBe("review-required");
    expect(parsed.gating).toBe(true);
    expect(parsed.diff?.truncated).toBe(true);
  });

  it("C4-02 / C4-27 / C4-35: rejects invalid enum flags, invalid --cmd-timeout, and --pr 0 with exit 1", async () => {
    const invalidInvocations: string[][] = [
      ["review", smallPatch, "--format", "xml"],
      ["review", smallPatch, "--context-mode", "bogus"],
      ["review", smallPatch, "--fail-on", "bogus"],
      ["review", "--pr", "0"],
      ["review", "--pr", "-1"],
      ["ask", "hello", "--format", "yaml"],
      ["ask", "hello", "--cmd-timeout", "abc"],
      ["ask", "hello", "--cmd-timeout", "0"],
      ["adjudicate", "missing.json", "--format", "xml"],
      ["skill", "--install", "unknown"],
      ["skill", "--scope", "global"],
    ];

    for (const argv of invalidInvocations) {
      let err = "";
      const code = await main(argv, {
        cwd: tmpDir,
        stdout: () => {},
        stderr: (m) => (err += m),
      });
      expect(code, `Expected exit 1 for ${argv.join(" ")}, got ${code}: ${err}`).toBe(
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      );
    }

    // Programmatic handler bypass must also reject invalid enum instead of failing open
    const progRes = await handleReview(
      {
        patchFile: smallPatch,
        failOn: "invalid-threshold" as any,
      },
      { cwd: tmpDir, stdout: () => {}, stderr: () => {} },
    );
    expect(progRes.exitCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
  });

  it("C4-05 / A1: emits a single JSON error envelope on stdout for every error under --format json", async () => {
    // 1. Commander parse error with --format json
    let cmdOut = "";
    const cmdCode = await main(["review", smallPatch, "--timeout", "abc", "--format", "json"], {
      cwd: tmpDir,
      stdout: (m) => (cmdOut += m),
      stderr: () => {},
    });
    expect(cmdCode).toBe(1);
    const cmdJson = JSON.parse(cmdOut);
    expect(cmdJson.protocol).toBe("dissent-cli/1");
    expect(cmdJson.exitCode).toBe(1);
    expect(cmdJson.status).toBe("error");
    expect(cmdJson.gating).toBe(true);
    expect(cmdJson.error?.code).toBe("invalid-argument");

    // 2. Empty diff error with --format json
    let emptyOut = "";
    const emptyCode = await main(["review", emptyPatch, "--format", "json"], {
      cwd: tmpDir,
      stdout: (m) => (emptyOut += m),
      stderr: () => {},
    });
    expect(emptyCode).toBe(1);
    const emptyJson = JSON.parse(emptyOut);
    expect(emptyJson.protocol).toBe("dissent-cli/1");
    expect(emptyJson.exitCode).toBe(1);
    expect(emptyJson.status).toBe("error");
    expect(emptyJson.gating).toBe(true);
    expect(emptyJson.error?.code).toBe("empty-diff");

    // 3. Non-gating ask error with --format json sets gating: false
    let askOut = "";
    const askCode = await main(["ask", "", "--format", "json"], {
      cwd: tmpDir,
      stdout: (m) => (askOut += m),
      stderr: () => {},
    });
    expect(askCode).toBe(1);
    const askJson = JSON.parse(askOut);
    expect(askJson.protocol).toBe("dissent-cli/1");
    expect(askJson.exitCode).toBe(1);
    expect(askJson.status).toBe("error");
    expect(askJson.gating).toBe(false);

    // 4. repoConfig.format === "json" without CLI --format json still emits JSON error envelope
    const resCfg = await handleReview(
      {
        patchFile: emptyPatch,
        repoConfig: { format: "json" },
      },
      { cwd: tmpDir, stdout: () => {}, stderr: () => {} },
    );
    expect(resCfg.exitCode).toBe(1);
    expect(resCfg.envelope?.status).toBe("error");
    expect(JSON.parse(resCfg.output).error?.code).toBe("empty-diff");

    // 5. --format=json equals syntax on invalid enum + adjudicate missing ledger
    let eqOut = "";
    const eqCode = await main(["review", smallPatch, "--format=json", "--fail-on", "bogus"], {
      cwd: tmpDir,
      stdout: (m) => (eqOut += m),
      stderr: () => {},
    });
    expect(eqCode).toBe(1);
    const eqJson = JSON.parse(eqOut);
    expect(eqJson.error?.code).toBe("invalid-argument");
    expect(eqJson.gating).toBe(true);

    let adjErrOut = "";
    const adjErrCode = await main(["adjudicate", "missing.json", "--format", "json"], {
      cwd: tmpDir,
      stdout: (m) => (adjErrOut += m),
      stderr: () => {},
    });
    expect(adjErrCode).toBe(1);
    const adjErrJson = JSON.parse(adjErrOut);
    expect(adjErrJson.error?.code).toBe("ledger-not-found");
    expect(adjErrJson.gating).toBe(true);
  });

  it("A3 / C4-18: omits inapplicable fields on ask and adjudicate envelopes", async () => {
    // ask envelope
    let askOut = "";
    const askRes = await handleAsk(
      {
        question: "How should RunOutcome work?",
        format: "json",
      },
      {
        cwd: tmpDir,
        stdout: (m) => (askOut += m),
        stderr: () => {},
        modelResolverDeps: { env: { AI_GATEWAY_API_KEY: "test-key" } },
        customCorroborate: (opts) =>
          corroborate({
            ...opts,
            witnesses: { w1: makeOkAskModel(), w2: makeOkAskModel() } as any,
          }),
      },
    );
    expect(askRes.exitCode).toBe(0);
    const askEnv = JSON.parse(askOut);
    expect(askEnv).not.toHaveProperty("authorExclusionMatched");
    expect(askEnv).not.toHaveProperty("consistencyWarnings");
    expect(askEnv).not.toHaveProperty("diff");
    expect(askEnv).not.toHaveProperty("gate");
    expect(askEnv).not.toHaveProperty("adjudication");

    // standalone adjudicate envelope
    const ledger = await corroborate({
      witnesses: {
        w1: new MockLanguageModelV4({
          provider: "p1",
          modelId: "m1",
          doGenerate: (async () => ({
            content: [
              {
                type: "text",
                text: JSON.stringify({ hasBlockingIssue: false, weakensTests: false }),
              },
            ],
            finishReason: { unified: "stop", raw: "stop" },
            warnings: [],
            usage: {
              inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 5, text: 5, reasoning: 0 },
            },
            rawCall: { rawPrompt: null, rawSettings: {} },
          })) as any,
        }),
        w2: new MockLanguageModelV4({
          provider: "p2",
          modelId: "m2",
          doGenerate: (async () => ({
            content: [
              {
                type: "text",
                text: JSON.stringify({ hasBlockingIssue: false, weakensTests: false }),
              },
            ],
            finishReason: { unified: "stop", raw: "stop" },
            warnings: [],
            usage: {
              inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 5, text: 5, reasoning: 0 },
            },
            rawCall: { rawPrompt: null, rawSettings: {} },
          })) as any,
        }),
      },
      schema: z.object({ hasBlockingIssue: z.boolean(), weakensTests: z.boolean() }),
      prompt: "Review",
    });
    const ledgerFile = path.join(tmpDir, "ledger.json");
    fs.writeFileSync(ledgerFile, JSON.stringify(ledger), "utf8");

    let adjOut = "";
    const adjRes = await handleAdjudicate(
      {
        ledgerPath: ledgerFile,
        preset: "code-review",
        check: 'node -e "process.exit(0)"',
        format: "json",
      },
      { cwd: tmpDir, stdout: (m) => (adjOut += m), stderr: () => {} },
    );
    expect(adjRes.exitCode).toBe(0);
    const adjEnv = JSON.parse(adjOut);
    expect(adjEnv).not.toHaveProperty("authorExclusionMatched");
    expect(adjEnv).not.toHaveProperty("consistencyWarnings");
    expect(adjEnv).not.toHaveProperty("diff");
  });

  it("A5 / C4-24: --help displays DEFAULT_MODEL_POOL and --dry-run/--format json examples", async () => {
    let helpText = "";
    const code = await main(["--help"], {
      stdout: (m) => (helpText += m),
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(helpText).toContain(DEFAULT_MODEL_POOL.join(","));
    expect(helpText).toContain("--dry-run");
    expect(helpText).toContain("--format json");
  });

  it("A6 / C4-24 / C4-26: package-meta resolves exact package root, version, schemas dir, and skill path", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(getPackageRoot(), "package.json"), "utf8"),
    ) as { name: string; version: string };
    expect(pkg.name).toBe("dissent-cli");
    expect(getPackageVersion()).toBe(pkg.version);
    expect(fs.existsSync(path.join(getSchemasDirectory(), "code-review.json"))).toBe(true);
    expect(fs.existsSync(getBundledSkillPath())).toBe(true);

    // Dynamic version substitution in bundled SKILL.md (never leaks literal @<version>)
    const skillText = getBundledSkillContent();
    expect(skillText).not.toContain("dissent-cli@<version>");
    expect(skillText).toContain(`dissent-cli@${pkg.version}`);

    // MCP server initializes cleanly with dynamic package version
    const { server } = createDissentMcpServer({ workspaces: [tmpDir] });
    expect(server).toBeDefined();
  });

  it("RunOutcome decision table maps all variants and respects --no-epistemic-exit and --fail-on", () => {
    expect(resolveRunOutcome({ kind: "input-error" })).toEqual({ status: "error", exitCode: 1 });
    expect(resolveRunOutcome({ kind: "interrupted", signal: "SIGINT" })).toEqual({
      status: "interrupted",
      exitCode: 130,
    });
    expect(resolveRunOutcome({ kind: "interrupted", signal: "SIGTERM" })).toEqual({
      status: "interrupted",
      exitCode: 143,
    });
    expect(resolveRunOutcome({ kind: "rejected" }, { noEpistemicExit: true })).toEqual({
      status: "rejected",
      exitCode: 4,
    });
    expect(resolveRunOutcome({ kind: "blocked" }, { noEpistemicExit: true })).toEqual({
      status: "blocked",
      exitCode: 2,
    });
    expect(resolveRunOutcome({ kind: "truncated" })).toEqual({
      status: "review-required",
      exitCode: 2,
    });
    expect(resolveRunOutcome({ kind: "truncated" }, { noEpistemicExit: true })).toEqual({
      status: "review-required",
      exitCode: 0,
    });
    expect(resolveRunOutcome({ kind: "all-failed" })).toEqual({
      status: "all-failed",
      exitCode: 3,
    });
    expect(resolveRunOutcome({ kind: "insufficient-quorum" })).toEqual({
      status: "insufficient-quorum",
      exitCode: 2,
    });
    expect(resolveRunOutcome({ kind: "uncertain" })).toEqual({
      status: "uncertain",
      exitCode: 2,
    });
    expect(resolveRunOutcome({ kind: "confirmed" })).toEqual({
      status: "confirmed",
      exitCode: 0,
    });
    expect(resolveRunOutcome({ kind: "warnings" }, { failOn: "review-required" })).toEqual({
      status: "warnings",
      exitCode: 0,
    });
    expect(resolveRunOutcome({ kind: "warnings" }, { failOn: "warnings" })).toEqual({
      status: "warnings",
      exitCode: 2,
    });
    expect(resolveRunOutcome({ kind: "clear" })).toEqual({ status: "clear", exitCode: 0 });
    expect(resolveRunOutcome({ kind: "non-gating" })).toEqual({
      status: "non-gating",
      exitCode: 0,
    });
  });
});
