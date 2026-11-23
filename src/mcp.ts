import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { adjudicate, formatLedger, type Adjudication, type Evidence, type Ledger } from "dissent";
import { handleReview, handleAsk, type ReviewOptions, type AskOptions } from "./core/handlers.js";
import { loadConfig } from "./core/config.js";
import { runCheckCommand } from "./core/check-runner.js";
import { createCheckEvidence, validateEvidenceAgainstPlan } from "./core/evidence-loader.js";
import { computeStatusAndExitCode, type CliStatus, type ExitCode } from "./core/exit-codes.js";
import { listAvailablePresets, resolvePreset, evaluateVerdictGate } from "./core/presets.js";

export interface StoredRun {
  runId: string;
  createdAt: number;
  ledger: Ledger<unknown, string>;
  diffSha?: string | undefined;
  preset?: { id: string; version: number; schemaHash?: string | undefined } | undefined;
  repoPath: string;
  status: CliStatus;
  exitCode: ExitCode;
}

export interface McpServerOptions {
  workspaces?: string[] | undefined;
  allowChecks?: string[] | undefined;
  timeout?: number | undefined;
  stderr?: ((msg: string) => void) | undefined;
}

const McpEvidenceItemSchema = z.object({
  source: z.string().min(1),
  outcome: z.enum(["pass", "fail", "error", "unknown"]),
  claim: z.object({
    path: z.string().min(1),
    value: z.unknown(),
  }),
  artifact: z.record(z.string(), z.unknown()).optional(),
  receipt: z.record(z.string(), z.unknown()).optional(),
});

