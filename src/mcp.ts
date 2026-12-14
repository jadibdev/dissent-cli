import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { type Evidence, type Ledger } from "dissent";
import { handleReview, handleAsk, type ReviewOptions, type AskOptions } from "./core/handlers.js";
import {
  adjudicateStoredRun,
  type CommonHandlerDeps,
  type StoredRunDiffOptions,
} from "./core/run-pipeline.js";
import { loadConfig } from "./core/config.js";
import { getPackageVersion } from "./core/package-meta.js";
import { type CliStatus, type ExitCode } from "./core/exit-codes.js";
import { listAvailablePresets, resolvePreset } from "./core/presets.js";

const MAX_INLINE_SCHEMA_BYTES = 64 * 1024; // 64 KB

export interface StoredRun {
  runId: string;
  createdAt: number;
  gating: boolean;
  target?: "working-tree" | "staged" | "base" | "pr" | "patch" | undefined;
  base?: string | undefined;
  head?: string | undefined;
  prNumber?: string | undefined;
  ledger: Ledger<unknown, string>;
  diffSha?: string | undefined;
  sourceSha256?: string | undefined;
  diffOptions?: StoredRunDiffOptions | undefined;
  truncated?: boolean | undefined;
  preset?:
    | {
        id: string;
        version: number;
        schemaHash?: string | undefined;
        options?: string[] | undefined;
      }
    | undefined;
  repoPath: string;
  status: CliStatus;
  exitCode: ExitCode;
}

export interface McpServerOptions {
  workspaces?: string[] | undefined;
  allowChecks?: string[] | undefined;
  allowClientEvidence?: boolean | undefined;
  timeout?: number | undefined;
  homeDir?: string | undefined;
  stderr?: ((msg: string) => void) | undefined;
  reviewDeps?: CommonHandlerDeps | undefined;
}

const McpEvidenceItemSchema = z.object({
  source: z.string().min(1),
  outcome: z.enum(["pass", "fail", "error", "unknown"]),
  claim: z.object({
    path: z.string().min(1),
    value: z.unknown(),
  }),
  details: z.record(z.string(), z.unknown()).optional(),
  claims: z.record(z.string(), z.unknown()).optional(),
  receipt: z
    .object({
      provider: z.string(),
      profile: z.string(),
      runtimeImageDigest: z.string(),
      networkPolicyEnforced: z.boolean(),
      networkPolicySha256: z.string(),
      receiptId: z.string(),
      region: z.string(),
    })
    .optional(),
});

function normalizeCmpPath(p: string): string {
  const normalized = path.resolve(p);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function validatePathInWorkspaces(targetPath: string, workspaces: string[]): string {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Path does not exist: '${targetPath}'`);
  }
  const real = fs.realpathSync.native(resolved);
  const realCmp = normalizeCmpPath(real);
  const isContained = workspaces.some((ws) => {
    let wsReal = path.resolve(ws);
    try {
      wsReal = fs.realpathSync.native(wsReal);
    } catch {
      // Keep resolved path when workspace root hasn't been created yet.
    }
    const wsCmp = normalizeCmpPath(wsReal);
    const rel = path.relative(wsCmp, realCmp);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
  if (!isContained) {
    throw new Error(
      `Security error: path '${targetPath}' resolves to '${real}' which is outside allowed workspace boundaries: ${workspaces.join(", ")}`,
    );
  }
  return real;
}

function validateInlineMcpJsonSchema(input: string | Record<string, unknown>): string {
  const serialized = typeof input === "string" ? input : JSON.stringify(input);
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > MAX_INLINE_SCHEMA_BYTES) {
    throw new Error(
      `Inline jsonSchema exceeds maximum allowed size of ${MAX_INLINE_SCHEMA_BYTES} bytes (got ${bytes} bytes).`,
    );
  }
  const trimmed = serialized.trim();
  if (!trimmed.startsWith("{")) {
    throw new Error("Inline jsonSchema must be a JSON object.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`Invalid jsonSchema JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Inline jsonSchema must be a JSON object.");
  }

  const stack: unknown[] = [parsed];
  const seen = new Set<unknown>();
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item);
      continue;
    }
    const rec = cur as Record<string, unknown>;
    if ("$async" in rec) {
      throw new Error("Inline jsonSchema must not use '$async'.");
    }
    if (typeof rec["$ref"] === "string" && !rec["$ref"].startsWith("#")) {
      throw new Error(
        `Inline jsonSchema remote/external '$ref' is forbidden: '${rec["$ref"]}'. Only internal '#/' pointers are permitted.`,
      );
    }
    for (const val of Object.values(rec)) {
      if (val && typeof val === "object") stack.push(val);
    }
  }

  return trimmed;
}

