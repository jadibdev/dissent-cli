import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { z } from "zod";
import { MockLanguageModelV4 } from "ai/test";
import { corroborate, type Ledger } from "dissent";
import { handleAdjudicate } from "./handlers.js";
import { main } from "../cli-app.js";
import { EXIT_CODES } from "./exit-codes.js";

function mockModel(output: Record<string, unknown>) {
  return new MockLanguageModelV4({
    provider: "test-provider",
    modelId: "test-model",
    doGenerate: (async () => ({
      content: [{ type: "text", text: JSON.stringify(output) }],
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

describe("adjudicate standalone handler and CLI integration (Milestone 1B)", () => {
  let tempDir: string;
  let ledgerPath: string;
  let ledger: Ledger<any, string>;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-adjudicate-test-"));
    ledgerPath = path.join(tempDir, "ledger.json");

    ledger = await corroborate({
      witnesses: {
        w1: mockModel({ hasBlockingIssue: false, weakensTests: false }),
        w2: mockModel({ hasBlockingIssue: false, weakensTests: false }),
      },
      schema: z.object({
        hasBlockingIssue: z.boolean(),
        weakensTests: z.boolean(),
      }),
      prompt: "Review diff",
    });

    fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2), "utf8");
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("exits 1 if ledger file does not exist", async () => {
    let err = "";
    const res = await handleAdjudicate(
      { ledgerPath: path.join(tempDir, "nonexistent.json"), check: "echo ok" },
      { stderr: (m) => (err += m) },
    );
    expect(res.exitCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(err).toContain("Ledger file not found");
  });

  it("exits 1 if neither evidence nor check is provided", async () => {
    let err = "";
    const res = await handleAdjudicate(
      { ledgerPath, preset: "code-review" },
      { stderr: (m) => (err += m) },
    );
    expect(res.exitCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(err).toContain("At least one --evidence file or --check command must be provided");
  });

  it("exits 1 if --require-offline-receipt is used together with local --check", async () => {
    let err = "";
    const res = await handleAdjudicate(
      {
        ledgerPath,
        check: "echo ok",
        requireOfflineReceipt: true,
      },
      { stderr: (m) => (err += m) },
    );
    expect(res.exitCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(err).toContain("Cannot use --require-offline-receipt with local --check");
  });

  it("exits 1 when evidence pointer has unknown-path not in ledger plan", async () => {
    const badEvidencePath = path.join(tempDir, "bad-evidence.json");
    fs.writeFileSync(
      badEvidencePath,
      JSON.stringify({
        source: "static-analysis",
        outcome: "fail",
        claim: { path: "/nonExistentFieldInPlan", value: true },
      }),
      "utf8",
    );

    let err = "";
    const res = await handleAdjudicate(
      {
        ledgerPath,
        preset: "code-review",
        evidence: [badEvidencePath],
      },
      { stderr: (m) => (err += m) },
    );
    expect(res.exitCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(err).toContain("unknown-path");
  });

  it("exits 1 when raw ledger has no preset metadata and --preset is omitted", async () => {
    let err = "";
    const res = await handleAdjudicate(
      {
        ledgerPath,
        check: 'node -e "process.exit(0)"',
      },
      { stderr: (m) => (err += m) },
    );
    expect(res.exitCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(err).toContain("Raw ledger has no preset metadata");
  });

  it("adjudicates passing check to confirmed verdict with exit 0", async () => {
    let out = "";
    const res = await handleAdjudicate(
      {
        ledgerPath,
        preset: "code-review",
        check: 'node -e "process.exit(0)"',
      },
      { stdout: (m) => (out += m) },
    );
    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
    expect(res.adjudication?.verdict).toBe("confirmed");
    expect(out).toContain("- **Verdict:** CONFIRMED");
  });

  it("adjudicates failing check to rejected verdict with exit 4", async () => {
    let out = "";
    const res = await handleAdjudicate(
      {
        ledgerPath,
        preset: "code-review",
        check: 'node -e "process.exit(1)"',
      },
      { stdout: (m) => (out += m) },
    );
    expect(res.exitCode).toBe(EXIT_CODES.DETERMINISTIC_REJECTION);
    expect(res.adjudication?.verdict).toBe("rejected");
    expect(out).toContain("- **Verdict:** REJECTED");
  });

  it("outputs JSON protocol dissent-cli/1 when format: json is requested", async () => {
    let out = "";
    const res = await handleAdjudicate(
      {
        ledgerPath,
        preset: "code-review",
        check: 'node -e "process.exit(0)"',
        format: "json",
      },
      { stdout: (m) => (out += m) },
    );
    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
    const parsed = JSON.parse(out);
    expect(parsed.protocol).toBe("dissent-cli/1");
    expect(parsed.status).toBe("confirmed");
    expect(parsed.exitCode).toBe(0);
    expect(parsed.adjudication).toBeDefined();
    expect(parsed.adjudication.protocol).toBe("dissent-adjudication/1");
  });

  it("adjudicates with valid evidence file settling a claim", async () => {
    const validEvidencePath = path.join(tempDir, "valid-evidence.json");
    fs.writeFileSync(
      validEvidencePath,
      JSON.stringify([
        {
          source: "artifact-build",
          outcome: "pass",
          claim: { scope: "artifact" },
        },
        {
          source: "test-suite",
          outcome: "pass",
          claim: { path: "/hasBlockingIssue", value: false },
        },
      ]),
      "utf8",
    );

    let out = "";
    const res = await handleAdjudicate(
      {
        ledgerPath,
        preset: "code-review",
        evidence: [validEvidencePath],
        format: "json",
      },
      { stdout: (m) => (out += m) },
    );
    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
    const parsed = JSON.parse(out);
    expect(parsed.adjudication.verdict).toBe("confirmed");
    expect(parsed.adjudication.settlements.length).toBe(1);
    expect(parsed.adjudication.settlements[0].path).toBe("/hasBlockingIssue");
  });

  it("handles uncertain verdict: exits 2 by default and 0 with --no-epistemic-exit", async () => {
    // A split ledger without artifact evidence yields 'uncertain'
    const splitLedger = await corroborate({
      witnesses: {
        w1: mockModel({ hasBlockingIssue: true, weakensTests: false }),
        w2: mockModel({ hasBlockingIssue: false, weakensTests: false }),
      },
      schema: z.object({
        hasBlockingIssue: z.boolean(),
        weakensTests: z.boolean(),
      }),
      compare: { hasBlockingIssue: { onSplit: "critical" } },
      prompt: "Review diff",
    });
    const splitPath = path.join(tempDir, "split-ledger.json");
    fs.writeFileSync(splitPath, JSON.stringify(splitLedger, null, 2), "utf8");

    // Without evidence settling the critical field, outcome without artifact check is uncertain or with neutral check
    const evPath = path.join(tempDir, "neutral-evidence.json");
    fs.writeFileSync(
      evPath,
      JSON.stringify({
        source: "unrelated-tool",
        outcome: "pass",
        claim: { path: "/weakensTests", value: false },
      }),
      "utf8",
    );

    const res2 = await handleAdjudicate({
      ledgerPath: splitPath,
      preset: "bug-diagnosis",
      evidence: [evPath],
    });
    expect(res2.adjudication?.verdict).toBe("uncertain");
    expect(res2.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);

    const res0 = await handleAdjudicate({
      ledgerPath: splitPath,
      preset: "bug-diagnosis",
      evidence: [evPath],
      noEpistemicExit: true,
    });
    expect(res0.exitCode).toBe(EXIT_CODES.CLEAN);
  });

  it("integrates via main(['adjudicate', ...]) CLI seam", async () => {
    let out = "";
    const code = await main(
      [
        "adjudicate",
        ledgerPath,
        "--preset",
        "code-review",
        "--check",
        'node -e "process.exit(0)"',
        "--format",
        "json",
      ],
      { stdout: (m) => (out += m) },
    );
    expect(code).toBe(EXIT_CODES.CLEAN);
    const parsed = JSON.parse(out);
    expect(parsed.status).toBe("confirmed");
  });

  it("runs repeatable named checks without short-circuiting, preserves v0.1.0 compatibility, and handles mixed fail + envMissing", async () => {
    // 1. Saved v0.1.0-style envelope without checks array adjudicates cleanly with repeatable named checks
    const v1EnvelopePath = path.join(tempDir, "v010-envelope.json");
    fs.writeFileSync(
      v1EnvelopePath,
      JSON.stringify({
        protocol: "dissent-cli/1",
        exitCode: 0,
        status: "clear",
        gating: true,
        blind: true,
        diff: { sha256: "abc123", truncated: false },
        ledger,
      }),
      "utf8",
    );

    const markerFile = path.join(tempDir, "second-ran.txt");
    let out1 = "";
    const code1 = await main(
      [
        "adjudicate",
        v1EnvelopePath,
        "--preset",
        "code-review",
        "--check",
        'lint=node -e "process.exit(1)"',
        "--check",
        `test=node -e "require('fs').writeFileSync('second-ran.txt','ok')"`,
        "--format",
        "json",
      ],
      { cwd: tempDir, stdout: (m) => (out1 += m), stderr: () => {} },
    );
    expect(code1).toBe(EXIT_CODES.DETERMINISTIC_REJECTION);
    expect(fs.existsSync(markerFile)).toBe(true);
    const env1 = JSON.parse(out1);
    expect(env1.checks.map((c: any) => [c.name, c.outcome])).toEqual([
      ["lint", "fail"],
      ["test", "pass"],
    ]);

    // 2. Mixed real fail + structural Node envMissing -> exit 4 AND checks lists envMissing row
    fs.writeFileSync(
      path.join(tempDir, "package.json"),
      JSON.stringify({ devDependencies: { vitest: "^1.0.0" }, scripts: { test: "vitest run" } }),
    );
    let out2 = "";
    const code2 = await main(
      [
        "adjudicate",
        v1EnvelopePath,
        "--preset",
        "code-review",
        "--check",
        'cargo=node -e "process.exit(1)"',
        "--check",
        "unit=pnpm run test",
        "--format",
        "json",
      ],
      { cwd: tempDir, stdout: (m) => (out2 += m), stderr: () => {} },
    );
    expect(code2).toBe(EXIT_CODES.DETERMINISTIC_REJECTION);
    const env2 = JSON.parse(out2);
    expect(env2.checks.find((c: any) => c.name === "cargo")?.outcome).toBe("fail");
    expect(env2.checks.find((c: any) => c.name === "unit")?.envMissing).toBe(true);

    // 3. Only pass + envMissing -> unsuppressible exit 1 even with --no-epistemic-exit
    let out3 = "";
    const code3 = await main(
      [
        "adjudicate",
        v1EnvelopePath,
        "--preset",
        "code-review",
        "--no-epistemic-exit",
        "--check",
        'ok=node -e "process.exit(0)"',
        "--check",
        "unit=pnpm run test",
        "--format",
        "json",
      ],
      { cwd: tempDir, stdout: (m) => (out3 += m), stderr: () => {} },
    );
    expect(code3).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(JSON.parse(out3).status).toBe("error");
  });
});