export function validatePathInWorkspaces(targetPath: string, workspaces: string[]): string {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Path does not exist: '${targetPath}'`);
  }
  const real = fs.realpathSync(resolved);
  const isContained = workspaces.some((ws) => real === ws || real.startsWith(ws + path.sep));
  if (!isContained) {
    throw new Error(
      `Security error: path '${targetPath}' resolves to '${real}' which is outside allowed workspace boundaries: ${workspaces.join(", ")}`,
    );
  }
  return real;
}

export function createDissentMcpServer(options: McpServerOptions = {}): {
  server: McpServer;
  sessionRuns: Map<string, StoredRun>;
} {
  const writeErr = options.stderr ?? ((m: string) => process.stderr.write(m));
  const rawWorkspaces =
    options.workspaces && options.workspaces.length > 0 ? options.workspaces : [process.cwd()];
  const workspaces = rawWorkspaces.map((w) => {
    try {
      return fs.realpathSync(path.resolve(w));
    } catch {
      return path.resolve(w);
    }
  });

  const allowChecks = new Set(options.allowChecks ?? []);
  const defaultTimeout = options.timeout ?? 120_000;
  const sessionRuns = new Map<string, StoredRun>();

  const server = new McpServer(
    {
      name: "dissent-cli-mcp",
      version: "0.2.0",
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  function storeRun(data: Omit<StoredRun, "runId" | "createdAt">): string {
    if (sessionRuns.size >= 100) {
      const oldestKey = sessionRuns.keys().next().value;
      if (oldestKey) sessionRuns.delete(oldestKey);
    }
    const runId = `run_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    sessionRuns.set(runId, {
      runId,
      createdAt: Date.now(),
      ...data,
    });
    return runId;
  }

  // 1. dissent_review
  server.registerTool(
    "dissent_review",
    {
      title: "Dissent Multi-Model Code Review",
      description:
        "Perform multi-model consensus code review on git diff or staged changes within workspace boundaries.",
      inputSchema: {
        repoPath: z
          .string()
          .optional()
          .describe("Local git repository path (must be within workspace boundary)"),
        target: z.enum(["working-tree", "staged", "base"]).optional().default("working-tree"),
        base: z.string().optional().describe("Base git ref to diff against when target is 'base'"),
        pr: z.string().optional().describe("Pull request number"),
        preset: z.string().optional().default("code-review"),
        models: z.array(z.string()).optional(),
        authorModel: z.string().optional(),
        check: z
          .string()
          .optional()
          .describe("Local check command to execute (must match exact --allow-check entry)"),
        includeLedger: z.boolean().optional().default(false),
      },
      outputSchema: {
        status: z.string(),
        exitCode: z.number(),
        runId: z.string().optional(),
        error: z.string().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      const targetRepo = args.repoPath
        ? validatePathInWorkspaces(args.repoPath, workspaces)
        : workspaces[0]!;

      if (args.check && !allowChecks.has(args.check)) {
        throw new Error(
          `Check command '${args.check}' is not in the server allowlist. Allowed checks: ${Array.from(allowChecks).join(", ") || "(none)"}`,
        );
      }

      const loaded = loadConfig({ cwd: targetRepo, trustRepoConfig: false });

      let stdoutText = "";
      let stderrText = "";
      const reviewOpts: ReviewOptions = {
        staged: args.target === "staged",
        base: args.target === "base" ? args.base : undefined,
        pr: args.pr,
        worktree: Boolean(args.pr && args.check),
        preset: args.preset,
        models: args.models,
        authorModel: args.authorModel,
        check: args.check,
        timeout: defaultTimeout,
        format: "text",
        signal: extra.signal,
        repoConfig: loaded.config,
        configOverrides: loaded.configOverrides,
      };

      const res = await handleReview(reviewOpts, {
        cwd: targetRepo,
        stdout: (m) => (stdoutText += m),
        stderr: (m) => {
          stderrText += m;
          writeErr(m);
        },
      });

      if (res.exitCode !== 0 && !res.envelope) {
        const errMsg = stderrText.trim() || res.output;
        return {
          isError: true,
          content: [{ type: "text", text: errMsg }],
          structuredContent: {
            status: "error",
            exitCode: res.exitCode,
            error: errMsg,
          },
        };
      }

      const ledger = res.envelope?.ledger as Ledger<unknown, string> | undefined;
      const diffSha = res.envelope?.diff?.sha256;
      const status = res.envelope?.status ?? "clear";

      let runId: string | undefined;
      if (ledger) {
        runId = storeRun({
          ledger,
          diffSha,
          preset: res.envelope?.preset,
          repoPath: targetRepo,
          status,
          exitCode: res.exitCode,
        });
      }

      let reply = `### Dissent Review Result\n\n- **Status:** ${status}\n- **Exit Code:** ${res.exitCode}\n`;
      if (runId) {
        reply += `- **Run ID:** \`${runId}\`\n\n`;
      }
      reply += stdoutText;

      return {
        content: [
          { type: "text", text: reply },
          ...(args.includeLedger && ledger
            ? [{ type: "text" as const, text: JSON.stringify(ledger, null, 2) }]
            : []),
        ],
        structuredContent: {
          status,
          exitCode: res.exitCode,
          ...(runId ? { runId } : {}),
        },
      };
    },
  );

  // 2. dissent_ask
  server.registerTool(
    "dissent_ask",
    {
      title: "Dissent Multi-Model Technical Question",
      description:
        "Ask a technical question across multiple models with non-gating consensus. Shell commands are disabled in MCP mode.",
      inputSchema: {
        question: z.string().describe("Technical question or prompt to evaluate"),
        repoPath: z
          .string()
          .optional()
          .describe("Local directory context (must be within workspace boundary)"),
        files: z.array(z.string()).optional().describe("Context files to read"),
        models: z.array(z.string()).optional(),
        preset: z.string().optional().default("ask-general"),
        includeLedger: z.boolean().optional().default(false),
      },
      outputSchema: {
        status: z.string(),
        exitCode: z.number(),
        runId: z.string().optional(),
        error: z.string().optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      const targetRepo = args.repoPath
        ? validatePathInWorkspaces(args.repoPath, workspaces)
        : workspaces[0]!;

      if (args.files) {
        for (const f of args.files) {
          validatePathInWorkspaces(path.resolve(targetRepo, f), workspaces);
        }
      }

      const loaded = loadConfig({ cwd: targetRepo, trustRepoConfig: false });

      let stdoutText = "";
      let stderrText = "";
      const askOpts: AskOptions = {
        question: args.question,
        files: args.files,
        models: args.models,
        preset: args.preset,
        timeout: defaultTimeout,
        format: "text",
        signal: extra.signal,
        repoConfig: loaded.config,
        configOverrides: loaded.configOverrides,
      };

      const res = await handleAsk(askOpts, {
        cwd: targetRepo,
        stdout: (m) => (stdoutText += m),
        stderr: (m) => {
          stderrText += m;
          writeErr(m);
        },
      });

      if (res.exitCode !== 0 && !res.envelope) {
        const errMsg = stderrText.trim() || res.output;
        return {
          isError: true,
          content: [{ type: "text", text: errMsg }],
          structuredContent: {
            status: "error",
            exitCode: res.exitCode,
            error: errMsg,
          },
        };
      }

      const ledger = res.envelope?.ledger as Ledger<unknown, string> | undefined;
      const status = res.envelope?.status ?? "non-gating";
      let runId: string | undefined;
      if (ledger) {
        runId = storeRun({
          ledger,
          repoPath: targetRepo,
          status,
          exitCode: res.exitCode,
        });
      }

      let reply = `### Dissent Ask Result\n\n- **Status:** ${status}\n- **Exit Code:** ${res.exitCode}\n`;
      if (runId) {
        reply += `- **Run ID:** \`${runId}\`\n\n`;
      }
      reply += stdoutText;

      return {
        content: [
          { type: "text", text: reply },
          ...(args.includeLedger && ledger
            ? [{ type: "text" as const, text: JSON.stringify(ledger, null, 2) }]
            : []),
        ],
        structuredContent: {
          status,
          exitCode: res.exitCode,
          ...(runId ? { runId } : {}),
        },
      };
    },
  );

  // 3. dissent_adjudicate
  server.registerTool(
    "dissent_adjudicate",
    {
      title: "Dissent Evidence Adjudication",
      description:
        "Reconcile deterministic evidence and checks against a server-side review run using its runId handle.",
      inputSchema: {
        runId: z.string().describe("Session runId returned by dissent_review or dissent_ask"),
        evidence: z
          .array(McpEvidenceItemSchema)
          .optional()
          .describe("Evidence objects to evaluate against ledger claims"),
        check: z
          .string()
          .optional()
          .describe("Local check command to execute (must match exact --allow-check entry)"),
        escalateOnReview: z.boolean().optional().default(true),
      },
      outputSchema: {
        verdict: z.string(),
        status: z.string(),
        exitCode: z.number(),
        settlements: z.number(),
        conflicts: z.number(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, extra) => {
      const stored = sessionRuns.get(args.runId);
      if (!stored) {
        throw new Error(
          `Invalid or expired runId '${args.runId}'. Run dissent_review or dissent_ask first to generate a valid session runId.`,
        );
      }

      if (args.check && !allowChecks.has(args.check)) {
        throw new Error(
          `Check command '${args.check}' is not in the server allowlist. Allowed checks: ${Array.from(allowChecks).join(", ") || "(none)"}`,
        );
      }

      const evidenceList: Evidence[] = (args.evidence as Evidence[] | undefined) ?? [];

      if (args.check) {
        const checkRes = await runCheckCommand(args.check, {
          cwd: stored.repoPath,
          timeoutMs: defaultTimeout,
          signal: extra.signal,
        });
        const checkEv = createCheckEvidence(checkRes, stored.diffSha ?? "");
        evidenceList.push(checkEv);
      }

      if (evidenceList.length === 0) {
        throw new Error(
          "At least one evidence item or check command must be provided for adjudication.",
        );
      }

      const validation = validateEvidenceAgainstPlan(
        evidenceList,
        stored.ledger.plan.fields as Record<string, unknown>,
      );
      if (validation.unbound.length > 0) {
        const reasons = validation.unbound.map((u) => u.reason).join("; ");
        throw new Error(`Unbound evidence pointer(s): ${reasons}`);
      }

      const adj: Adjudication = await adjudicate(stored.ledger, evidenceList, {
        escalateOnReview: args.escalateOnReview,
      });

      let verdictGateBlocked = false;
      if (stored.preset?.id) {
        const presetSpec =
          stored.preset.version !== undefined
            ? `${stored.preset.id}@${stored.preset.version}`
            : stored.preset.id;
        const resolvedPreset = resolvePreset(presetSpec);
        if (stored.preset.schemaHash && resolvedPreset.schemaHash !== stored.preset.schemaHash) {
          throw new Error(
            `Preset '${presetSpec}' schemaHash mismatch during adjudication gate re-evaluation.`,
          );
        }
        const answeredOutputs: Array<{ label: string; output: Record<string, unknown> }> = [];
        for (const [label, wRecord] of Object.entries(stored.ledger.witnesses)) {
          if (wRecord.status === "answered" && wRecord.output) {
            answeredOutputs.push({ label, output: wRecord.output as Record<string, unknown> });
          }
        }
        verdictGateBlocked = evaluateVerdictGate(resolvedPreset.gate, answeredOutputs).blocked;
      }

      const { status, exitCode } = computeStatusAndExitCode({
        gating: true,
        answeredCount: stored.ledger.quorum.answered,
        totalWitnesses: stored.ledger.quorum.listed,
        adjudicationVerdict: adj.verdict,
        verdictGateBlocked,
      });

      const reply =
        `### Dissent Adjudication Report\n\n` +
        `- **Verdict:** ${adj.verdict.toUpperCase()}\n` +
        `- **Status:** ${status}\n` +
        `- **Exit Code:** ${exitCode}\n` +
        `- **Settlements (${adj.settlements.length}):** ${adj.settlements.map((s) => s.path).join(", ") || "none"}\n` +
        `- **Conflicts (${adj.conflicts.length}):** ${adj.conflicts.map((c) => c.path).join(", ") || "none"}\n\n` +
        formatLedger(stored.ledger, { adjudication: adj });

      return {
        content: [{ type: "text", text: reply }],
        structuredContent: {
          verdict: adj.verdict,
          status,
          exitCode,
          settlements: adj.settlements.length,
          conflicts: adj.conflicts.length,
        },
      };
    },
  );

  // 4. dissent_list_presets
  server.registerTool(
    "dissent_list_presets",
    {
      title: "List Dissent Presets",
      description:
        "List all available versioned preset schemas (code-review@1, bug-diagnosis@1, etc.)",
      inputSchema: {},
      outputSchema: {
        presets: z.array(
          z.object({
            id: z.string(),
            version: z.number(),
            templateHash: z.string(),
          }),
        ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const available = listAvailablePresets();
      const details = available.map((name) => {
        const p = resolvePreset(name);
        return {
          id: p.id,
          version: p.version,
          templateHash: p.templateHash,
        };
      });

      return {
        content: [{ type: "text", text: JSON.stringify(details, null, 2) }],
        structuredContent: { presets: details },
      };
    },
  );

  return { server, sessionRuns };
}

export async function startMcpStdioServer(options: McpServerOptions = {}): Promise<void> {
  const { server } = createDissentMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