function linkAbortSignals(
  extraSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`MCP tool request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onExtraAbort = () => {
    controller.abort(extraSignal?.reason ?? new Error("MCP client aborted request"));
  };
  if (extraSignal) {
    if (extraSignal.aborted) {
      onExtraAbort();
    } else {
      extraSignal.addEventListener("abort", onExtraAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      extraSignal?.removeEventListener("abort", onExtraAbort);
    },
  };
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
      return fs.realpathSync.native(path.resolve(w));
    } catch {
      return path.resolve(w);
    }
  });

  const allowChecks = new Set(options.allowChecks ?? []);
  const allowClientEvidence = Boolean(options.allowClientEvidence);
  const defaultTimeout = options.timeout ?? 120_000;
  const sessionRuns = new Map<string, StoredRun>();

  const server = new McpServer(
    {
      name: "dissent-cli-mcp",
      version: getPackageVersion(),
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
    const runId = crypto.randomUUID();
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
        option: z
          .array(z.string())
          .optional()
          .describe("Custom architecture-decision option values"),
        jsonSchema: z
          .union([z.string(), z.record(z.string(), z.unknown())])
          .optional()
          .describe("Inline JSON Schema object (max 64KB, no remote $ref)"),
        files: z.array(z.string()).optional().describe("Explicit context files within workspace"),
        contextMode: z.enum(["changed-files", "diff-only"]).optional(),
        noNoiseReduction: z
          .boolean()
          .optional()
          .describe(
            "Disable mechanical noise reduction (git rename detection and pure-rename omission)",
          ),
        models: z.array(z.string()).optional(),
        authorModel: z.string().optional(),
        check: z
          .string()
          .optional()
          .describe("Local check command to execute (must match exact --allow-check entry)"),
        checks: z
          .array(z.string())
          .optional()
          .describe("Local check commands to execute (each must match exact --allow-check entry)"),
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
      let targetRepo: string;
      let inlineSchemaStr: string | undefined;
      try {
        targetRepo = args.repoPath
          ? validatePathInWorkspaces(args.repoPath, workspaces)
          : workspaces[0]!;

        if (args.files) {
          for (const f of args.files) {
            validatePathInWorkspaces(path.resolve(targetRepo, f), workspaces);
          }
        }
        const requestedChecks = [...(args.check ? [args.check] : []), ...(args.checks ?? [])];
        for (const cmd of requestedChecks) {
          if (!allowChecks.has(cmd)) {
            throw new Error(
              `Check command '${cmd}' is not in the server allowlist. Allowed checks: ${Array.from(allowChecks).join(", ") || "(none)"}`,
            );
          }
        }
        if (args.jsonSchema !== undefined) {
          inlineSchemaStr = validateInlineMcpJsonSchema(args.jsonSchema);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: msg }],
          structuredContent: { status: "error", exitCode: 1, error: msg },
        };
      }

      const loaded = loadConfig({
        cwd: targetRepo,
        homeDir: options.homeDir,
        trustRepoConfig: false,
      });
      const {
        checks: _ignoredChecks,
        autoCheck: _ignoredAutoCheck,
        ...mcpSafeConfig
      } = loaded.config;
      const requestedChecks = [...(args.check ? [args.check] : []), ...(args.checks ?? [])];
      const { signal, cleanup } = linkAbortSignals(extra?.signal, defaultTimeout);

      let stdoutText = "";
      let stderrText = "";
      try {
        const reviewOpts: ReviewOptions = {
          staged: args.target === "staged",
          base: args.target === "base" ? args.base : undefined,
          pr: args.pr,
          worktree: Boolean(args.pr && requestedChecks.length > 0),
          preset: args.preset,
          option: args.option,
          schema: inlineSchemaStr,
          files: args.files,
          contextMode: args.contextMode,
          noNoiseReduction: args.noNoiseReduction,
          models: args.models,
          authorModel: args.authorModel,
          check: requestedChecks.length > 0 ? requestedChecks : undefined,
          allowConfigChecks: false,
          timeout: defaultTimeout,
          format: "text",
          signal,
          repoConfig: mcpSafeConfig,
          repoConfigTrusted: loaded.trusted,
          untrustedCapKeys: loaded.untrustedCapKeys,
          configOverrides: loaded.configOverrides,
        };

        const res = await handleReview(reviewOpts, {
          ...options.reviewDeps,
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
        const resolvedTarget = args.pr ? "pr" : args.target;

        let runId: string | undefined;
        if (ledger) {
          runId = storeRun({
            gating: true,
            target: resolvedTarget,
            base: args.target === "base" ? args.base : undefined,
            prNumber: args.pr,
            ledger,
            diffSha,
            sourceSha256: res.envelope?.diff?.sourceSha256,
            diffOptions: {
              includeLockfiles: reviewOpts.includeLockfiles,
              noNoiseReduction: reviewOpts.noNoiseReduction,
              maxDiffBytes:
                res.envelope?.diff?.limitBytes ??
                reviewOpts.maxDiffBytes ??
                reviewOpts.repoConfig?.maxDiffBytes,
            },
            truncated: Boolean(
              res.envelope?.reviewCoverage?.partial ?? res.envelope?.diff?.truncated ?? false,
            ),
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
      } finally {
        cleanup();
      }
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
        jsonSchema: z
          .union([z.string(), z.record(z.string(), z.unknown())])
          .optional()
          .describe("Inline JSON Schema object (max 64KB, no remote $ref)"),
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
      let targetRepo: string;
      let inlineSchemaStr: string | undefined;
      try {
        targetRepo = args.repoPath
          ? validatePathInWorkspaces(args.repoPath, workspaces)
          : workspaces[0]!;

        if (args.files) {
          for (const f of args.files) {
            validatePathInWorkspaces(path.resolve(targetRepo, f), workspaces);
          }
        }
        if (args.jsonSchema !== undefined) {
          inlineSchemaStr = validateInlineMcpJsonSchema(args.jsonSchema);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: msg }],
          structuredContent: { status: "error", exitCode: 1, error: msg },
        };
      }

      const loaded = loadConfig({
        cwd: targetRepo,
        homeDir: options.homeDir,
        trustRepoConfig: false,
      });
      const { signal, cleanup } = linkAbortSignals(extra?.signal, defaultTimeout);

      let stdoutText = "";
      let stderrText = "";
      try {
        const askOpts: AskOptions = {
          question: args.question,
          files: args.files,
          schema: inlineSchemaStr,
          models: args.models,
          preset: args.preset,
          timeout: defaultTimeout,
          format: "text",
          signal,
          repoConfig: loaded.config,
          repoConfigTrusted: loaded.trusted,
          untrustedCapKeys: loaded.untrustedCapKeys,
          configOverrides: loaded.configOverrides,
        };

        const res = await handleAsk(askOpts, {
          ...options.reviewDeps,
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
            gating: false,
            ledger,
            preset: res.envelope?.preset,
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
      } finally {
        cleanup();
      }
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
        runId: z.string().describe("Session runId returned by dissent_review"),
        evidence: z
          .array(McpEvidenceItemSchema)
          .optional()
          .describe(
            "Client-supplied evidence objects (disabled unless MCP starts with --allow-client-evidence; non-gating)",
          ),
        check: z
          .string()
          .optional()
          .describe("Local check command to execute (must match exact --allow-check entry)"),
        checks: z
          .array(z.string())
          .optional()
          .describe("Local check commands to execute (each must match exact --allow-check entry)"),
        checkCwd: z
          .string()
          .optional()
          .describe("Relative working directory under repository for --check"),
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
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid or expired runId '${args.runId}'. Run dissent_review first to generate a valid session runId.`,
            },
          ],
        };
      }

      if (!stored.gating) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Cannot adjudicate a non-gating ask run.",
            },
          ],
        };
      }

      const adjRequestedChecks = [...(args.check ? [args.check] : []), ...(args.checks ?? [])];
      for (const cmd of adjRequestedChecks) {
        if (!allowChecks.has(cmd)) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Check command '${cmd}' is not in the server allowlist. Allowed checks: ${Array.from(allowChecks).join(", ") || "(none)"}`,
              },
            ],
          };
        }
      }

      const result = await adjudicateStoredRun({
        ledger: stored.ledger,
        gating: stored.gating,
        target: stored.target,
        base: stored.base,
        head: stored.head,
        prNumber: stored.prNumber,
        diffSha: stored.diffSha,
        sourceSha256: stored.sourceSha256,
        diffOptions: stored.diffOptions,
        truncated: stored.truncated,
        preset: stored.preset,
        repoPath: stored.repoPath,
        evidence: args.evidence as Evidence[] | undefined,
        allowClientEvidence,
        checks: adjRequestedChecks.length > 0 ? adjRequestedChecks : undefined,
        checkCwd: args.checkCwd,
        escalateOnReview: args.escalateOnReview,
        timeoutMs: defaultTimeout,
        signal: extra?.signal,
        stderr: writeErr,
      });

      if (!result.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: result.message }],
        };
      }

      return {
        content: [{ type: "text", text: result.reply }],
        structuredContent: {
          verdict: result.verdict,
          status: result.status,
          exitCode: result.exitCode,
          settlements: result.settlements,
          conflicts: result.conflicts,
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
